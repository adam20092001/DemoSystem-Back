import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, RoleName } from '@prisma/client';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../database/prisma.service';
import { AccountingEngine } from './accounting.engine';
import {
  AccountingCloseChecklistService,
  CloseChecklist,
} from './accounting-close-checklist.service';
import { AccountingBusinessConflictException } from './accounting-errors';
import {
  assertCanManageAccounting,
  assertCanReadAccounting,
  assertIsAdmin,
} from './accounting-roles';
import { FieldBadRequestException } from '../common/errors/error-contract';

const AUDIT_MODULE = 'ACCOUNTING';
const AUDIT_ENTITY = 'FiscalYear';
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const ZERO = new Prisma.Decimal(0);

export interface FiscalYearView {
  id: string;
  year: number;
  status: 'OPEN' | 'CLOSED';
  origin: 'NORMAL' | 'ONBOARDING';
  ledgerStartDate: string | null;
  openingEntryId: string | null;
  closedAt: Date | null;
  reopenedAt: Date | null;
  periods: { id: string; month: number; status: 'OPEN' | 'CLOSED' }[];
  cycles: {
    id: string;
    cycleNumber: number;
    status: 'CLOSED' | 'REVERSED';
    closedAt: Date;
    revertedAt: Date | null;
    reopenReason: string | null;
  }[];
}

export interface ResultPreviewLine {
  accountId: string;
  code: string;
  name: string;
  /** Débito − crédito acumulado a la fecha de cierre (string decimal). */
  balance: string;
}

export interface ResultPreview {
  fiscalYearId: string;
  year: number;
  lines: ResultPreviewLine[];
  /** Resultado = Σ(crédito − débito) de cuentas de resultado: utilidad > 0. */
  netResult: string;
  incomeTotal: string;
  expenseTotal: string;
}

interface BalanceRow {
  id: string;
  code: string;
  name: string;
  balance: string;
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * R6: ejercicios contables (año calendario, D10): consulta, apertura del
 * siguiente, vista previa del resultado, lista de verificación y cierre /
 * reapertura anual. El cierre anual y su reversión son SIEMPRE atómicos:
 * asientos de cierre (vía AccountingEngine), periodos, ejercicio y ciclo
 * se confirman o se revierten juntos.
 *
 * Orden de locks: ejercicio (FOR UPDATE) -> periodos -> numeración.
 */
@Injectable()
export class FiscalYearsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly engine: AccountingEngine,
    private readonly checklist: AccountingCloseChecklistService,
  ) {}

  async list(requesterRole: RoleName): Promise<FiscalYearView[]> {
    assertCanReadAccounting(requesterRole);
    const rows = await this.prisma.fiscalYear.findMany({
      orderBy: { year: 'desc' },
      select: this.viewSelect(),
    });
    return rows.map((r) => this.toView(r));
  }

  async findById(id: string, requesterRole: RoleName): Promise<FiscalYearView> {
    assertCanReadAccounting(requesterRole);
    const row = await this.prisma.fiscalYear.findUnique({
      where: { id },
      select: this.viewSelect(),
    });
    if (row === null) {
      throw new NotFoundException('Ejercicio contable no encontrado');
    }
    return this.toView(row);
  }

  /**
   * Abre el ejercicio de `year` con sus 12 periodos (apertura del ejercicio
   * siguiente). Libro continuo (D2): no genera asientos de arrastre; verifica
   * que el saldo inicial calculado cuadre con el cierre del ejercicio previo.
   */
  async create(input: {
    year: number;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<FiscalYearView & { openingCheck: Record<string, unknown> }> {
    assertCanManageAccounting(input.requesterRole);
    if (
      !Number.isInteger(input.year) ||
      input.year < MIN_YEAR ||
      input.year > MAX_YEAR
    ) {
      throw new FieldBadRequestException({
        message: `year debe ser un entero entre ${MIN_YEAR} y ${MAX_YEAR}`,
        code: 'INVALID_YEAR',
        field: 'year',
        type: 'FORMAT',
      });
    }

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.fiscalYear.findUnique({
        where: { year: input.year },
        select: { id: true },
      });
      if (existing !== null) {
        throw new ConflictException(
          `Ya existe el ejercicio contable ${input.year}`,
        );
      }
      const lastClosed = await tx.fiscalYear.findFirst({
        where: { status: 'CLOSED' },
        orderBy: { year: 'desc' },
        select: { year: true },
      });
      if (lastClosed !== null && input.year < lastClosed.year) {
        throw new AccountingBusinessConflictException(
          'No se puede abrir un ejercicio anterior al último ejercicio cerrado.',
          'PERIOD_ORDER_VIOLATION',
        );
      }

      const created = await tx.fiscalYear.create({
        data: { year: input.year },
        select: { id: true },
      });
      for (let month = 1; month <= 12; month += 1) {
        await tx.accountingPeriod.create({
          data: { year: input.year, month, fiscalYearId: created.id },
        });
      }

      const openingCheck = await this.computeOpeningCheck(tx, input.year);
      await this.auditService.record({
        userId: input.actorUserId,
        module: AUDIT_MODULE,
        action: AuditAction.FISCAL_YEAR_OPENED,
        entityType: AUDIT_ENTITY,
        entityId: created.id,
        description: `Ejercicio contable ${input.year} abierto`,
        metadata: { year: input.year },
        ipAddress: input.ipAddress,
        client: tx,
      });
      const row = await tx.fiscalYear.findUniqueOrThrow({
        where: { id: created.id },
        select: this.viewSelect(),
      });
      return { ...this.toView(row), openingCheck };
    });
  }

  async getCloseChecklist(
    id: string,
    requesterRole: RoleName,
  ): Promise<CloseChecklist & { fiscalYearId: string; year: number }> {
    assertCanReadAccounting(requesterRole);
    const fy = await this.prisma.fiscalYear.findUnique({
      where: { id },
      select: { id: true },
    });
    if (fy === null) {
      throw new NotFoundException('Ejercicio contable no encontrado');
    }
    return this.prisma.$transaction(
      async (tx) => {
        const checklist = await this.fullChecklist(tx, id);
        return { fiscalYearId: id, ...checklist };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async previewResult(
    id: string,
    requesterRole: RoleName,
  ): Promise<ResultPreview> {
    assertCanReadAccounting(requesterRole);
    return this.prisma.$transaction(
      async (tx) => {
        const fy = await tx.fiscalYear.findUnique({
          where: { id },
          select: { year: true },
        });
        if (fy === null) {
          throw new NotFoundException('Ejercicio contable no encontrado');
        }
        return this.buildResultPreview(tx, id, fy.year);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * Cierre anual atómico. Genera CLOSING_RESULT (salda cuentas de resultado
   * contra INCOME_SUMMARY) y CLOSING_TRANSFER (INCOME_SUMMARY ->
   * RETAINED_EARNINGS) fechados 31/12, cierra diciembre y el ejercicio.
   */
  async close(input: {
    fiscalYearId: string;
    acknowledgeWarnings?: boolean;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<FiscalYearView> {
    assertCanManageAccounting(input.requesterRole);

    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        { id: string; year: number; status: string }[]
      >(Prisma.sql`
        SELECT id, year, status::text AS status FROM fiscal_years
        WHERE id = ${input.fiscalYearId}::uuid FOR UPDATE`);
      const fy = locked[0];
      if (fy === undefined) {
        throw new NotFoundException('Ejercicio contable no encontrado');
      }
      if (fy.status === 'CLOSED') {
        throw new AccountingBusinessConflictException(
          'El ejercicio contable ya está cerrado.',
          'FISCAL_YEAR_CLOSED',
        );
      }

      const checklist = await this.fullChecklist(tx, fy.id);
      if (!checklist.canClose) {
        throw new AccountingBusinessConflictException(
          'El ejercicio no puede cerrarse: hay bloqueantes pendientes.',
          'CLOSE_CHECKLIST_BLOCKED',
          { blockers: checklist.blockers, warnings: checklist.warnings },
        );
      }
      if (checklist.warnings.length > 0 && input.acknowledgeWarnings !== true) {
        throw new AccountingBusinessConflictException(
          'El ejercicio tiene advertencias que deben confirmarse (acknowledgeWarnings=true).',
          'CLOSE_CHECKLIST_WARNINGS_UNACKNOWLEDGED',
          { blockers: [], warnings: checklist.warnings },
        );
      }

      const now = new Date();
      await this.ensurePeriodsAndCloseUntilNovember(tx, fy, input.actorUserId);

      const lastCycle = await tx.fiscalYearCloseCycle.findFirst({
        where: { fiscalYearId: fy.id },
        orderBy: { cycleNumber: 'desc' },
        select: { cycleNumber: true },
      });
      const cycle = await tx.fiscalYearCloseCycle.create({
        data: {
          fiscalYearId: fy.id,
          cycleNumber: (lastCycle?.cycleNumber ?? 0) + 1,
          status: 'CLOSED',
          closedAt: now,
          closedByUserId: input.actorUserId,
        },
        select: { id: true, cycleNumber: true },
      });

      const preview = await this.buildResultPreview(tx, fy.id, fy.year);
      const accounts = await this.engine.resolveClosingAccounts(tx);
      const closingDate = isoDate(fy.year, 12, 31);

      let resultLines = preview.lines
        .map((l) => ({ ...l, dec: new Prisma.Decimal(l.balance) }))
        .filter((l) => !l.dec.isZero());
      if (resultLines.length > 0) {
        const lines = resultLines.map((l) => ({
          accountId: l.accountId,
          debitAmount: l.dec.isNegative() ? l.dec.abs() : ZERO,
          creditAmount: l.dec.isPositive() ? l.dec : ZERO,
        }));
        const debits = lines.reduce((a, l) => a.plus(l.debitAmount), ZERO);
        const credits = lines.reduce((a, l) => a.plus(l.creditAmount), ZERO);
        const diff = debits.minus(credits);
        if (!diff.isZero()) {
          lines.push({
            accountId: accounts.incomeSummary.id,
            debitAmount: diff.isNegative() ? diff.abs() : ZERO,
            creditAmount: diff.isPositive() ? diff : ZERO,
          });
        }
        await this.engine.postClosingEntry(tx, {
          kind: 'CLOSING_RESULT',
          cycleId: cycle.id,
          description: `Cierre del ejercicio ${fy.year} - determinación del resultado`,
          accountingDateOnly: closingDate,
          lines,
          actorUserId: input.actorUserId,
          ipAddress: input.ipAddress,
        });
      }
      resultLines = [];

      const net = new Prisma.Decimal(preview.netResult);
      if (!net.isZero()) {
        await this.engine.postClosingEntry(tx, {
          kind: 'CLOSING_TRANSFER',
          cycleId: cycle.id,
          description: `Cierre del ejercicio ${fy.year} - traslado del resultado a resultados acumulados`,
          accountingDateOnly: closingDate,
          lines: [
            {
              accountId: accounts.incomeSummary.id,
              debitAmount: net.isPositive() ? net : ZERO,
              creditAmount: net.isNegative() ? net.abs() : ZERO,
            },
            {
              accountId: accounts.retainedEarnings.id,
              debitAmount: net.isNegative() ? net.abs() : ZERO,
              creditAmount: net.isPositive() ? net : ZERO,
            },
          ],
          actorUserId: input.actorUserId,
          ipAddress: input.ipAddress,
        });
      }

      // Cierra diciembre y el ejercicio (después de postear los asientos).
      const december = await tx.accountingPeriod.findUnique({
        where: { year_month: { year: fy.year, month: 12 } },
        select: { id: true },
      });
      if (december !== null) {
        await tx.accountingPeriod.update({
          where: { id: december.id },
          data: {
            status: 'CLOSED',
            closedAt: now,
            closedByUserId: input.actorUserId,
          },
        });
        await tx.accountingPeriodEvent.create({
          data: {
            periodId: december.id,
            type: 'CLOSED',
            reason: `Cierre anual del ejercicio ${fy.year}`,
            userId: input.actorUserId,
          },
        });
      }
      await tx.fiscalYear.update({
        where: { id: fy.id },
        data: {
          status: 'CLOSED',
          closedAt: now,
          closedByUserId: input.actorUserId,
        },
      });

      await this.auditService.record({
        userId: input.actorUserId,
        module: AUDIT_MODULE,
        action: AuditAction.FISCAL_YEAR_CLOSED,
        entityType: AUDIT_ENTITY,
        entityId: fy.id,
        description: `Ejercicio contable ${fy.year} cerrado (ciclo ${cycle.cycleNumber})`,
        metadata: { year: fy.year, cycleNumber: cycle.cycleNumber },
        ipAddress: input.ipAddress,
        client: tx,
      });

      const row = await tx.fiscalYear.findUniqueOrThrow({
        where: { id: fy.id },
        select: this.viewSelect(),
      });
      return this.toView(row);
    });
  }

  /**
   * Reapertura anual (solo ADMIN, con motivo): reabre ejercicio y diciembre
   * y revierte los asientos de cierre en la fecha contable del original; el
   * instante real (postedAt) queda en el registro. Todo en una transacción.
   */
  async reopen(input: {
    fiscalYearId: string;
    reason: string;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<FiscalYearView> {
    assertIsAdmin(input.requesterRole, 'reabrir un ejercicio contable');
    const reason = input.reason.trim();
    if (reason.length === 0) {
      throw new FieldBadRequestException({
        message: 'El motivo de la reapertura es obligatorio',
        code: 'REASON_REQUIRED',
        field: 'reason',
        type: 'REQUIRED',
      });
    }

    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        { id: string; year: number; status: string }[]
      >(Prisma.sql`
        SELECT id, year, status::text AS status FROM fiscal_years
        WHERE id = ${input.fiscalYearId}::uuid FOR UPDATE`);
      const fy = locked[0];
      if (fy === undefined) {
        throw new NotFoundException('Ejercicio contable no encontrado');
      }
      if (fy.status !== 'CLOSED') {
        throw new ConflictException('El ejercicio contable no está cerrado');
      }
      const later = await tx.fiscalYear.count({
        where: { year: { gt: fy.year }, status: 'CLOSED' },
      });
      if (later > 0) {
        throw new AccountingBusinessConflictException(
          'Los ejercicios se reabren en orden cronológico inverso: existen ejercicios posteriores cerrados.',
          'FISCAL_YEAR_ORDER_VIOLATION',
        );
      }

      const cycle = await tx.fiscalYearCloseCycle.findFirst({
        where: { fiscalYearId: fy.id, status: 'CLOSED' },
        select: { id: true, cycleNumber: true },
      });
      const now = new Date();

      // 1) Reabre ejercicio y diciembre ANTES de revertir (el trigger lo exige).
      await tx.fiscalYear.update({
        where: { id: fy.id },
        data: {
          status: 'OPEN',
          reopenedAt: now,
          reopenedByUserId: input.actorUserId,
        },
      });
      const december = await tx.accountingPeriod.findUnique({
        where: { year_month: { year: fy.year, month: 12 } },
        select: { id: true, status: true },
      });
      if (december !== null && december.status === 'CLOSED') {
        await tx.accountingPeriod.update({
          where: { id: december.id },
          data: {
            status: 'OPEN',
            reopenedAt: now,
            reopenedByUserId: input.actorUserId,
          },
        });
        await tx.accountingPeriodEvent.create({
          data: {
            periodId: december.id,
            type: 'REOPENED',
            reason: `Reapertura anual: ${reason}`,
            userId: input.actorUserId,
          },
        });
      }

      // 2) Revierte primero el traslado y luego el resultado.
      if (cycle !== null) {
        for (const sourceType of [
          'CLOSING_TRANSFER',
          'CLOSING_RESULT',
        ] as const) {
          const original = await tx.accountingEntry.findFirst({
            where: {
              sourceType,
              sourceId: cycle.id,
              eventType: 'ORIGINAL',
            },
            select: { accountingDate: true },
          });
          if (original === null) {
            continue; // resultado cero: no hubo asiento de ese tipo
          }
          await this.engine.reverseOriginalForSource(tx, {
            sourceType,
            sourceId: cycle.id,
            sourceNumber: String(cycle.cycleNumber),
            postedAt: now,
            actorUserId: input.actorUserId,
            ipAddress: input.ipAddress,
            accountingDateOnly: original.accountingDate
              .toISOString()
              .slice(0, 10),
          });
        }
        await tx.fiscalYearCloseCycle.update({
          where: { id: cycle.id },
          data: {
            status: 'REVERSED',
            revertedAt: now,
            revertedByUserId: input.actorUserId,
            reopenReason: reason,
          },
        });
      }

      await this.auditService.record({
        userId: input.actorUserId,
        module: AUDIT_MODULE,
        action: AuditAction.FISCAL_YEAR_REOPENED,
        entityType: AUDIT_ENTITY,
        entityId: fy.id,
        description: `Ejercicio contable ${fy.year} reabierto`,
        metadata: { year: fy.year, reason },
        ipAddress: input.ipAddress,
        client: tx,
      });

      const row = await tx.fiscalYear.findUniqueOrThrow({
        where: { id: fy.id },
        select: this.viewSelect(),
      });
      return this.toView(row);
    });
  }

  // ------------------------------------------------------------------
  // Internos
  // ------------------------------------------------------------------

  /** Checklist del ejercicio + regla de ejercicios previos abiertos. */
  private async fullChecklist(
    tx: Prisma.TransactionClient,
    fiscalYearId: string,
  ): Promise<CloseChecklist & { year: number }> {
    const result = await this.checklist.forFiscalYear(tx, fiscalYearId);
    const previous = await tx.$queryRaw<{ year: number }[]>(Prisma.sql`
      SELECT fy.year FROM fiscal_years fy
      WHERE fy.status = 'OPEN' AND fy.year < ${result.year}
        AND EXISTS (
          SELECT 1 FROM accounting_entries e
          JOIN accounting_periods p ON p.id = e.period_id
          WHERE p.fiscal_year_id = fy.id AND e.entry_kind NOT IN ('OPENING')
        )
      ORDER BY fy.year`);
    if (previous.length > 0) {
      result.blockers.push({
        code: 'PREVIOUS_FISCAL_YEAR_OPEN',
        message:
          'Hay ejercicios anteriores con movimientos todavía abiertos; ciérrelos en orden cronológico.',
        details: { years: previous.map((p) => p.year) },
      });
      result.canClose = false;
    }
    return result;
  }

  /**
   * Garantiza los periodos del ejercicio: crea los que falten (sin actividad)
   * y deja cerrados enero a noviembre; diciembre queda OPEN para recibir los
   * asientos de cierre. Los meses anteriores al inicio del libro se omiten.
   */
  private async ensurePeriodsAndCloseUntilNovember(
    tx: Prisma.TransactionClient,
    fy: { id: string; year: number },
    actorUserId: string,
  ): Promise<void> {
    const startKey = await this.checklist.ledgerStartKey(tx);
    for (let month = 1; month <= 12; month += 1) {
      const key = fy.year * 12 + month;
      if (startKey !== null && key < startKey) {
        continue;
      }
      let period = await tx.accountingPeriod.findUnique({
        where: { year_month: { year: fy.year, month } },
        select: { id: true, status: true },
      });
      if (period === null) {
        period = await tx.accountingPeriod.create({
          data: { year: fy.year, month, fiscalYearId: fy.id },
          select: { id: true, status: true },
        });
      }
      if (month < 12 && period.status === 'OPEN') {
        await tx.accountingPeriod.update({
          where: { id: period.id },
          data: {
            status: 'CLOSED',
            closedAt: new Date(),
            closedByUserId: actorUserId,
          },
        });
        await tx.accountingPeriodEvent.create({
          data: {
            periodId: period.id,
            type: 'CLOSED',
            reason: `Cierre anual del ejercicio ${fy.year} (periodo sin movimientos pendientes)`,
            userId: actorUserId,
          },
        });
      }
    }
  }

  /**
   * Saldo acumulado (débito − crédito) de cada cuenta de resultado hasta el
   * 31/12 del ejercicio, incluyendo todos los asientos salvo los propios de
   * cierre ya revertidos/vigentes (los CLOSING_* netean a cero en conjunto;
   * se excluyen para no depender del ciclo).
   */
  private async buildResultPreview(
    tx: Prisma.TransactionClient,
    fiscalYearId: string,
    year: number,
  ): Promise<ResultPreview> {
    const cutoff = isoDate(year, 12, 31);
    const rows = await tx.$queryRaw<BalanceRow[]>(Prisma.sql`
      SELECT a.id, a.code, a.name, SUM(l.debit_amount - l.credit_amount)::text AS balance
      FROM chart_of_accounts a
      JOIN accounting_entry_lines l ON l.account_id = a.id
      JOIN accounting_entries e ON e.id = l.entry_id
      WHERE a.type::text IN ('REVENUE', 'CONTRA_REVENUE', 'EXPENSE', 'COST')
        AND e.accounting_date <= ${cutoff}::date
        AND e.entry_kind NOT IN ('CLOSING_RESULT', 'CLOSING_TRANSFER')
      GROUP BY a.id, a.code, a.name
      HAVING SUM(l.debit_amount - l.credit_amount) <> 0
      ORDER BY a.code`);
    let net = ZERO; // crédito - débito
    let income = ZERO;
    let expense = ZERO;
    for (const row of rows) {
      const bal = new Prisma.Decimal(row.balance);
      net = net.minus(bal);
      if (bal.isNegative()) {
        income = income.plus(bal.abs());
      } else {
        expense = expense.plus(bal);
      }
    }
    return {
      fiscalYearId,
      year,
      lines: rows.map((r) => ({
        accountId: r.id,
        code: r.code,
        name: r.name,
        balance: new Prisma.Decimal(r.balance).toFixed(2),
      })),
      netResult: net.toFixed(2),
      incomeTotal: income.toFixed(2),
      expenseTotal: expense.toFixed(2),
    };
  }

  private async computeOpeningCheck(
    tx: Prisma.TransactionClient,
    year: number,
  ): Promise<Record<string, unknown>> {
    const cutoff = isoDate(year - 1, 12, 31);
    const rows = await tx.$queryRaw<
      { balance_sheet: string; result_accounts: string }[]
    >(Prisma.sql`
      SELECT
        COALESCE(SUM(CASE WHEN a.type::text IN ('ASSET','LIABILITY','EQUITY')
                          THEN l.debit_amount - l.credit_amount END), 0)::text AS balance_sheet,
        COALESCE(SUM(CASE WHEN a.type::text IN ('REVENUE','CONTRA_REVENUE','EXPENSE','COST')
                          THEN l.debit_amount - l.credit_amount END), 0)::text AS result_accounts
      FROM accounting_entry_lines l
      JOIN accounting_entries e ON e.id = l.entry_id
      JOIN chart_of_accounts a ON a.id = l.account_id
      WHERE e.accounting_date <= ${cutoff}::date`);
    const row = rows[0];
    const bs = new Prisma.Decimal(row?.balance_sheet ?? '0');
    const res = new Prisma.Decimal(row?.result_accounts ?? '0');
    return {
      previousYear: year - 1,
      balanceSheetBalanced: bs.plus(res).isZero(),
      resultAccountsClosed: res.isZero(),
      pendingResultToClose: res.negated().toFixed(2),
    };
  }

  private viewSelect() {
    return {
      id: true,
      year: true,
      status: true,
      origin: true,
      ledgerStartDate: true,
      openingEntryId: true,
      closedAt: true,
      reopenedAt: true,
      periods: {
        select: { id: true, month: true, status: true },
        orderBy: { month: 'asc' },
      },
      cycles: {
        select: {
          id: true,
          cycleNumber: true,
          status: true,
          closedAt: true,
          revertedAt: true,
          reopenReason: true,
        },
        orderBy: { cycleNumber: 'asc' },
      },
    } satisfies Prisma.FiscalYearSelect;
  }

  private toView(
    row: Prisma.FiscalYearGetPayload<{
      select: ReturnType<FiscalYearsService['viewSelect']>;
    }>,
  ): FiscalYearView {
    return {
      id: row.id,
      year: row.year,
      status: row.status,
      origin: row.origin,
      ledgerStartDate:
        row.ledgerStartDate === null
          ? null
          : row.ledgerStartDate.toISOString().slice(0, 10),
      openingEntryId: row.openingEntryId,
      closedAt: row.closedAt,
      reopenedAt: row.reopenedAt,
      periods: row.periods,
      cycles: row.cycles,
    };
  }
}
