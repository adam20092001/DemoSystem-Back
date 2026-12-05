import { Prisma } from '@prisma/client';
import {
  SECTION_NATURE,
  isBalanceSheetSection,
} from './account-classification.utils';

/**
 * R6 — cálculo PURO de los estados financieros (sin Prisma ni red) a partir
 * de saldos por cuenta ya agregados desde AccountingEntryLine. Reglas
 * comunes (ver docs/r6-accounting-general-plan.md §D0):
 *  - OPENING = saldo inicial, nunca movimiento.
 *  - Los asientos CLOSING_* nunca son movimiento operativo.
 *  - El signo de una cuenta lo fija la NATURALEZA DE SU SECCIÓN: una
 *    correctora queda negativa dentro de su sección sin lógica especial.
 *  - Una cuenta sin sección con saldo/movimiento NO se presenta ni se
 *    adivina: se lista y el estado queda INCOMPLETE.
 */
export type Dec = Prisma.Decimal;
const ZERO = new Prisma.Decimal(0);
const TOLERANCE = new Prisma.Decimal('0.005');

export interface AccountBalanceRow {
  id: string;
  code: string;
  name: string;
  type: string;
  level: number;
  normalBalance: 'DEBIT' | 'CREDIT';
  section: string | null;
  cashFlow: string | null;
  /** Débito − crédito: saldo inicial del rango (incluye OPENING). */
  opening: Dec;
  movDebit: Dec;
  movCredit: Dec;
  /** Movimiento de asientos CLOSING_* dentro del rango. */
  closeDebit: Dec;
  closeCredit: Dec;
  /** Débito − crédito acumulado a la fecha final (todos los asientos). */
  cumTo: Dec;
  /** Débito − crédito acumulado antes del 1 de enero del año de la fecha final. */
  cumBeforeYear: Dec;
  /** Débito − crédito de líneas OPENING hasta la fecha final. */
  openingKindNet: Dec;
}

export type StatementStatus = 'COMPLETE' | 'INCOMPLETE';

export interface IncompleteReason {
  code: string;
  message: string;
  accounts?: { code: string; name: string }[];
  entries?: { entryId: string; description: string; amount: string }[];
}

export interface StatementLine {
  accountId: string;
  code: string;
  name: string;
  level: number;
  amount: string;
}

export interface StatementSectionBlock {
  section: string;
  total: string;
  lines: StatementLine[];
}

export const RESULT_TYPES = new Set([
  'REVENUE',
  'CONTRA_REVENUE',
  'EXPENSE',
  'COST',
]);
const isResultType = (t: string): boolean => RESULT_TYPES.has(t);

function isClassified(section: string | null): section is string {
  return section !== null && section !== 'NONE';
}

function sectionSigned(section: string, net: Dec): Dec {
  return SECTION_NATURE[section as keyof typeof SECTION_NATURE] === 'DEBIT'
    ? net
    : net.negated();
}

function fmt(value: Dec): string {
  return value.toFixed(2);
}

function pushUnclassified(
  reasons: IncompleteReason[],
  accounts: AccountBalanceRow[],
  message: string,
): void {
  if (accounts.length === 0) {
    return;
  }
  reasons.push({
    code: 'UNCLASSIFIED_ACCOUNTS',
    message,
    accounts: accounts.map((a) => ({ code: a.code, name: a.name })),
  });
}

function sectionBlocks(
  rows: AccountBalanceRow[],
  sections: string[],
  amountOf: (row: AccountBalanceRow) => Dec,
): { blocks: StatementSectionBlock[]; byTotal: Map<string, Dec> } {
  const blocks: StatementSectionBlock[] = [];
  const byTotal = new Map<string, Dec>();
  for (const section of sections) {
    const lines: StatementLine[] = [];
    let total = ZERO;
    for (const row of rows) {
      if (row.section !== section) {
        continue;
      }
      const amount = amountOf(row);
      if (amount.isZero()) {
        continue;
      }
      total = total.plus(amount);
      lines.push({
        accountId: row.id,
        code: row.code,
        name: row.name,
        level: row.level,
        amount: fmt(amount),
      });
    }
    lines.sort((a, b) => a.code.localeCompare(b.code));
    blocks.push({ section, total: fmt(total), lines });
    byTotal.set(section, total);
  }
  return { blocks, byTotal };
}

// ---------------------------------------------------------------------
// Estado de situación financiera
// ---------------------------------------------------------------------
const BS_SECTIONS = [
  'CURRENT_ASSET',
  'NON_CURRENT_ASSET',
  'CURRENT_LIABILITY',
  'NON_CURRENT_LIABILITY',
  'EQUITY_CAPITAL',
  'EQUITY_RESERVES',
  'EQUITY_RETAINED',
  'EQUITY_OTHER',
];

export interface BalanceSheetResult {
  status: StatementStatus;
  incompleteReasons: IncompleteReason[];
  sections: StatementSectionBlock[];
  currentYearResult: string;
  priorYearsUnclosedResult: string;
  totals: {
    assets: string;
    liabilities: string;
    equity: string;
    liabilitiesAndEquity: string;
    difference: string;
    balanced: boolean;
  };
}

export function computeBalanceSheet(
  rows: AccountBalanceRow[],
): BalanceSheetResult {
  const reasons: IncompleteReason[] = [];
  // MEMO (cuentas de orden / saldos intermedios) nunca participa en el balance.
  const bsRows = rows.filter((r) => !isResultType(r.type) && r.type !== 'MEMO');
  // Pendiente = sin decisión (null). «No aplica» (NONE) es una decisión explícita,
  // pero una cuenta real marcada así con saldo se reporta aparte.
  const unclassified = bsRows.filter(
    (r) => r.section === null && !r.cumTo.isZero(),
  );
  pushUnclassified(
    reasons,
    bsRows.filter((r) => r.section === 'NONE' && !r.cumTo.isZero()),
    'Cuentas de activo, pasivo o patrimonio marcadas «No aplica» con saldo; deben pertenecer a una sección del balance.',
  );
  const misplaced = bsRows.filter(
    (r) =>
      isClassified(r.section) && !isBalanceSheetSection(r.section as never),
  );
  pushUnclassified(
    reasons,
    unclassified,
    'Cuentas de balance con saldo sin sección de estado financiero; clasifíquelas para completar el estado.',
  );
  pushUnclassified(
    reasons,
    misplaced.filter((r) => !r.cumTo.isZero()),
    'Cuentas de balance clasificadas en una sección de resultados.',
  );

  const { blocks, byTotal } = sectionBlocks(bsRows, BS_SECTIONS, (r) =>
    sectionSigned(r.section as string, r.cumTo),
  );

  let currentYear = ZERO; // crédito − débito
  let prior = ZERO;
  for (const r of rows) {
    if (!isResultType(r.type)) {
      continue;
    }
    currentYear = currentYear.minus(r.cumTo.minus(r.cumBeforeYear));
    prior = prior.minus(r.cumBeforeYear);
  }

  const assets = (byTotal.get('CURRENT_ASSET') ?? ZERO).plus(
    byTotal.get('NON_CURRENT_ASSET') ?? ZERO,
  );
  const liabilities = (byTotal.get('CURRENT_LIABILITY') ?? ZERO).plus(
    byTotal.get('NON_CURRENT_LIABILITY') ?? ZERO,
  );
  const equity = [
    'EQUITY_CAPITAL',
    'EQUITY_RESERVES',
    'EQUITY_RETAINED',
    'EQUITY_OTHER',
  ]
    .reduce((acc, s) => acc.plus(byTotal.get(s) ?? ZERO), ZERO)
    .plus(currentYear)
    .plus(prior);
  const diff = assets.minus(liabilities.plus(equity));
  const balanced = diff.abs().lt(TOLERANCE);
  if (!balanced && reasons.length === 0) {
    reasons.push({
      code: 'DOES_NOT_BALANCE',
      message: `Activo no iguala a Pasivo + Patrimonio (diferencia ${fmt(diff)}).`,
    });
  }
  return {
    status: reasons.length === 0 ? 'COMPLETE' : 'INCOMPLETE',
    incompleteReasons: reasons,
    sections: blocks,
    currentYearResult: fmt(currentYear),
    priorYearsUnclosedResult: fmt(prior),
    totals: {
      assets: fmt(assets),
      liabilities: fmt(liabilities),
      equity: fmt(equity),
      liabilitiesAndEquity: fmt(liabilities.plus(equity)),
      difference: fmt(diff),
      balanced,
    },
  };
}

// ---------------------------------------------------------------------
// Estado de resultados (por función)
// ---------------------------------------------------------------------
const IS_SECTIONS = [
  'REVENUE_OPERATING',
  'COST_OF_SALES',
  'EXPENSE_SELLING',
  'EXPENSE_ADMIN',
  'INCOME_FINANCIAL',
  'EXPENSE_FINANCIAL',
  'INCOME_OTHER',
  'EXPENSE_OTHER',
  'INCOME_TAX',
];

export interface IncomeStatementResult {
  status: StatementStatus;
  incompleteReasons: IncompleteReason[];
  sections: StatementSectionBlock[];
  subtotals: {
    grossProfit: string;
    operatingIncome: string;
    incomeBeforeTax: string;
    netIncome: string;
  };
  /** Resultado por tipo de cuenta (Σ ingresos − gastos), independiente de la clasificación. */
  ledgerResult: string;
  /** netIncome clasificado − ledgerResult: distinto de 0 solo con cuentas sin clasificar. */
  difference: string;
  /** Parte del resultado acumulado incorporada por saldos iniciales (memo). */
  openingResultCarried: string;
}

export function computeIncomeStatement(
  rows: AccountBalanceRow[],
  openingYearMatches: boolean,
): IncomeStatementResult {
  const reasons: IncompleteReason[] = [];
  const pl = rows.filter((r) => isResultType(r.type));
  const movement = (r: AccountBalanceRow): Dec => r.movDebit.minus(r.movCredit);
  const unclassified = pl.filter(
    (r) => r.section === null && !movement(r).isZero(),
  );
  pushUnclassified(
    reasons,
    pl.filter((r) => r.section === 'NONE' && !movement(r).isZero()),
    'Cuentas de resultado marcadas «No aplica» con movimiento; deben pertenecer a una sección del estado de resultados.',
  );
  const misplaced = pl.filter(
    (r) =>
      isClassified(r.section) &&
      isBalanceSheetSection(r.section as never) &&
      !movement(r).isZero(),
  );
  pushUnclassified(
    reasons,
    unclassified,
    'Cuentas de resultado con movimiento sin sección; clasifíquelas para presentar el estado completo.',
  );
  pushUnclassified(
    reasons,
    misplaced,
    'Cuentas de resultado clasificadas en una sección de balance.',
  );

  const { blocks, byTotal } = sectionBlocks(pl, IS_SECTIONS, (r) =>
    sectionSigned(r.section as string, movement(r)),
  );
  const t = (s: string): Dec => byTotal.get(s) ?? ZERO;
  const gross = t('REVENUE_OPERATING').minus(t('COST_OF_SALES'));
  const operating = gross.minus(t('EXPENSE_SELLING')).minus(t('EXPENSE_ADMIN'));
  const beforeTax = operating
    .plus(t('INCOME_FINANCIAL'))
    .minus(t('EXPENSE_FINANCIAL'))
    .plus(t('INCOME_OTHER'))
    .minus(t('EXPENSE_OTHER'));
  const net = beforeTax.minus(t('INCOME_TAX'));
  const ledger = pl.reduce((acc, r) => acc.minus(movement(r)), ZERO);
  const diff = net.minus(ledger);

  const carried = openingYearMatches
    ? pl.reduce((acc, r) => acc.minus(r.openingKindNet), ZERO)
    : ZERO;

  return {
    status: reasons.length === 0 ? 'COMPLETE' : 'INCOMPLETE',
    incompleteReasons: reasons,
    sections: blocks,
    subtotals: {
      grossProfit: fmt(gross),
      operatingIncome: fmt(operating),
      incomeBeforeTax: fmt(beforeTax),
      netIncome: fmt(net),
    },
    ledgerResult: fmt(ledger),
    difference: fmt(diff),
    openingResultCarried: fmt(carried),
  };
}

// ---------------------------------------------------------------------
// Estado de cambios en el patrimonio
// ---------------------------------------------------------------------
const EQ_COLUMNS = [
  'EQUITY_CAPITAL',
  'EQUITY_RESERVES',
  'EQUITY_RETAINED',
  'EQUITY_OTHER',
  'RESULT',
] as const;
type EqColumn = (typeof EQ_COLUMNS)[number];

export interface EquityChangesResult {
  status: StatementStatus;
  incompleteReasons: IncompleteReason[];
  columns: readonly EqColumn[];
  rows: {
    key: string;
    label: string;
    values: Record<EqColumn, string>;
    total: string;
  }[];
  detail: {
    code: string;
    name: string;
    section: string;
    increases: string;
    decreases: string;
  }[];
  finalBalanceTotal: string;
  balanceSheetEquity: string;
  difference: string;
}

export function computeEquityChanges(
  rows: AccountBalanceRow[],
  balanceSheetEquity: Dec,
): EquityChangesResult {
  const reasons: IncompleteReason[] = [];
  const equityRows = rows.filter((r) => r.type === 'EQUITY');
  const unclassified = equityRows.filter(
    (r) =>
      !(isClassified(r.section) && String(r.section).startsWith('EQUITY_')) &&
      (!r.opening.isZero() ||
        !r.movDebit.isZero() ||
        !r.movCredit.isZero() ||
        !r.cumTo.isZero()),
  );
  pushUnclassified(
    reasons,
    unclassified,
    'Cuentas de patrimonio con saldo o movimiento sin sección EQUITY_*; clasifíquelas para completar el estado.',
  );

  const zeroCols = (): Record<EqColumn, Dec> => ({
    EQUITY_CAPITAL: ZERO,
    EQUITY_RESERVES: ZERO,
    EQUITY_RETAINED: ZERO,
    EQUITY_OTHER: ZERO,
    RESULT: ZERO,
  });
  const initial = zeroCols();
  const increases = zeroCols();
  const decreases = zeroCols();
  const transfer = zeroCols();
  const periodResult = zeroCols();
  const detail: EquityChangesResult['detail'] = [];

  for (const r of equityRows) {
    if (!isClassified(r.section) || !String(r.section).startsWith('EQUITY_')) {
      continue;
    }
    const col = r.section as EqColumn;
    initial[col] = initial[col].plus(r.opening.negated());
    increases[col] = increases[col].plus(r.movCredit);
    decreases[col] = decreases[col].plus(r.movDebit);
    transfer[col] = transfer[col].plus(r.closeCredit.minus(r.closeDebit));
    if (!r.movCredit.isZero() || !r.movDebit.isZero()) {
      detail.push({
        code: r.code,
        name: r.name,
        section: String(r.section),
        increases: fmt(r.movCredit),
        decreases: fmt(r.movDebit),
      });
    }
  }
  for (const r of rows) {
    if (!isResultType(r.type)) {
      continue;
    }
    initial.RESULT = initial.RESULT.plus(r.opening.negated());
    periodResult.RESULT = periodResult.RESULT.plus(
      r.movCredit.minus(r.movDebit),
    );
    transfer.RESULT = transfer.RESULT.plus(r.closeCredit.minus(r.closeDebit));
  }

  const build = (
    key: string,
    label: string,
    v: Record<EqColumn, Dec>,
  ): EquityChangesResult['rows'][number] => {
    const values = {} as Record<EqColumn, string>;
    let total = ZERO;
    for (const c of EQ_COLUMNS) {
      values[c] = fmt(v[c]);
      total = total.plus(v[c]);
    }
    return { key, label, values, total: fmt(total) };
  };
  const finalCols = zeroCols();
  for (const c of EQ_COLUMNS) {
    finalCols[c] = initial[c]
      .plus(periodResult[c])
      .plus(transfer[c])
      .plus(increases[c])
      .minus(decreases[c]);
  }
  const finalTotal = EQ_COLUMNS.reduce((a, c) => a.plus(finalCols[c]), ZERO);
  const diff = finalTotal.minus(balanceSheetEquity);
  if (diff.abs().gte(TOLERANCE) && reasons.length === 0) {
    reasons.push({
      code: 'DOES_NOT_MATCH_BALANCE_SHEET',
      message: `El saldo final del patrimonio difiere del patrimonio del balance en ${fmt(diff)}.`,
    });
  }
  return {
    status: reasons.length === 0 ? 'COMPLETE' : 'INCOMPLETE',
    incompleteReasons: reasons,
    columns: EQ_COLUMNS,
    rows: [
      build('INITIAL', 'Saldo inicial', initial),
      build('PERIOD_RESULT', 'Resultado del periodo', periodResult),
      build(
        'RESULT_TRANSFER',
        'Traslado del resultado (cierre anual)',
        transfer,
      ),
      build('INCREASES', 'Aumentos', increases),
      build('DECREASES', 'Disminuciones', decreases),
      build('FINAL', 'Saldo final', finalCols),
    ],
    detail: detail.sort((a, b) => a.code.localeCompare(b.code)),
    finalBalanceTotal: fmt(finalTotal),
    balanceSheetEquity: fmt(balanceSheetEquity),
    difference: fmt(diff),
  };
}

// ---------------------------------------------------------------------
// Flujo de efectivo: atribución por asiento
// ---------------------------------------------------------------------
export interface CashFlowEntryLine {
  entryId: string;
  description: string;
  accountId: string;
  code: string;
  name: string;
  section: string | null;
  cashFlow: string | null;
  net: Dec; // débito − crédito
  /** Override explícito del asiento (tabla de clasificaciones). */
  override: string | null;
}

export interface CashFlowInput {
  entryLines: CashFlowEntryLine[];
  interestPaid: 'OPERATING' | 'INVESTING' | 'FINANCING' | null;
  interestReceived: 'OPERATING' | 'INVESTING' | 'FINANCING' | null;
  openingCash: Dec;
  closingCashLedger: Dec;
  netIncome: Dec;
  /** Ajustes no monetarios: Σ(débito−crédito) de cuentas de resultado NON_CASH_ADJUSTMENT. */
  nonCashAdjustments: Dec;
  /** Variaciones de capital de trabajo: Σ −(débito−crédito) de cuentas de balance OPERATING. */
  workingCapitalChange: Dec;
  /** Cuentas de balance con movimiento y sin categoría de flujo. */
  unclassifiedBalanceAccounts: { code: string; name: string }[];
  nonCashOperations: { entryId: string; description: string; amount: string }[];
}

export interface CashFlowResult {
  status: StatementStatus;
  incompleteReasons: IncompleteReason[];
  categories: {
    category: 'OPERATING' | 'INVESTING' | 'FINANCING';
    total: string;
    lines: { code: string; name: string; amount: string }[];
  }[];
  unclassified: { code: string; name: string; amount: string }[];
  /** Asientos con efecto de efectivo sin clasificar (para el override explícito por asiento). */
  unclassifiedEntries: {
    entryId: string;
    description: string;
    amount: string;
  }[];
  netChangeInCash: string;
  openingCash: string;
  closingCash: string;
  closingCashLedger: string;
  difference: string;
  indirect: {
    netIncome: string;
    nonCashAdjustments: string;
    workingCapitalChange: string;
    operatingIndirect: string;
    operatingAttributed: string;
    difference: string;
  };
  nonCashOperations: { entryId: string; description: string; amount: string }[];
}

const CASH = 'CASH_EQUIVALENT';
const FLOW_CATEGORIES = ['OPERATING', 'INVESTING', 'FINANCING'] as const;

type Bucket = Map<string, { code: string; name: string; amount: Dec }>;

export function computeCashFlow(input: CashFlowInput): CashFlowResult {
  const reasons: IncompleteReason[] = [];
  const byEntry = new Map<string, CashFlowEntryLine[]>();
  for (const l of input.entryLines) {
    const list = byEntry.get(l.entryId) ?? [];
    list.push(l);
    byEntry.set(l.entryId, list);
  }

  const catTotals = new Map<string, Bucket>();
  const unclassified = new Map<
    string,
    { code: string; name: string; amount: Dec }
  >();
  let netChange = ZERO;
  let interestPending = false;
  const pendingEntries = new Map<
    string,
    { entryId: string; description: string; amount: Dec }
  >();

  const add = (
    cat: string | null,
    line: CashFlowEntryLine,
    amount: Dec,
  ): void => {
    const bucket: Bucket =
      cat === null
        ? unclassified
        : (catTotals.get(cat) ?? (new Map() as Bucket));
    if (cat !== null && !catTotals.has(cat)) {
      catTotals.set(cat, bucket);
    }
    if (cat === null) {
      const entry = pendingEntries.get(line.entryId) ?? {
        entryId: line.entryId,
        description: line.description,
        amount: ZERO,
      };
      entry.amount = entry.amount.plus(amount);
      pendingEntries.set(line.entryId, entry);
    }
    const prev = bucket.get(line.code) ?? {
      code: line.code,
      name: line.name,
      amount: ZERO,
    };
    prev.amount = prev.amount.plus(amount);
    bucket.set(line.code, prev);
  };

  for (const lines of byEntry.values()) {
    const cashLines = lines.filter((l) => l.cashFlow === CASH);
    if (cashLines.length === 0) {
      continue; // sin movimiento real de efectivo: excluido
    }
    const counterparts = lines.filter((l) => l.cashFlow !== CASH);
    const override = lines[0].override;
    for (const cp of counterparts) {
      const effect = cp.net.negated(); // aporte de esta contrapartida al efectivo
      netChange = netChange.plus(effect);
      if (
        override !== null &&
        (FLOW_CATEGORIES as readonly string[]).includes(override)
      ) {
        add(override, cp, effect);
        continue;
      }
      let cat: string | null = null;
      if ((FLOW_CATEGORIES as readonly string[]).includes(cp.cashFlow ?? '')) {
        cat = cp.cashFlow;
      } else if (
        (cp.cashFlow === null || cp.cashFlow === 'NONE') &&
        (cp.section === 'EXPENSE_FINANCIAL' ||
          cp.section === 'INCOME_FINANCIAL')
      ) {
        cat =
          cp.section === 'EXPENSE_FINANCIAL'
            ? input.interestPaid
            : input.interestReceived;
        if (cat === null) {
          interestPending = true;
        }
      }
      add(cat, cp, effect);
    }
    // Entradas de efectivo sin contrapartida (traspaso entre cuentas de efectivo): neto 0.
  }

  const categories = FLOW_CATEGORIES.map((category) => {
    const bucket: Bucket = catTotals.get(category) ?? (new Map() as Bucket);
    const lines = Array.from(bucket.values())
      .filter((l) => !l.amount.isZero())
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((l) => ({ code: l.code, name: l.name, amount: fmt(l.amount) }));
    const total = lines.reduce(
      (a, l) => a.plus(new Prisma.Decimal(l.amount)),
      ZERO,
    );
    return { category, total: fmt(total), lines };
  });
  const unclassifiedLines = Array.from(unclassified.values())
    .filter((l) => !l.amount.isZero())
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((l) => ({ code: l.code, name: l.name, amount: fmt(l.amount) }));

  if (unclassifiedLines.length > 0) {
    reasons.push({
      code: interestPending
        ? 'INTEREST_CLASSIFICATION_PENDING'
        : 'UNCLASSIFIED_CASH_MOVEMENTS',
      message: interestPending
        ? 'Hay movimientos de efectivo por intereses y la clasificación de intereses no está configurada.'
        : 'Hay movimientos de efectivo cuya contrapartida no tiene categoría de flujo; clasifique las cuentas o el asiento.',
      accounts: unclassifiedLines.map((l) => ({ code: l.code, name: l.name })),
    });
  }

  const operatingAttributed = new Prisma.Decimal(
    categories.find((c) => c.category === 'OPERATING')?.total ?? '0',
  );
  const operatingIndirect = input.netIncome
    .plus(input.nonCashAdjustments)
    .plus(input.workingCapitalChange);
  const indirectDiff = operatingIndirect.minus(operatingAttributed);
  if (indirectDiff.abs().gte(TOLERANCE)) {
    reasons.push({
      code: 'OPERATING_RECONCILIATION_DIFFERENCE',
      message: `El flujo operativo indirecto difiere de la atribución por asiento en ${fmt(indirectDiff)}: revise cuentas de balance sin categoría de flujo o partidas no monetarias.`,
      accounts: input.unclassifiedBalanceAccounts,
    });
  }

  const closing = input.openingCash.plus(netChange);
  const diff = closing.minus(input.closingCashLedger);
  if (diff.abs().gte(TOLERANCE)) {
    reasons.push({
      code: 'CASH_DOES_NOT_MATCH_LEDGER',
      message: `El efectivo final calculado difiere del mayor en ${fmt(diff)}.`,
    });
  }

  return {
    status: reasons.length === 0 ? 'COMPLETE' : 'INCOMPLETE',
    incompleteReasons: reasons,
    categories,
    unclassified: unclassifiedLines,
    unclassifiedEntries: Array.from(pendingEntries.values()).map((e) => ({
      entryId: e.entryId,
      description: e.description,
      amount: fmt(e.amount),
    })),
    netChangeInCash: fmt(netChange),
    openingCash: fmt(input.openingCash),
    closingCash: fmt(closing),
    closingCashLedger: fmt(input.closingCashLedger),
    difference: fmt(diff),
    indirect: {
      netIncome: fmt(input.netIncome),
      nonCashAdjustments: fmt(input.nonCashAdjustments),
      workingCapitalChange: fmt(input.workingCapitalChange),
      operatingIndirect: fmt(operatingIndirect),
      operatingAttributed: fmt(operatingAttributed),
      difference: fmt(indirectDiff),
    },
    nonCashOperations: input.nonCashOperations,
  };
}
