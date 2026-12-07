import {
  AccountingSourceType,
  AccountingSystemKey,
  Prisma,
} from '@prisma/client';
import {
  businessToday,
  endOfBusinessDayExclusiveUtc,
} from '../common/date/business-date';
import { paymentActiveAt, saleActiveAt } from './receivable-history';
import { TREASURY_LEDGER_SQL } from './treasury.sql';

type Client = Prisma.TransactionClient;

export type ControlCode =
  | 'RECEIVABLES'
  | 'PAYABLES'
  | 'INVENTORY'
  | 'TREASURY'
  | 'FIXED_ASSETS'
  | 'IMPORT_COSTS';

export interface ControlResult {
  control: ControlCode;
  label: string;
  status: 'OK' | 'DIFFERENCE' | 'NOT_CONFIGURED' | 'INSUFFICIENT_HISTORY';
  auxiliary: string | null;
  ledger: string | null;
  difference: string | null;
  note: string | null;
}

const CONTROL_LABELS: Record<ControlCode, string> = {
  RECEIVABLES: 'Cuentas por cobrar vs. mayor',
  PAYABLES: 'Cuentas por pagar vs. mayor',
  INVENTORY: 'Existencias valorizadas vs. mayor',
  TREASURY: 'Bancos y cajas vs. mayor',
  FIXED_ASSETS: 'Activos fijos (valor neto) vs. mayor',
  IMPORT_COSTS: 'Costos de importación vs. cuenta puente',
};

const ZERO = new Prisma.Decimal(0);
const d = (v: Prisma.Decimal.Value | null | undefined): Prisma.Decimal =>
  new Prisma.Decimal(v ?? 0);
const dateOnly = (value: Date): Date =>
  new Date(`${value.toISOString().slice(0, 10)}T00:00:00.000Z`);

/** Día de Lima de una columna con instante UTC sin zona. */
const limaDate = (column: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`((${column} AT TIME ZONE 'UTC') AT TIME ZONE 'America/Lima')::date`;

/** Asiento `e` contabilizado hasta el corte y no revertido hasta el corte. */
const effectiveAt = (asOf: string): Prisma.Sql => Prisma.sql`
  e.accounting_date <= ${asOf}::date AND NOT EXISTS (
    SELECT 1 FROM accounting_entries r
    WHERE r.reverses_entry_id = e.id AND r.accounting_date <= ${asOf}::date)`;

async function sumQuery(
  client: Client,
  query: Prisma.Sql,
): Promise<Prisma.Decimal> {
  const rows = await client.$queryRaw<{ v: Prisma.Decimal | null }[]>(query);
  return d(rows[0]?.v);
}

/** Saldo del mayor a la fecha contable de corte (opcionalmente de un solo origen). */
async function glNet(
  client: Client,
  accountIds: string[],
  sign: 1 | -1,
  asOf: string,
  sourceType?: AccountingSourceType,
): Promise<Prisma.Decimal> {
  if (accountIds.length === 0) return ZERO;
  const g = await client.accountingEntryLine.aggregate({
    where: {
      accountId: { in: accountIds },
      entry: {
        accountingDate: { lte: new Date(`${asOf}T00:00:00.000Z`) },
        ...(sourceType ? { sourceType } : {}),
      },
    },
    _sum: { debitAmount: true, creditAmount: true },
  });
  const net = d(g._sum.debitAmount).minus(d(g._sum.creditAmount));
  return sign === 1 ? net : net.neg();
}

function revaluationNote(amount: Prisma.Decimal): string | null {
  return amount.isZero()
    ? null
    : `Incluye revaluación cambiaria vigente al corte: ${amount.toFixed(2)}`;
}

function unavailable(
  control: ControlCode,
  status: 'NOT_CONFIGURED' | 'INSUFFICIENT_HISTORY',
  note: string | null,
): ControlResult {
  return {
    control,
    label: CONTROL_LABELS[control],
    status,
    auxiliary: null,
    ledger: null,
    difference: null,
    note,
  };
}

function result(
  control: ControlCode,
  aux: Prisma.Decimal | null,
  ledger: Prisma.Decimal | null,
  note: string | null = null,
): ControlResult {
  if (aux === null || ledger === null)
    return unavailable(control, 'NOT_CONFIGURED', note);
  const diff = ledger.minus(aux);
  return {
    control,
    label: CONTROL_LABELS[control],
    status: diff.isZero() ? 'OK' : 'DIFFERENCE',
    auxiliary: aux.toFixed(2),
    ledger: ledger.toFixed(2),
    difference: diff.toFixed(2),
    note,
  };
}

/** 1) Cuentas por cobrar: ventas y cobros vigentes al corte. */
async function receivables(
  client: Client,
  asOf: string,
): Promise<ControlResult> {
  const ar = await client.account.findFirst({
    where: { systemKey: AccountingSystemKey.ACCOUNTS_RECEIVABLE },
    select: { id: true },
  });
  if (ar === null) return result('RECEIVABLES', null, null);
  const end = endOfBusinessDayExclusiveUtc(asOf);
  const sales = await client.sale.aggregate({
    where: saleActiveAt(end),
    _sum: { total: true },
  });
  const paid = await client.payment.aggregate({
    where: { ...paymentActiveAt(end), sale: saleActiveAt(end) },
    _sum: { amount: true },
  });
  return result(
    'RECEIVABLES',
    d(sales._sum.total).minus(d(paid._sum.amount)),
    await glNet(client, [ar.id], 1, asOf),
  );
}

/** 2) Cuentas por pagar (cuentas de pasivo realmente utilizadas por las facturas). */
async function payables(client: Client, asOf: string): Promise<ControlResult> {
  const invoiceEntries = await client.purchaseInvoice.findMany({
    where: { postedEntryId: { not: null } },
    select: { postedEntryId: true },
  });
  const apMapped = await client.account.findFirst({
    where: { systemKey: AccountingSystemKey.ACCOUNTS_PAYABLE },
    select: { id: true },
  });
  const credits =
    invoiceEntries.length === 0
      ? []
      : await client.accountingEntryLine.findMany({
          where: {
            entryId: {
              in: invoiceEntries.map((i) => i.postedEntryId as string),
            },
            creditAmount: { gt: 0 },
          },
          select: { accountId: true },
        });
  const accounts = Array.from(
    new Set([
      ...credits.map((c) => c.accountId),
      ...(apMapped ? [apMapped.id] : []),
    ]),
  );
  if (accounts.length === 0)
    return result(
      'PAYABLES',
      null,
      null,
      'Sin facturas de compra contabilizadas',
    );
  const invoiced = await sumQuery(
    client,
    Prisma.sql`
      SELECT SUM(i.total_amount) AS v FROM purchase_invoices i
      JOIN accounting_entries e ON e.id = i.posted_entry_id
      WHERE ${effectiveAt(asOf)}`,
  );
  const paid = await sumQuery(
    client,
    Prisma.sql`
      SELECT SUM(a.carrying_base_amount) AS v FROM supplier_payment_allocations a
      JOIN supplier_payments p ON p.id = a.supplier_payment_id
      JOIN accounting_entries e ON e.id = p.posted_entry_id
      WHERE ${effectiveAt(asOf)}`,
  );
  const revaluation = await glNet(
    client,
    accounts,
    -1,
    asOf,
    AccountingSourceType.FX_REVALUATION,
  );
  return result(
    'PAYABLES',
    invoiced.minus(paid).plus(revaluation),
    await glNet(client, accounts, -1, asOf),
    revaluationNote(revaluation),
  );
}

/**
 * 3) Existencias valorizadas. Cada valorización cuenta desde la fecha contable de
 * su documento: recepción y saldo inicial usan la suya; el resto, el día en que
 * se registró (el mismo de su asiento).
 */
async function inventory(client: Client, asOf: string): Promise<ControlResult> {
  const accounts = new Set<string>();
  const resale = await client.account.findFirst({
    where: { systemKey: AccountingSystemKey.PURCHASE_RESALE_INVENTORY },
    select: { id: true },
  });
  if (resale) accounts.add(resale.id);
  for (const c of await client.category.findMany({
    where: { inventoryAccountId: { not: null } },
    select: { inventoryAccountId: true },
  }))
    accounts.add(c.inventoryAccountId as string);
  for (const a of await client.account.findMany({
    where: { receiptReclassificationTargetAccountId: { not: null } },
    select: { receiptReclassificationTargetAccountId: true },
  }))
    accounts.add(a.receiptReclassificationTargetAccountId as string);
  for (const o of await client.inventoryOpeningValuation.findMany({
    where: { inventoryAccountId: { not: null } },
    select: { inventoryAccountId: true },
  }))
    accounts.add(o.inventoryAccountId as string);

  const unvalued = await client.$queryRaw<{ n: bigint }[]>(Prisma.sql`
    SELECT COUNT(*)::bigint AS n FROM products WHERE is_inventory_tracked = true AND stock_current > 0 AND valuation_method IS NULL`);
  const pending = Number(unvalued[0]?.n ?? 0);
  const note =
    pending > 0
      ? `${asOf < businessToday() ? 'A la fecha actual (no al corte): ' : ''}${pending} producto(s) con stock sin valorizar`
      : null;
  if (accounts.size === 0) return result('INVENTORY', null, null, note);

  const valued = await sumQuery(
    client,
    Prisma.sql`
      SELECT SUM(CASE WHEN (v.source_type IN ('PURCHASE_RECEIPT','OPENING','ADJUSTMENT_IN','SALE_RETURN') AND v.event_type = 'ORIGINAL')
                        OR (v.source_type IN ('SALE','ADJUSTMENT_OUT','SUPPLIER_RETURN') AND v.event_type = 'REVERSAL')
                      THEN v.total_cost ELSE -v.total_cost END) AS v
      FROM inventory_valuations v
      LEFT JOIN purchase_receipt_lines rl ON rl.id = v.purchase_receipt_line_id
      LEFT JOIN purchase_receipts pr ON pr.id = rl.purchase_receipt_id
      LEFT JOIN inventory_opening_valuation_lines ol ON ol.id = v.opening_line_id
      LEFT JOIN inventory_opening_valuations o ON o.id = ol.opening_id
      WHERE (CASE WHEN v.event_type = 'ORIGINAL'
                  THEN COALESCE(pr.received_date, o.accounting_date, ${limaDate(Prisma.sql`v.created_at`)})
                  ELSE ${limaDate(Prisma.sql`v.created_at`)} END) <= ${asOf}::date`,
  );
  const adjusted = await sumQuery(
    client,
    Prisma.sql`
      SELECT SUM(a.amount) AS v FROM inventory_cost_adjustments a
      LEFT JOIN import_cost_capitalization_lines l ON l.id = a.import_cost_capitalization_line_id
      LEFT JOIN import_cost_capitalizations c ON c.id = l.capitalization_id
      WHERE COALESCE(c.accounting_date, ${limaDate(Prisma.sql`a.created_at`)}) <= ${asOf}::date`,
  );
  return result(
    'INVENTORY',
    valued.plus(adjusted),
    await glNet(client, Array.from(accounts), 1, asOf),
    note,
  );
}

/** 4) Tesorería: el libro unificado ya tiene el día de cada movimiento. */
async function treasury(client: Client, asOf: string): Promise<ControlResult> {
  const fas = await client.financialAccount.findMany({
    select: { accountId: true },
  });
  if (fas.length === 0)
    return result('TREASURY', null, null, 'Sin cuentas financieras');
  const accounts = fas.map((f) => f.accountId);
  const rows = await client.$queryRawUnsafe<{ s: Prisma.Decimal | null }[]>(
    `SELECT COALESCE(SUM(base),0) AS s FROM (${TREASURY_LEDGER_SQL}) l WHERE l.day <= $1::date`,
    asOf,
  );
  const revaluation = await glNet(
    client,
    accounts,
    1,
    asOf,
    AccountingSourceType.FX_REVALUATION,
  );
  return result(
    'TREASURY',
    d(rows[0]?.s).plus(revaluation),
    await glNet(client, accounts, 1, asOf),
    revaluationNote(revaluation),
  );
}

/** 5) Activos fijos: reconocidos, no dados de baja y depreciados hasta el corte. */
async function fixedAssets(
  client: Client,
  asOf: string,
): Promise<ControlResult> {
  const cats = await client.fixedAssetCategory.findMany();
  if (cats.length === 0)
    return result('FIXED_ASSETS', null, null, 'Sin categorías de activos');
  const cutoff = new Date(`${asOf}T00:00:00.000Z`);
  const assets = await client.fixedAsset.findMany({
    where: { status: { not: 'DRAFT' } },
    include: {
      disposal: { select: { disposalDate: true } },
      depreciationLines: {
        where: { active: true },
        select: { periodId: true, amount: true },
      },
      purchaseInvoiceLine: {
        select: { purchaseInvoice: { select: { accountingDate: true } } },
      },
    },
  });
  // Alta de activo existente contabilizada por R7 (POST_NEW): su asiento fija la fecha.
  const openingEntries = await client.accountingEntry.findMany({
    where: {
      sourceType: AccountingSourceType.DEPRECIATION,
      sourceId: { in: assets.map((a) => a.id) },
      eventType: 'ORIGINAL',
    },
    select: { sourceId: true, accountingDate: true },
  });
  const openingDates = new Map(
    openingEntries.map((e) => [e.sourceId, e.accountingDate]),
  );
  const periods = await client.accountingPeriod.findMany({
    select: { id: true, year: true, month: true },
  });
  const periodEnds = new Map(
    periods.map((p) => [p.id, new Date(Date.UTC(p.year, p.month, 0))]),
  );
  let net = ZERO;
  for (const a of assets) {
    const recognized = dateOnly(
      a.purchaseInvoiceLine?.purchaseInvoice.accountingDate ??
        openingDates.get(a.id) ??
        a.acquisitionDate,
    );
    if (recognized > cutoff) continue;
    if (a.disposal && dateOnly(a.disposal.disposalDate) <= cutoff) continue;
    const accumulated = a.depreciationLines.reduce((sum, line) => {
      const periodEnd = periodEnds.get(line.periodId);
      return periodEnd !== undefined && periodEnd <= cutoff
        ? sum.plus(line.amount)
        : sum;
    }, a.openingAccumulated);
    net = net.plus(a.acquisitionCost).minus(accumulated);
  }
  const cost = await glNet(
    client,
    cats.map((c) => c.assetAccountId),
    1,
    asOf,
  );
  const accumulatedLedger = await glNet(
    client,
    cats.map((c) => c.accumulatedAccountId),
    -1,
    asOf,
  );
  return result('FIXED_ASSETS', net, cost.minus(accumulatedLedger));
}

/** 6) Costos de importación: facturado menos capitalizado, ambos vigentes al corte. */
async function importCosts(
  client: Client,
  asOf: string,
): Promise<ControlResult> {
  const clearing = await client.account.findFirst({
    where: { systemKey: AccountingSystemKey.PURCHASE_IMPORT_COST_CLEARING },
    select: { id: true },
  });
  if (clearing === null)
    return result(
      'IMPORT_COSTS',
      null,
      null,
      'Falta la asignación PURCHASE_IMPORT_COST_CLEARING',
    );
  const invoiced = await sumQuery(
    client,
    Prisma.sql`
      SELECT SUM(l.line_total - l.creditable_tax_amount) AS v FROM purchase_invoice_lines l
      JOIN purchase_invoices i ON i.id = l.purchase_invoice_id
      JOIN accounting_entries e ON e.id = i.posted_entry_id
      WHERE l.purchase_purpose = 'IMPORT_COST' AND ${effectiveAt(asOf)}`,
  );
  const capitalized = await sumQuery(
    client,
    Prisma.sql`
      SELECT SUM(c.capitalized_total + c.regularized_total + c.period_expense_total) AS v
      FROM import_cost_capitalizations c
      WHERE c.accounting_date <= ${asOf}::date
        AND (c.reversed_at IS NULL OR ${limaDate(Prisma.sql`c.reversed_at`)} > ${asOf}::date)`,
  );
  return result(
    'IMPORT_COSTS',
    invoiced.minus(capitalized),
    await glNet(client, [clearing.id], 1, asOf),
    'Diferencia = importes facturados aún sin repartir/capitalizar o asientos manuales',
  );
}

/**
 * R7 (I): las seis conciliaciones entre auxiliares y Libro Mayor a la fecha de
 * corte `asOf` (inclusiva, America/Lima). Auxiliar y mayor se miden a la misma
 * fecha: lo registrado después no altera un corte anterior. SOLO LECTURA: nunca
 * corrige ni ajusta. Función pura sobre el cliente de base de datos para usarse
 * también en el checklist de cierre de R6.
 */
export async function computeControls(
  client: Client,
  asOf: string = businessToday(),
): Promise<ControlResult[]> {
  // Antes del asiento de apertura el mayor no tiene historia: no se concilia.
  const opening = await client.accountingEntry.findFirst({
    where: {
      entryKind: 'OPENING',
      eventType: 'ORIGINAL',
      reversedByEntry: null,
    },
    select: { accountingDate: true },
  });
  const openingDate = opening?.accountingDate.toISOString().slice(0, 10);
  if (openingDate !== undefined && asOf < openingDate)
    return (Object.keys(CONTROL_LABELS) as ControlCode[]).map((control) =>
      unavailable(
        control,
        'INSUFFICIENT_HISTORY',
        `El corte ${asOf} es anterior a la apertura del libro (${openingDate}): no hay saldos que conciliar`,
      ),
    );
  return [
    await receivables(client, asOf),
    await payables(client, asOf),
    await inventory(client, asOf),
    await treasury(client, asOf),
    await fixedAssets(client, asOf),
    await importCosts(client, asOf),
  ];
}
