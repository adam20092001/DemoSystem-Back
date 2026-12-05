import { Prisma } from '@prisma/client';
import {
  AccountBalanceRow,
  CashFlowEntryLine,
  CashFlowInput,
  computeBalanceSheet,
  computeCashFlow,
  computeEquityChanges,
  computeIncomeStatement,
} from './financial-statements.calculator';

const D = (v: string | number): Prisma.Decimal => new Prisma.Decimal(v);
const Z = D(0);

function row(
  over: Partial<AccountBalanceRow> & Pick<AccountBalanceRow, 'code' | 'type'>,
): AccountBalanceRow {
  return {
    id: over.code,
    name: over.code,
    level: 1,
    normalBalance: 'DEBIT',
    section: null,
    cashFlow: null,
    opening: Z,
    movDebit: Z,
    movCredit: Z,
    closeDebit: Z,
    closeCredit: Z,
    cumTo: Z,
    cumBeforeYear: Z,
    openingKindNet: Z,
    ...over,
  };
}

describe('computeBalanceSheet', () => {
  it('concilia Activo = Pasivo + Patrimonio con la utilidad como línea calculada', () => {
    const rows = [
      row({
        code: 'CASH',
        type: 'ASSET',
        section: 'CURRENT_ASSET',
        cumTo: D(700),
      }),
      row({
        code: 'CAP',
        type: 'EQUITY',
        section: 'EQUITY_CAPITAL',
        cumTo: D(-500),
      }),
      row({ code: 'REV', type: 'REVENUE', cumTo: D(-300) }),
      row({ code: 'EXP', type: 'EXPENSE', cumTo: D(100) }),
    ];
    const bs = computeBalanceSheet(rows);
    expect(bs.currentYearResult).toBe('200.00');
    expect(bs.totals.balanced).toBe(true);
    expect(bs.status).toBe('COMPLETE');
  });

  it('después del cierre la utilidad ya está en resultados acumulados (no se cuenta dos veces)', () => {
    const rows = [
      row({
        code: 'CASH',
        type: 'ASSET',
        section: 'CURRENT_ASSET',
        cumTo: D(700),
      }),
      row({
        code: 'CAP',
        type: 'EQUITY',
        section: 'EQUITY_CAPITAL',
        cumTo: D(-500),
      }),
      row({
        code: 'RET',
        type: 'EQUITY',
        section: 'EQUITY_RETAINED',
        cumTo: D(-200),
      }),
      row({ code: 'REV', type: 'REVENUE', cumTo: Z }),
    ];
    const bs = computeBalanceSheet(rows);
    expect(bs.currentYearResult).toBe('0.00');
    expect(bs.totals.balanced).toBe(true);
  });

  it('una cuenta correctora queda NEGATIVA dentro de su sección (signo por sección, no por cuenta)', () => {
    const rows = [
      row({
        code: 'FA',
        type: 'ASSET',
        section: 'NON_CURRENT_ASSET',
        cumTo: D(1000),
      }),
      row({
        code: 'DEP',
        type: 'ASSET',
        normalBalance: 'CREDIT',
        section: 'NON_CURRENT_ASSET',
        cumTo: D(-200),
      }),
      row({
        code: 'CAP',
        type: 'EQUITY',
        section: 'EQUITY_CAPITAL',
        cumTo: D(-800),
      }),
    ];
    const bs = computeBalanceSheet(rows);
    const section = bs.sections.find((s) => s.section === 'NON_CURRENT_ASSET');
    expect(section?.lines.find((l) => l.code === 'DEP')?.amount).toBe(
      '-200.00',
    );
    expect(section?.total).toBe('800.00');
    expect(bs.totals.balanced).toBe(true);
  });

  it('cuenta de balance sin sección con saldo: INCOMPLETE y se identifica (nunca se adivina)', () => {
    const bs = computeBalanceSheet([
      row({ code: 'X', type: 'ASSET', cumTo: D(10) }),
      row({
        code: 'CAP',
        type: 'EQUITY',
        section: 'EQUITY_CAPITAL',
        cumTo: D(-10),
      }),
    ]);
    expect(bs.status).toBe('INCOMPLETE');
    expect(bs.incompleteReasons[0].accounts?.[0].code).toBe('X');
  });
});

describe('cuentas «No aplica» (NONE) y de orden (MEMO)', () => {
  it('una cuenta de orden (MEMO) con saldo no entra al balance ni lo marca INCOMPLETE', () => {
    const bs = computeBalanceSheet([
      row({
        code: 'CASH',
        type: 'ASSET',
        section: 'CURRENT_ASSET',
        cumTo: D(100),
      }),
      row({
        code: 'CAP',
        type: 'EQUITY',
        section: 'EQUITY_CAPITAL',
        cumTo: D(-100),
      }),
      row({ code: '891', type: 'MEMO', section: 'NONE', cumTo: D(50) }),
    ]);
    expect(bs.status).toBe('COMPLETE');
    expect(bs.totals.balanced).toBe(true);
  });

  it('una cuenta real marcada «No aplica» con saldo se reporta (INCOMPLETE), no se oculta', () => {
    const bs = computeBalanceSheet([
      row({
        code: 'CASH',
        type: 'ASSET',
        section: 'CURRENT_ASSET',
        cumTo: D(100),
      }),
      row({ code: 'RARA', type: 'ASSET', section: 'NONE', cumTo: D(30) }),
      row({
        code: 'CAP',
        type: 'EQUITY',
        section: 'EQUITY_CAPITAL',
        cumTo: D(-130),
      }),
    ]);
    expect(bs.status).toBe('INCOMPLETE');
    expect(bs.incompleteReasons[0].accounts?.[0].code).toBe('RARA');
  });

  it('una cuenta sin decisión (null) es «pendiente de clasificación»; con NONE explícito y sin saldo no estorba', () => {
    const bs = computeBalanceSheet([
      row({ code: 'PEND', type: 'ASSET', section: null, cumTo: D(5) }),
      row({ code: 'ORD', type: 'ASSET', section: 'NONE', cumTo: Z }),
    ]);
    expect(bs.incompleteReasons[0].code).toBe('UNCLASSIFIED_ACCOUNTS');
    expect(bs.incompleteReasons[0].accounts?.map((a) => a.code)).toEqual([
      'PEND',
    ]);
  });
});

describe('computeIncomeStatement', () => {
  it('estructura por función y resultado neto', () => {
    const rows = [
      row({
        code: 'REV',
        type: 'REVENUE',
        normalBalance: 'CREDIT',
        section: 'REVENUE_OPERATING',
        movCredit: D(1000),
      }),
      row({
        code: 'DESC',
        type: 'CONTRA_REVENUE',
        section: 'REVENUE_OPERATING',
        movDebit: D(100),
      }),
      row({
        code: 'CV',
        type: 'COST',
        section: 'COST_OF_SALES',
        movDebit: D(400),
      }),
      row({
        code: 'ADM',
        type: 'EXPENSE',
        section: 'EXPENSE_ADMIN',
        movDebit: D(150),
      }),
      row({
        code: 'FIN',
        type: 'EXPENSE',
        section: 'EXPENSE_FINANCIAL',
        movDebit: D(50),
      }),
      row({
        code: 'IR',
        type: 'EXPENSE',
        section: 'INCOME_TAX',
        movDebit: D(30),
      }),
    ];
    const is = computeIncomeStatement(rows, true);
    expect(is.sections[0].total).toBe('900.00'); // la correctora resta dentro de ventas
    expect(is.subtotals.grossProfit).toBe('500.00');
    expect(is.subtotals.operatingIncome).toBe('350.00');
    expect(is.subtotals.netIncome).toBe('270.00');
    expect(is.difference).toBe('0.00');
    expect(is.status).toBe('COMPLETE');
  });

  it('cuenta de resultado sin sección con movimiento: INCOMPLETE y la diferencia con el libro queda visible', () => {
    const is = computeIncomeStatement(
      [
        row({
          code: 'REV',
          type: 'REVENUE',
          section: 'REVENUE_OPERATING',
          movCredit: D(100),
        }),
        row({ code: 'RARE', type: 'EXPENSE', movDebit: D(40) }),
      ],
      true,
    );
    expect(is.status).toBe('INCOMPLETE');
    expect(is.ledgerResult).toBe('60.00');
    expect(is.subtotals.netIncome).toBe('100.00');
    expect(is.difference).toBe('40.00');
  });
});

describe('computeEquityChanges', () => {
  it('saldo inicial + resultado + aportes = patrimonio del balance', () => {
    const rows = [
      row({
        code: 'CAP',
        type: 'EQUITY',
        section: 'EQUITY_CAPITAL',
        opening: D(-100),
        movCredit: D(400),
        cumTo: D(-500),
      }),
      row({ code: 'REV', type: 'REVENUE', movCredit: D(300) }),
      row({ code: 'EXP', type: 'EXPENSE', movDebit: D(100) }),
    ];
    const eq = computeEquityChanges(rows, D(700));
    expect(eq.rows.find((r) => r.key === 'FINAL')?.total).toBe('700.00');
    expect(eq.difference).toBe('0.00');
  });

  it('el traslado de cierre mueve el resultado a resultados acumulados sin cambiar el total', () => {
    const rows = [
      row({
        code: 'RET',
        type: 'EQUITY',
        section: 'EQUITY_RETAINED',
        closeCredit: D(200),
        cumTo: D(-200),
      }),
      row({
        code: 'REV',
        type: 'REVENUE',
        movCredit: D(300),
        closeDebit: D(300),
      }),
      row({
        code: 'EXP',
        type: 'EXPENSE',
        movDebit: D(100),
        closeCredit: D(100),
      }),
    ];
    const eq = computeEquityChanges(rows, D(200));
    expect(eq.rows.find((r) => r.key === 'PERIOD_RESULT')?.values.RESULT).toBe(
      '200.00',
    );
    expect(
      eq.rows.find((r) => r.key === 'RESULT_TRANSFER')?.values.RESULT,
    ).toBe('-200.00');
    expect(eq.rows.find((r) => r.key === 'FINAL')?.total).toBe('200.00');
    expect(eq.difference).toBe('0.00');
  });
});

describe('computeCashFlow', () => {
  const line = (over: Partial<CashFlowEntryLine>): CashFlowEntryLine => ({
    entryId: 'e1',
    description: 'd',
    accountId: 'a',
    code: 'A',
    name: 'A',
    section: null,
    cashFlow: null,
    net: Z,
    override: null,
    ...over,
  });
  const base: Omit<
    CashFlowInput,
    'entryLines' | 'closingCashLedger' | 'netIncome'
  > = {
    interestPaid: null,
    interestReceived: null,
    openingCash: Z,
    nonCashAdjustments: Z,
    workingCapitalChange: Z,
    unclassifiedBalanceAccounts: [],
    nonCashOperations: [],
  };

  it('un asiento sin línea de efectivo (compra financiada con deuda) no genera flujo', () => {
    const result = computeCashFlow({
      ...base,
      entryLines: [
        line({
          entryId: 'e1',
          code: 'ASSET',
          cashFlow: 'INVESTING',
          net: D(1000),
        }),
        line({
          entryId: 'e1',
          code: 'LOAN',
          cashFlow: 'FINANCING',
          net: D(-1000),
        }),
      ],
      closingCashLedger: Z,
      netIncome: Z,
    });
    expect(result.netChangeInCash).toBe('0.00');
    expect(result.status).toBe('COMPLETE');
  });

  it('cobro de ventas (operación) y aporte (financiación) concilian con el efectivo del mayor', () => {
    const result = computeCashFlow({
      ...base,
      entryLines: [
        line({
          entryId: 'e1',
          code: 'CASH',
          cashFlow: 'CASH_EQUIVALENT',
          net: D(300),
        }),
        line({
          entryId: 'e1',
          code: 'REV',
          cashFlow: 'OPERATING',
          net: D(-300),
        }),
        line({
          entryId: 'e2',
          code: 'CASH',
          cashFlow: 'CASH_EQUIVALENT',
          net: D(500),
        }),
        line({
          entryId: 'e2',
          code: 'CAP',
          cashFlow: 'FINANCING',
          net: D(-500),
        }),
      ],
      closingCashLedger: D(800),
      netIncome: D(300),
    });
    expect(
      result.categories.find((c) => c.category === 'OPERATING')?.total,
    ).toBe('300.00');
    expect(
      result.categories.find((c) => c.category === 'FINANCING')?.total,
    ).toBe('500.00');
    expect(result.closingCash).toBe('800.00');
    expect(result.status).toBe('COMPLETE');
  });

  it('contrapartida sin categoría: fila sin clasificar y estado INCOMPLETE; el override explícito la clasifica', () => {
    const lines = [
      line({
        entryId: 'e1',
        code: 'CASH',
        cashFlow: 'CASH_EQUIVALENT',
        net: D(100),
      }),
      line({ entryId: 'e1', code: 'OTRA', net: D(-100) }),
    ];
    const without = computeCashFlow({
      ...base,
      entryLines: lines,
      closingCashLedger: D(100),
      netIncome: Z,
    });
    expect(without.status).toBe('INCOMPLETE');
    expect(without.unclassified[0].code).toBe('OTRA');
    const withOverride = computeCashFlow({
      ...base,
      entryLines: lines.map((l) => ({ ...l, override: 'INVESTING' })),
      closingCashLedger: D(100),
      netIncome: Z,
    });
    expect(
      withOverride.categories.find((c) => c.category === 'INVESTING')?.total,
    ).toBe('100.00');
    expect(withOverride.unclassified).toHaveLength(0);
  });

  it('intereses: sin configuración con movimientos -> INCOMPLETE (X3); configurados -> clasifica; sin movimientos no bloquea', () => {
    const lines = [
      line({
        entryId: 'e1',
        code: 'CASH',
        cashFlow: 'CASH_EQUIVALENT',
        net: D(-20),
      }),
      line({
        entryId: 'e1',
        code: 'INT',
        section: 'EXPENSE_FINANCIAL',
        net: D(20),
      }),
    ];
    const pending = computeCashFlow({
      ...base,
      entryLines: lines,
      closingCashLedger: D(-20),
      netIncome: D(-20),
      nonCashAdjustments: Z,
    });
    expect(pending.incompleteReasons.map((r) => r.code)).toContain(
      'INTEREST_CLASSIFICATION_PENDING',
    );
    const configured = computeCashFlow({
      ...base,
      interestPaid: 'FINANCING',
      entryLines: lines,
      closingCashLedger: D(-20),
      netIncome: D(-20),
      nonCashAdjustments: D(20),
    });
    expect(
      configured.categories.find((c) => c.category === 'FINANCING')?.total,
    ).toBe('-20.00');
    expect(configured.status).toBe('COMPLETE');
    const none = computeCashFlow({
      ...base,
      entryLines: [],
      closingCashLedger: Z,
      netIncome: Z,
    });
    expect(none.status).toBe('COMPLETE');
  });
});
