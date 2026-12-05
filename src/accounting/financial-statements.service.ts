import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, RoleName } from '@prisma/client';
import { ExcelColumn } from '../common/excel/excel-column';
import { ExcelExportService } from '../common/excel/excel-export.service';
import { FieldBadRequestException } from '../common/errors/error-contract';
import { PrismaService } from '../database/prisma.service';
import { assertCanReadAccounting } from './accounting-roles';
import {
  AccountBalanceRow,
  BalanceSheetResult,
  CashFlowEntryLine,
  CashFlowResult,
  EquityChangesResult,
  IncomeStatementResult,
  RESULT_TYPES,
  computeBalanceSheet,
  computeCashFlow,
  computeEquityChanges,
  computeIncomeStatement,
} from './financial-statements.calculator';

export const STATEMENT_DISCLAIMER =
  'Informe de gestión derivado de los libros contables. No es un estado financiero certificado ni una declaración tributaria.';

const D = Prisma.Decimal;
const ZERO = new D(0);

interface StatementMeta {
  generatedAt: string;
  disclaimer: string;
  hasOpeningBalances: boolean;
  /** true cuando no existe asiento de apertura: el libro puede no incluir saldos previos. */
  partialLedger: boolean;
  ledgerStartDate: string | null;
}

interface RawBalance {
  id: string;
  code: string;
  name: string;
  type: string;
  level: number;
  normal_balance: string | null;
  statement_section: string | null;
  cash_flow_category: string | null;
  opening: string;
  mov_debit: string;
  mov_credit: string;
  close_debit: string;
  close_credit: string;
  cum_to: string;
  cum_before_year: string;
  opening_kind_net: string;
}

function assertRange(from: string, to: string): void {
  if (from > to) {
    throw new FieldBadRequestException({
      message: 'El rango de fechas es inválido: from es posterior a to',
      code: 'INVALID_DATE_RANGE',
      field: 'from',
      type: 'BUSINESS',
    });
  }
}

type Tx = Prisma.TransactionClient;

/**
 * R6: estados financieros de SOLO LECTURA (situación financiera, resultados,
 * flujo de efectivo, cambios en el patrimonio) derivados exclusivamente de
 * AccountingEntryLine en una transacción REPEATABLE READ. Nunca escribe y
 * nunca calcula una fuente de saldo paralela. Ver financial-statements.
 * calculator.ts para las reglas (OPENING = saldo inicial, cierres excluidos,
 * signo por sección, nada se adivina).
 */
@Injectable()
export class FinancialStatementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly excel: ExcelExportService,
  ) {}

  // ------------------------------------------------------------------
  // API de lectura
  // ------------------------------------------------------------------
  async balanceSheet(
    query: { asOf: string; compareAsOf?: string },
    role: RoleName,
  ): Promise<{
    meta: StatementMeta;
    asOf: string;
    current: BalanceSheetResult;
    comparative: (BalanceSheetResult & { asOf: string }) | null;
  }> {
    assertCanReadAccounting(role);
    return this.snapshot(async (tx) => {
      const current = computeBalanceSheet(
        await this.loadBalances(tx, query.asOf, query.asOf),
      );
      const comparative =
        query.compareAsOf === undefined
          ? null
          : {
              asOf: query.compareAsOf,
              ...computeBalanceSheet(
                await this.loadBalances(
                  tx,
                  query.compareAsOf,
                  query.compareAsOf,
                ),
              ),
            };
      return {
        meta: await this.meta(tx),
        asOf: query.asOf,
        current,
        comparative,
      };
    });
  }

  async incomeStatement(
    query: {
      from: string;
      to: string;
      compareFrom?: string;
      compareTo?: string;
    },
    role: RoleName,
  ): Promise<{
    meta: StatementMeta;
    from: string;
    to: string;
    current: IncomeStatementResult;
    comparative: (IncomeStatementResult & { from: string; to: string }) | null;
    variation: {
      netIncomeAbsolute: string;
      netIncomePercent: string | null;
    } | null;
  }> {
    assertCanReadAccounting(role);
    assertRange(query.from, query.to);
    if ((query.compareFrom === undefined) !== (query.compareTo === undefined)) {
      throw new BadRequestException(
        'compareFrom y compareTo deben enviarse juntos',
      );
    }
    return this.snapshot(async (tx) => {
      const rows = await this.loadBalances(tx, query.from, query.to);
      const current = computeIncomeStatement(rows, true);
      let comparative:
        (IncomeStatementResult & { from: string; to: string }) | null = null;
      let variation: {
        netIncomeAbsolute: string;
        netIncomePercent: string | null;
      } | null = null;
      if (query.compareFrom !== undefined && query.compareTo !== undefined) {
        assertRange(query.compareFrom, query.compareTo);
        const cmpRows = await this.loadBalances(
          tx,
          query.compareFrom,
          query.compareTo,
        );
        comparative = {
          from: query.compareFrom,
          to: query.compareTo,
          ...computeIncomeStatement(cmpRows, true),
        };
        const cur = new D(current.subtotals.netIncome);
        const prev = new D(comparative.subtotals.netIncome);
        variation = {
          netIncomeAbsolute: cur.minus(prev).toFixed(2),
          netIncomePercent: prev.isZero()
            ? null
            : cur.minus(prev).div(prev.abs()).times(100).toFixed(2),
        };
      }
      return {
        meta: await this.meta(tx),
        from: query.from,
        to: query.to,
        current,
        comparative,
        variation,
      };
    });
  }

  async equityChanges(
    query: { from: string; to: string },
    role: RoleName,
  ): Promise<{
    meta: StatementMeta;
    from: string;
    to: string;
    result: EquityChangesResult;
  }> {
    assertCanReadAccounting(role);
    assertRange(query.from, query.to);
    return this.snapshot(async (tx) => {
      const rows = await this.loadBalances(tx, query.from, query.to);
      const bs = computeBalanceSheet(rows);
      const result = computeEquityChanges(rows, new D(bs.totals.equity));
      return {
        meta: await this.meta(tx),
        from: query.from,
        to: query.to,
        result,
      };
    });
  }

  async cashFlow(
    query: { from: string; to: string },
    role: RoleName,
  ): Promise<{
    meta: StatementMeta;
    from: string;
    to: string;
    result: CashFlowResult;
  }> {
    assertCanReadAccounting(role);
    assertRange(query.from, query.to);
    return this.snapshot(async (tx) => {
      const rows = await this.loadBalances(tx, query.from, query.to);
      const settings = await tx.accountingSettings.findUnique({
        where: { id: 'singleton' },
      });
      const entryLines = await this.loadCashFlowLines(tx, query.from, query.to);
      const nonCashOperations = await this.loadNonCashOperations(
        tx,
        query.from,
        query.to,
      );

      const interestPaid = settings?.cashFlowInterestPaid ?? null;
      const interestReceived = settings?.cashFlowInterestReceived ?? null;
      const income = computeIncomeStatement(rows, true);

      let nonCash = ZERO;
      let workingCapital = ZERO;
      const unclassifiedBalance: { code: string; name: string }[] = [];
      let openingCash = ZERO;
      let closingCashLedger = ZERO;
      for (const r of rows) {
        const movement = r.movDebit.minus(r.movCredit);
        if (r.cashFlow === 'CASH_EQUIVALENT') {
          openingCash = openingCash.plus(r.opening);
          closingCashLedger = closingCashLedger.plus(r.cumTo);
          continue;
        }
        if (RESULT_TYPES.has(r.type)) {
          let resolved = r.cashFlow;
          if (
            (resolved === null || resolved === 'NONE') &&
            r.section === 'EXPENSE_FINANCIAL'
          ) {
            resolved = interestPaid;
          }
          if (
            (resolved === null || resolved === 'NONE') &&
            r.section === 'INCOME_FINANCIAL'
          ) {
            resolved = interestReceived;
          }
          if (
            resolved === 'NON_CASH_ADJUSTMENT' ||
            resolved === 'INVESTING' ||
            resolved === 'FINANCING'
          ) {
            nonCash = nonCash.plus(movement);
          }
          continue;
        }
        if (movement.isZero()) {
          continue;
        }
        if (r.cashFlow === 'OPERATING') {
          workingCapital = workingCapital.minus(movement);
        } else if (r.cashFlow === null || r.cashFlow === 'NONE') {
          unclassifiedBalance.push({ code: r.code, name: r.name });
        }
      }

      const result = computeCashFlow({
        entryLines,
        interestPaid,
        interestReceived,
        openingCash,
        closingCashLedger,
        netIncome: new D(income.ledgerResult),
        nonCashAdjustments: nonCash,
        workingCapitalChange: workingCapital,
        unclassifiedBalanceAccounts: unclassifiedBalance,
        nonCashOperations,
      });
      return {
        meta: await this.meta(tx),
        from: query.from,
        to: query.to,
        result,
      };
    });
  }

  // ------------------------------------------------------------------
  // Exportaciones Excel (mismo cálculo que la vista)
  // ------------------------------------------------------------------
  async exportBalanceSheetXlsx(
    query: { asOf: string; compareAsOf?: string },
    role: RoleName,
  ): Promise<Buffer> {
    const data = await this.balanceSheet(query, role);
    const rows: SheetRow[] = [];
    for (const section of data.current.sections) {
      rows.push({
        kind: 'SECCION',
        code: '',
        name: section.section,
        amount: section.total,
      });
      for (const line of section.lines) {
        rows.push({
          kind: 'CUENTA',
          code: line.code,
          name: line.name,
          amount: line.amount,
        });
      }
    }
    rows.push({
      kind: 'RESULTADO',
      code: '',
      name: 'Resultado del ejercicio',
      amount: data.current.currentYearResult,
    });
    rows.push({
      kind: 'RESULTADO',
      code: '',
      name: 'Resultados de ejercicios anteriores no cerrados',
      amount: data.current.priorYearsUnclosedResult,
    });
    rows.push({
      kind: 'TOTAL',
      code: '',
      name: 'Total activo',
      amount: data.current.totals.assets,
    });
    rows.push({
      kind: 'TOTAL',
      code: '',
      name: 'Total pasivo',
      amount: data.current.totals.liabilities,
    });
    rows.push({
      kind: 'TOTAL',
      code: '',
      name: 'Total patrimonio',
      amount: data.current.totals.equity,
    });
    rows.push({
      kind: 'TOTAL',
      code: '',
      name: 'Diferencia (Activo - Pasivo - Patrimonio)',
      amount: data.current.totals.difference,
    });
    rows.push({
      kind: 'ESTADO',
      code: '',
      name: data.current.status,
      amount: '',
    });
    rows.push({
      kind: 'AVISO',
      code: '',
      name: STATEMENT_DISCLAIMER,
      amount: '',
    });
    return this.sheet('Situación financiera', rows);
  }

  async exportIncomeStatementXlsx(
    query: {
      from: string;
      to: string;
      compareFrom?: string;
      compareTo?: string;
    },
    role: RoleName,
  ): Promise<Buffer> {
    const data = await this.incomeStatement(query, role);
    const rows: SheetRow[] = [];
    for (const section of data.current.sections) {
      rows.push({
        kind: 'SECCION',
        code: '',
        name: section.section,
        amount: section.total,
      });
      for (const line of section.lines) {
        rows.push({
          kind: 'CUENTA',
          code: line.code,
          name: line.name,
          amount: line.amount,
        });
      }
    }
    const s = data.current.subtotals;
    rows.push({
      kind: 'TOTAL',
      code: '',
      name: 'Utilidad bruta',
      amount: s.grossProfit,
    });
    rows.push({
      kind: 'TOTAL',
      code: '',
      name: 'Utilidad operativa',
      amount: s.operatingIncome,
    });
    rows.push({
      kind: 'TOTAL',
      code: '',
      name: 'Resultado antes de impuestos',
      amount: s.incomeBeforeTax,
    });
    rows.push({
      kind: 'TOTAL',
      code: '',
      name: 'Resultado neto',
      amount: s.netIncome,
    });
    if (data.comparative !== null) {
      rows.push({
        kind: 'COMPARATIVO',
        code: '',
        name: 'Resultado neto (comparativo)',
        amount: data.comparative.subtotals.netIncome,
      });
    }
    rows.push({
      kind: 'ESTADO',
      code: '',
      name: data.current.status,
      amount: '',
    });
    rows.push({
      kind: 'AVISO',
      code: '',
      name: STATEMENT_DISCLAIMER,
      amount: '',
    });
    return this.sheet('Estado de resultados', rows);
  }

  async exportEquityChangesXlsx(
    query: { from: string; to: string },
    role: RoleName,
  ): Promise<Buffer> {
    const data = await this.equityChanges(query, role);
    const rows: SheetRow[] = [];
    for (const r of data.result.rows) {
      for (const c of data.result.columns) {
        rows.push({ kind: r.label, code: c, name: c, amount: r.values[c] });
      }
      rows.push({
        kind: r.label,
        code: 'TOTAL',
        name: 'Total',
        amount: r.total,
      });
    }
    rows.push({
      kind: 'ESTADO',
      code: '',
      name: data.result.status,
      amount: '',
    });
    rows.push({
      kind: 'AVISO',
      code: '',
      name: STATEMENT_DISCLAIMER,
      amount: '',
    });
    return this.sheet('Cambios en el patrimonio', rows);
  }

  async exportCashFlowXlsx(
    query: { from: string; to: string },
    role: RoleName,
  ): Promise<Buffer> {
    const data = await this.cashFlow(query, role);
    const rows: SheetRow[] = [];
    rows.push({
      kind: 'SALDO',
      code: '',
      name: 'Efectivo inicial',
      amount: data.result.openingCash,
    });
    for (const c of data.result.categories) {
      rows.push({
        kind: 'SECCION',
        code: '',
        name: c.category,
        amount: c.total,
      });
      for (const l of c.lines) {
        rows.push({
          kind: 'CUENTA',
          code: l.code,
          name: l.name,
          amount: l.amount,
        });
      }
    }
    for (const l of data.result.unclassified) {
      rows.push({
        kind: 'SIN CLASIFICAR',
        code: l.code,
        name: l.name,
        amount: l.amount,
      });
    }
    rows.push({
      kind: 'TOTAL',
      code: '',
      name: 'Variación neta de efectivo',
      amount: data.result.netChangeInCash,
    });
    rows.push({
      kind: 'SALDO',
      code: '',
      name: 'Efectivo final',
      amount: data.result.closingCash,
    });
    rows.push({
      kind: 'ESTADO',
      code: '',
      name: data.result.status,
      amount: '',
    });
    rows.push({
      kind: 'AVISO',
      code: '',
      name: STATEMENT_DISCLAIMER,
      amount: '',
    });
    return this.sheet('Flujo de efectivo', rows);
  }

  // ------------------------------------------------------------------
  // Internos
  // ------------------------------------------------------------------
  private snapshot<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
  }

  private async sheet(name: string, rows: SheetRow[]): Promise<Buffer> {
    this.excel.assertWithinExportLimit(rows.length, name);
    const columns: ExcelColumn<SheetRow>[] = [
      { key: 'kind', header: 'Tipo', type: 'string', value: (r) => r.kind },
      {
        key: 'code',
        header: 'Código',
        type: 'identifier',
        value: (r) => r.code,
      },
      {
        key: 'name',
        header: 'Descripción',
        type: 'string',
        width: 60,
        value: (r) => r.name,
      },
      {
        key: 'amount',
        header: 'Importe',
        type: 'string',
        value: (r) => r.amount,
      },
    ];
    return this.excel.buildWorkbook(name, columns, rows);
  }

  private async meta(tx: Tx): Promise<StatementMeta> {
    const opening = await tx.accountingEntry.findFirst({
      where: {
        entryKind: 'OPENING',
        eventType: 'ORIGINAL',
        reversedByEntry: null,
      },
      select: { id: true },
    });
    const fy = await tx.fiscalYear.findFirst({
      where: { ledgerStartDate: { not: null } },
      orderBy: { year: 'asc' },
      select: { ledgerStartDate: true },
    });
    return {
      generatedAt: new Date().toISOString(),
      disclaimer: STATEMENT_DISCLAIMER,
      hasOpeningBalances: opening !== null,
      partialLedger: opening === null,
      ledgerStartDate: fy?.ledgerStartDate?.toISOString().slice(0, 10) ?? null,
    };
  }

  /** Agregación única por cuenta; ver comentarios del calculador para el significado de cada columna. */
  private async loadBalances(
    tx: Tx,
    from: string,
    to: string,
  ): Promise<AccountBalanceRow[]> {
    const yearStart = `${to.slice(0, 4)}-01-01`;
    const rows = await tx.$queryRaw<RawBalance[]>(Prisma.sql`
      SELECT a.id, a.code, a.name, a.type::text AS type, a.level,
             a.normal_balance::text AS normal_balance,
             a.statement_section::text AS statement_section,
             a.cash_flow_category::text AS cash_flow_category,
        COALESCE(SUM(CASE WHEN e.accounting_date < ${from}::date
                            OR (e.entry_kind = 'OPENING' AND e.accounting_date <= ${to}::date)
                          THEN l.debit_amount - l.credit_amount END), 0)::text AS opening,
        COALESCE(SUM(CASE WHEN e.accounting_date BETWEEN ${from}::date AND ${to}::date
                           AND e.entry_kind NOT IN ('OPENING', 'CLOSING_RESULT', 'CLOSING_TRANSFER')
                          THEN l.debit_amount END), 0)::text AS mov_debit,
        COALESCE(SUM(CASE WHEN e.accounting_date BETWEEN ${from}::date AND ${to}::date
                           AND e.entry_kind NOT IN ('OPENING', 'CLOSING_RESULT', 'CLOSING_TRANSFER')
                          THEN l.credit_amount END), 0)::text AS mov_credit,
        COALESCE(SUM(CASE WHEN e.accounting_date BETWEEN ${from}::date AND ${to}::date
                           AND e.entry_kind IN ('CLOSING_RESULT', 'CLOSING_TRANSFER')
                          THEN l.debit_amount END), 0)::text AS close_debit,
        COALESCE(SUM(CASE WHEN e.accounting_date BETWEEN ${from}::date AND ${to}::date
                           AND e.entry_kind IN ('CLOSING_RESULT', 'CLOSING_TRANSFER')
                          THEN l.credit_amount END), 0)::text AS close_credit,
        COALESCE(SUM(CASE WHEN e.accounting_date <= ${to}::date
                          THEN l.debit_amount - l.credit_amount END), 0)::text AS cum_to,
        COALESCE(SUM(CASE WHEN e.accounting_date < ${yearStart}::date
                          THEN l.debit_amount - l.credit_amount END), 0)::text AS cum_before_year,
        COALESCE(SUM(CASE WHEN e.entry_kind = 'OPENING' AND e.accounting_date <= ${to}::date
                          THEN l.debit_amount - l.credit_amount END), 0)::text AS opening_kind_net
      FROM chart_of_accounts a
      LEFT JOIN accounting_entry_lines l ON l.account_id = a.id
      LEFT JOIN accounting_entries e ON e.id = l.entry_id
      GROUP BY a.id
      ORDER BY a.code`);
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      type: r.type,
      level: r.level,
      normalBalance: r.normal_balance === 'CREDIT' ? 'CREDIT' : 'DEBIT',
      section: r.statement_section,
      cashFlow: r.cash_flow_category,
      opening: new D(r.opening),
      movDebit: new D(r.mov_debit),
      movCredit: new D(r.mov_credit),
      closeDebit: new D(r.close_debit),
      closeCredit: new D(r.close_credit),
      cumTo: new D(r.cum_to),
      cumBeforeYear: new D(r.cum_before_year),
      openingKindNet: new D(r.opening_kind_net),
    }));
  }

  /** Líneas de los asientos del rango que tocan efectivo (con override por asiento). */
  private async loadCashFlowLines(
    tx: Tx,
    from: string,
    to: string,
  ): Promise<CashFlowEntryLine[]> {
    const rows = await tx.$queryRaw<
      {
        entry_id: string;
        description: string;
        account_id: string;
        code: string;
        name: string;
        section: string | null;
        cash_flow: string | null;
        net: string;
        override: string | null;
      }[]
    >(Prisma.sql`
      SELECT e.id AS entry_id, e.description, a.id AS account_id, a.code, a.name,
             a.statement_section::text AS section, a.cash_flow_category::text AS cash_flow,
             (l.debit_amount - l.credit_amount)::text AS net,
             cfc.category::text AS override
      FROM accounting_entries e
      JOIN accounting_entry_lines l ON l.entry_id = e.id
      JOIN chart_of_accounts a ON a.id = l.account_id
      LEFT JOIN cash_flow_classifications cfc ON cfc.entry_id = e.id
      WHERE e.accounting_date BETWEEN ${from}::date AND ${to}::date
        AND e.entry_kind NOT IN ('OPENING', 'CLOSING_RESULT', 'CLOSING_TRANSFER')
        AND EXISTS (
          SELECT 1 FROM accounting_entry_lines l2
          JOIN chart_of_accounts a2 ON a2.id = l2.account_id
          WHERE l2.entry_id = e.id AND a2.cash_flow_category = 'CASH_EQUIVALENT')`);
    return rows.map((r) => ({
      entryId: r.entry_id,
      description: r.description,
      accountId: r.account_id,
      code: r.code,
      name: r.name,
      section: r.section,
      cashFlow: r.cash_flow,
      net: new D(r.net),
      override: r.override,
    }));
  }

  /** Asientos sin efectivo que mueven cuentas no corrientes / de inversión / financiación (para revisión). */
  private async loadNonCashOperations(
    tx: Tx,
    from: string,
    to: string,
  ): Promise<{ entryId: string; description: string; amount: string }[]> {
    const rows = await tx.$queryRaw<
      { id: string; description: string; amount: string }[]
    >(Prisma.sql`
      SELECT e.id, e.description, SUM(l.debit_amount)::text AS amount
      FROM accounting_entries e
      JOIN accounting_entry_lines l ON l.entry_id = e.id
      WHERE e.accounting_date BETWEEN ${from}::date AND ${to}::date
        AND e.entry_kind NOT IN ('OPENING', 'CLOSING_RESULT', 'CLOSING_TRANSFER')
        AND NOT EXISTS (
          SELECT 1 FROM accounting_entry_lines l2
          JOIN chart_of_accounts a2 ON a2.id = l2.account_id
          WHERE l2.entry_id = e.id AND a2.cash_flow_category = 'CASH_EQUIVALENT')
        AND EXISTS (
          SELECT 1 FROM accounting_entry_lines l3
          JOIN chart_of_accounts a3 ON a3.id = l3.account_id
          WHERE l3.entry_id = e.id
            AND (a3.statement_section IN ('NON_CURRENT_ASSET', 'NON_CURRENT_LIABILITY')
                 OR a3.cash_flow_category IN ('INVESTING', 'FINANCING')))
      GROUP BY e.id, e.description
      ORDER BY e.accounting_date DESC LIMIT 50`);
    return rows.map((r) => ({
      entryId: r.id,
      description: r.description,
      amount: new D(r.amount).toFixed(2),
    }));
  }
}

interface SheetRow {
  kind: string;
  code: string;
  name: string;
  amount: string;
}
