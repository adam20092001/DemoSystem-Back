import { AccountingSystemKey, Prisma } from '@prisma/client';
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
  status: 'OK' | 'DIFFERENCE' | 'NOT_CONFIGURED';
  auxiliary: string | null;
  ledger: string | null;
  difference: string | null;
  note: string | null;
}

const ZERO = new Prisma.Decimal(0);
const d = (v: Prisma.Decimal.Value | null | undefined): Prisma.Decimal =>
  new Prisma.Decimal(v ?? 0);

async function glNet(
  client: Client,
  accountIds: string[],
  sign: 1 | -1,
): Promise<Prisma.Decimal> {
  if (accountIds.length === 0) return ZERO;
  const g = await client.accountingEntryLine.aggregate({
    where: { accountId: { in: accountIds } },
    _sum: { debitAmount: true, creditAmount: true },
  });
  const net = d(g._sum.debitAmount).minus(d(g._sum.creditAmount));
  return sign === 1 ? net : net.neg();
}

function result(
  control: ControlCode,
  label: string,
  aux: Prisma.Decimal | null,
  ledger: Prisma.Decimal | null,
  note: string | null = null,
): ControlResult {
  if (aux === null || ledger === null)
    return {
      control,
      label,
      status: 'NOT_CONFIGURED',
      auxiliary: null,
      ledger: null,
      difference: null,
      note,
    };
  const diff = ledger.minus(aux);
  return {
    control,
    label,
    status: diff.isZero() ? 'OK' : 'DIFFERENCE',
    auxiliary: aux.toFixed(2),
    ledger: ledger.toFixed(2),
    difference: diff.toFixed(2),
    note,
  };
}

/**
 * R7 (I): las seis conciliaciones entre auxiliares y Libro Mayor. SOLO LECTURA: nunca corrige ni
 * ajusta; cada diferencia se investiga desde el detalle de su módulo. Función pura sobre el cliente de
 * base de datos (sin inyección) para poder usarse también en el checklist de cierre de R6.
 */
export async function computeControls(
  client: Client,
): Promise<ControlResult[]> {
  const out: ControlResult[] = [];

  // 1) Cuentas por cobrar.
  const ar = await client.account.findFirst({
    where: { systemKey: AccountingSystemKey.ACCOUNTS_RECEIVABLE },
    select: { id: true },
  });
  const advC = await client.account.findFirst({
    where: { systemKey: AccountingSystemKey.CUSTOMER_ADVANCES },
    select: { id: true },
  });
  const arAux = d(
    (
      await client.sale.aggregate({
        where: { status: 'ACTIVE' },
        _sum: { balanceDue: true },
      })
    )._sum.balanceDue,
  );
  out.push(
    result(
      'RECEIVABLES',
      'Cuentas por cobrar vs. mayor',
      ar ? arAux : null,
      ar ? await glNet(client, [ar.id], 1) : null,
    ),
  );
  void advC;

  // 2) Cuentas por pagar (cuentas de pasivo realmente utilizadas por las facturas).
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
  const apAccounts = Array.from(
    new Set([
      ...credits.map((c) => c.accountId),
      ...(apMapped ? [apMapped.id] : []),
    ]),
  );
  if (apAccounts.length === 0)
    out.push(
      result(
        'PAYABLES',
        'Cuentas por pagar vs. mayor',
        null,
        null,
        'Sin facturas de compra contabilizadas',
      ),
    );
  else {
    const total = d(
      (
        await client.purchaseInvoice.aggregate({
          where: { status: 'CONFIRMED' },
          _sum: { totalAmount: true },
        })
      )._sum.totalAmount,
    );
    const paid = d(
      (
        await client.supplierPaymentAllocation.aggregate({
          where: {
            supplierPayment: { status: 'ACTIVE' },
            purchaseInvoice: { status: 'CONFIRMED' },
          },
          _sum: { carryingBaseAmount: true },
        })
      )._sum.carryingBaseAmount,
    );
    out.push(
      result(
        'PAYABLES',
        'Cuentas por pagar vs. mayor',
        total.minus(paid),
        await glNet(client, apAccounts, -1),
      ),
    );
  }

  // 3) Existencias valorizadas.
  const val = await client.$queryRaw<{ v: Prisma.Decimal | null }[]>(Prisma.sql`
    SELECT COALESCE(SUM(CASE WHEN (source_type IN ('PURCHASE_RECEIPT','OPENING','ADJUSTMENT_IN','SALE_RETURN') AND event_type = 'ORIGINAL')
                              OR (source_type IN ('SALE','ADJUSTMENT_OUT','SUPPLIER_RETURN') AND event_type = 'REVERSAL') THEN total_cost ELSE -total_cost END), 0) AS v
    FROM inventory_valuations`);
  const adj = d(
    (await client.inventoryCostAdjustment.aggregate({ _sum: { amount: true } }))
      ._sum.amount,
  );
  const invAccounts = new Set<string>();
  const resale = await client.account.findFirst({
    where: { systemKey: AccountingSystemKey.PURCHASE_RESALE_INVENTORY },
    select: { id: true },
  });
  if (resale) invAccounts.add(resale.id);
  for (const c of await client.category.findMany({
    where: { inventoryAccountId: { not: null } },
    select: { inventoryAccountId: true },
  }))
    invAccounts.add(c.inventoryAccountId as string);
  for (const a of await client.account.findMany({
    where: { receiptReclassificationTargetAccountId: { not: null } },
    select: { receiptReclassificationTargetAccountId: true },
  }))
    invAccounts.add(a.receiptReclassificationTargetAccountId as string);
  for (const o of await client.inventoryOpeningValuation.findMany({
    where: { inventoryAccountId: { not: null } },
    select: { inventoryAccountId: true },
  }))
    invAccounts.add(o.inventoryAccountId as string);
  const unvalued = await client.$queryRaw<{ n: bigint }[]>(Prisma.sql`
    SELECT COUNT(*)::bigint AS n FROM products WHERE is_inventory_tracked = true AND stock_current > 0 AND valuation_method IS NULL`);
  out.push(
    result(
      'INVENTORY',
      'Existencias valorizadas vs. mayor',
      invAccounts.size === 0 ? null : d(val[0]?.v).plus(adj),
      invAccounts.size === 0
        ? null
        : await glNet(client, Array.from(invAccounts), 1),
      Number(unvalued[0]?.n ?? 0) > 0
        ? `${unvalued[0].n} producto(s) con stock sin valorizar`
        : null,
    ),
  );

  // 4) Tesorería.
  const fas = await client.financialAccount.findMany({
    select: { id: true, accountId: true },
  });
  if (fas.length === 0)
    out.push(
      result(
        'TREASURY',
        'Bancos y cajas vs. mayor',
        null,
        null,
        'Sin cuentas financieras',
      ),
    );
  else {
    const aux = await client.$queryRawUnsafe<{ s: Prisma.Decimal | null }[]>(
      `SELECT COALESCE(SUM(base),0) AS s FROM (${TREASURY_LEDGER_SQL}) l`,
    );
    out.push(
      result(
        'TREASURY',
        'Bancos y cajas vs. mayor',
        d(aux[0]?.s),
        await glNet(
          client,
          fas.map((f) => f.accountId),
          1,
        ),
      ),
    );
  }

  // 5) Activos fijos (costo; la depreciación acumulada se detalla en su conciliación).
  const cats = await client.fixedAssetCategory.findMany();
  if (cats.length === 0)
    out.push(
      result(
        'FIXED_ASSETS',
        'Activos fijos vs. mayor',
        null,
        null,
        'Sin categorías de activos',
      ),
    );
  else {
    const assets = await client.fixedAsset.findMany({
      where: { status: 'ACTIVE' },
      select: { acquisitionCost: true, accumulatedDepreciation: true },
    });
    const net = assets.reduce(
      (s, a) => s.plus(a.acquisitionCost).minus(a.accumulatedDepreciation),
      ZERO,
    );
    const glCost = await glNet(
      client,
      cats.map((c) => c.assetAccountId),
      1,
    );
    const glAcc = await glNet(
      client,
      cats.map((c) => c.accumulatedAccountId),
      -1,
    );
    out.push(
      result(
        'FIXED_ASSETS',
        'Activos fijos (valor neto) vs. mayor',
        net,
        glCost.minus(glAcc),
      ),
    );
  }

  // 6) Costos de importación: cuenta puente vs. por capitalizar.
  const clearing = await client.account.findFirst({
    where: { systemKey: AccountingSystemKey.PURCHASE_IMPORT_COST_CLEARING },
    select: { id: true },
  });
  if (clearing === null)
    out.push(
      result(
        'IMPORT_COSTS',
        'Costos de importación vs. cuenta puente',
        null,
        null,
        'Falta la asignación PURCHASE_IMPORT_COST_CLEARING',
      ),
    );
  else {
    const invoiced = await client.$queryRaw<
      { s: Prisma.Decimal | null }[]
    >(Prisma.sql`
      SELECT COALESCE(SUM(l.line_total - l.creditable_tax_amount), 0) AS s FROM purchase_invoice_lines l
      JOIN purchase_invoices i ON i.id = l.purchase_invoice_id AND i.status = 'CONFIRMED'
      WHERE l.purchase_purpose = 'IMPORT_COST'`);
    const capitalized = d(
      (
        await client.importCostCapitalization.aggregate({
          where: { status: 'CONFIRMED' },
          _sum: {
            capitalizedTotal: true,
            regularizedTotal: true,
            periodExpenseTotal: true,
          },
        })
      )._sum.capitalizedTotal,
    )
      .plus(
        d(
          (
            await client.importCostCapitalization.aggregate({
              where: { status: 'CONFIRMED' },
              _sum: { regularizedTotal: true },
            })
          )._sum.regularizedTotal,
        ),
      )
      .plus(
        d(
          (
            await client.importCostCapitalization.aggregate({
              where: { status: 'CONFIRMED' },
              _sum: { periodExpenseTotal: true },
            })
          )._sum.periodExpenseTotal,
        ),
      );
    out.push(
      result(
        'IMPORT_COSTS',
        'Costos de importación vs. cuenta puente',
        d(invoiced[0]?.s).minus(capitalized),
        await glNet(client, [clearing.id], 1),
        'Diferencia = importes facturados aún sin repartir/capitalizar o asientos manuales',
      ),
    );
  }
  return out;
}
