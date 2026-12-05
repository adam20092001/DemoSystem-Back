import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AccountingPeriodStatus, Prisma, RoleName } from '@prisma/client';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { PaginatedResult } from '../common/types/paginated-result';
import { PrismaService } from '../database/prisma.service';
import {
  ACCOUNTING_PERIOD_SAFE_SELECT,
  toSafeAccountingPeriod,
} from './mappers/accounting-period.mapper';
import {
  AccountingBusinessConflictException,
  FiscalYearClosedException,
} from './accounting-errors';
import {
  AccountingCloseChecklistService,
  CloseChecklist,
} from './accounting-close-checklist.service';
import { canManageAccounting } from './accounting-roles';
import { FieldBadRequestException } from '../common/errors/error-contract';
import { AccountingPeriodStatusActionInput } from './types/accounting-period-status-action.input';
import { CreateAccountingPeriodInput } from './types/create-accounting-period.input';
import { ListAccountingPeriodsQuery } from './types/list-accounting-periods.query';
import { SafeAccountingPeriod } from './types/safe-accounting-period';

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

const AUDIT_MODULE = 'ACCOUNTING';
const AUDIT_ENTITY_TYPE = 'AccountingPeriod';

/**
 * Mismo alcance de lectura que el resto del dominio contable (A2.1,
 * kickoff aprobado: "MANAGEMENT has read-only access"; SELLER/WAREHOUSE
 * sin ningún acceso, mismo criterio ya cerrado en P6-E4/A1.5).
 */
const READ_ROLES: ReadonlySet<RoleName> = new Set([
  RoleName.ADMIN,
  RoleName.MANAGEMENT,
  RoleName.ACCOUNTANT,
]);

function assertCanReadPeriods(requesterRole: RoleName): void {
  if (!READ_ROLES.has(requesterRole)) {
    throw new ForbiddenException(
      'No tiene permisos para consultar los periodos contables',
    );
  }
}

/** R6 (D8): ADMIN y ACCOUNTANT administran periodos; MANAGEMENT solo lee. */
function assertCanMutatePeriods(requesterRole: RoleName): void {
  if (!canManageAccounting(requesterRole)) {
    throw new ForbiddenException(
      'No tiene permisos para administrar periodos contables',
    );
  }
}

function periodLabel(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`;
}

/**
 * Administración EXPLÍCITA del ciclo de vida de periodos contables
 * (Fase A2.1/A2.6): listar, consultar, abrir/crear por adelantado, cerrar
 * y reabrir. Nunca escribe AccountingEntry ni decide por sí mismo si un
 * posteo puede entrar a un periodo — esa validación (y la auto-creación
 * implícita del periodo en curso) vive exclusivamente en
 * AccountingEngine.resolvePeriodAndAssignNumber(), que nunca pasa por este
 * servicio.
 */
@Injectable()
export class AccountingPeriodsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly checklist: AccountingCloseChecklistService,
  ) {}

  async listPeriods(
    query: ListAccountingPeriodsQuery,
    requesterRole: RoleName,
  ): Promise<PaginatedResult<SafeAccountingPeriod>> {
    assertCanReadPeriods(requesterRole);

    const page =
      query.page !== undefined && query.page > 0
        ? Math.floor(query.page)
        : DEFAULT_PAGE;
    const limit = Math.min(
      query.limit !== undefined && query.limit > 0
        ? Math.floor(query.limit)
        : DEFAULT_LIMIT,
      MAX_LIMIT,
    );
    const skip = (page - 1) * limit;

    const where: Prisma.AccountingPeriodWhereInput = {};
    if (query.year !== undefined) {
      where.year = query.year;
    }
    if (query.status !== undefined) {
      where.status = query.status;
    }

    const [rows, total] = await Promise.all([
      this.prisma.accountingPeriod.findMany({
        where,
        select: ACCOUNTING_PERIOD_SAFE_SELECT,
        orderBy: [{ year: 'desc' }, { month: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.accountingPeriod.count({ where }),
    ]);

    return {
      data: rows.map(toSafeAccountingPeriod),
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    };
  }

  async findPeriodById(
    id: string,
    requesterRole: RoleName,
  ): Promise<SafeAccountingPeriod> {
    assertCanReadPeriods(requesterRole);

    const row = await this.prisma.accountingPeriod.findUnique({
      where: { id },
      select: ACCOUNTING_PERIOD_SAFE_SELECT,
    });
    if (row === null) {
      throw new NotFoundException('Periodo contable no encontrado');
    }
    return toSafeAccountingPeriod(row);
  }

  /**
   * Apertura MANUAL explícita (A2.6), distinta de la auto-creación
   * implícita de AccountingEngine: nunca necesaria para la operación
   * comercial normal (ver A2.4), pero permite a ADMIN inicializar por
   * adelantado un periodo futuro con su propia auditoría.
   */
  async createPeriod(
    input: CreateAccountingPeriodInput,
  ): Promise<SafeAccountingPeriod> {
    assertCanMutatePeriods(input.requesterRole);
    this.assertValidYearMonth(input.year, input.month);

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.accountingPeriod.findUnique({
        where: { year_month: { year: input.year, month: input.month } },
        select: { id: true },
      });
      if (existing !== null) {
        throw new ConflictException(
          `Ya existe el periodo contable ${periodLabel(input.year, input.month)}`,
        );
      }

      const fiscal = await tx.fiscalYear.findUnique({
        where: { year: input.year },
        select: { status: true, origin: true },
      });
      if (fiscal?.status === 'CLOSED') {
        throw new FiscalYearClosedException(input.year);
      }
      const lastClosed = await tx.accountingPeriod.findFirst({
        where: { status: AccountingPeriodStatus.CLOSED },
        orderBy: [{ year: 'desc' }, { month: 'desc' }],
        select: { year: true, month: true },
      });
      if (
        fiscal?.origin !== 'ONBOARDING' &&
        lastClosed !== null &&
        input.year * 12 + input.month < lastClosed.year * 12 + lastClosed.month
      ) {
        throw new AccountingBusinessConflictException(
          'No se puede abrir un periodo anterior al último periodo cerrado.',
          'PERIOD_ORDER_VIOLATION',
        );
      }

      const created = await tx.accountingPeriod.create({
        data: { year: input.year, month: input.month },
        select: ACCOUNTING_PERIOD_SAFE_SELECT,
      });

      await this.auditService.record({
        userId: input.actorUserId,
        module: AUDIT_MODULE,
        action: AuditAction.ACCOUNTING_PERIOD_OPENED,
        entityType: AUDIT_ENTITY_TYPE,
        entityId: created.id,
        description: `Periodo contable ${periodLabel(input.year, input.month)} abierto`,
        metadata: { year: input.year, month: input.month },
        ipAddress: input.ipAddress ?? null,
        client: tx,
      });

      await tx.accountingPeriodEvent.create({
        data: {
          periodId: created.id,
          type: 'OPENED',
          userId: input.actorUserId,
        },
      });

      return toSafeAccountingPeriod(created);
    });
  }

  /**
   * Checklist de cierre mensual (informativo): bloqueantes y advertencias.
   * Se vuelve a evaluar, bajo lock, al cerrar.
   */
  async getCloseChecklist(
    periodId: string,
    requesterRole: RoleName,
  ): Promise<CloseChecklist & { periodId: string }> {
    assertCanReadPeriods(requesterRole);
    const period = await this.prisma.accountingPeriod.findUnique({
      where: { id: periodId },
      select: { id: true },
    });
    if (period === null) {
      throw new NotFoundException('Periodo contable no encontrado');
    }
    const checklist = await this.prisma.$transaction(
      (tx) => this.checklist.forPeriod(tx, periodId),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return { periodId, ...checklist };
  }

  /**
   * Cierra un periodo OPEN (A2.1/A2.6). R6: cronológico (D5), con checklist
   * evaluado bajo lock y confirmación explícita de advertencias; diciembre
   * se cierra únicamente con el cierre anual (X1). Orden de locks global:
   * ejercicio (FOR SHARE) -> periodo.
   */
  async closePeriod(
    input: AccountingPeriodStatusActionInput,
  ): Promise<SafeAccountingPeriod> {
    assertCanMutatePeriods(input.requesterRole);

    return this.prisma.$transaction(async (tx) => {
      const period = await this.lockPeriod(tx, input.periodId);
      if (period.status === AccountingPeriodStatus.CLOSED) {
        throw new ConflictException('El periodo contable ya está cerrado');
      }
      if (period.month === 12) {
        throw new AccountingBusinessConflictException(
          'Diciembre se cierra mediante el cierre anual del ejercicio (POST /accounting/fiscal-years/:id/close).',
          'USE_ANNUAL_CLOSE',
        );
      }

      const checklist = await this.checklist.forPeriod(tx, input.periodId);
      if (!checklist.canClose) {
        throw new AccountingBusinessConflictException(
          'El periodo no puede cerrarse: hay bloqueantes pendientes.',
          'CLOSE_CHECKLIST_BLOCKED',
          { blockers: checklist.blockers, warnings: checklist.warnings },
        );
      }
      if (checklist.warnings.length > 0 && input.acknowledgeWarnings !== true) {
        throw new AccountingBusinessConflictException(
          'El periodo tiene advertencias que deben confirmarse (acknowledgeWarnings=true).',
          'CLOSE_CHECKLIST_WARNINGS_UNACKNOWLEDGED',
          { blockers: [], warnings: checklist.warnings },
        );
      }

      const closedAt = new Date();
      const updated = await tx.accountingPeriod.update({
        where: { id: input.periodId },
        data: {
          status: AccountingPeriodStatus.CLOSED,
          closedAt,
          closedByUserId: input.actorUserId,
        },
        select: ACCOUNTING_PERIOD_SAFE_SELECT,
      });
      await tx.accountingPeriodEvent.create({
        data: {
          periodId: input.periodId,
          type: 'CLOSED',
          reason: input.reason ?? null,
          checklist: JSON.parse(
            JSON.stringify(checklist),
          ) as Prisma.InputJsonValue,
          userId: input.actorUserId,
        },
      });

      await this.auditService.record({
        userId: input.actorUserId,
        module: AUDIT_MODULE,
        action: AuditAction.ACCOUNTING_PERIOD_CLOSED,
        entityType: AUDIT_ENTITY_TYPE,
        entityId: updated.id,
        description: `Periodo contable ${periodLabel(period.year, period.month)} cerrado`,
        metadata: { year: period.year, month: period.month },
        ipAddress: input.ipAddress ?? null,
        client: tx,
      });

      return toSafeAccountingPeriod(updated);
    });
  }

  /**
   * Reabre un periodo CLOSED. R6 (D9): motivo obligatorio; solo con el
   * ejercicio OPEN y en orden inverso (ningún periodo posterior CLOSED).
   */
  async reopenPeriod(
    input: AccountingPeriodStatusActionInput,
  ): Promise<SafeAccountingPeriod> {
    assertCanMutatePeriods(input.requesterRole);
    const reason = input.reason?.trim() ?? '';
    if (reason.length === 0) {
      throw new FieldBadRequestException({
        message: 'El motivo de la reapertura es obligatorio',
        code: 'REASON_REQUIRED',
        field: 'reason',
        type: 'REQUIRED',
      });
    }

    return this.prisma.$transaction(async (tx) => {
      const period = await this.lockPeriod(tx, input.periodId);
      if (period.status === AccountingPeriodStatus.OPEN) {
        throw new ConflictException('El periodo contable ya está abierto');
      }
      if (period.fiscalYearStatus === 'CLOSED') {
        throw new FiscalYearClosedException(period.year);
      }
      const later = await tx.accountingPeriod.count({
        where: {
          status: AccountingPeriodStatus.CLOSED,
          OR: [
            { year: { gt: period.year } },
            { year: period.year, month: { gt: period.month } },
          ],
        },
      });
      if (later > 0) {
        throw new AccountingBusinessConflictException(
          'Los periodos se reabren en orden cronológico inverso: existen periodos posteriores cerrados.',
          'PERIOD_ORDER_VIOLATION',
        );
      }

      const reopenedAt = new Date();
      const updated = await tx.accountingPeriod.update({
        where: { id: input.periodId },
        data: {
          status: AccountingPeriodStatus.OPEN,
          reopenedAt,
          reopenedByUserId: input.actorUserId,
        },
        select: ACCOUNTING_PERIOD_SAFE_SELECT,
      });
      await tx.accountingPeriodEvent.create({
        data: {
          periodId: input.periodId,
          type: 'REOPENED',
          reason,
          userId: input.actorUserId,
        },
      });

      await this.auditService.record({
        userId: input.actorUserId,
        module: AUDIT_MODULE,
        action: AuditAction.ACCOUNTING_PERIOD_REOPENED,
        entityType: AUDIT_ENTITY_TYPE,
        entityId: updated.id,
        description: `Periodo contable ${periodLabel(period.year, period.month)} reabierto`,
        metadata: { year: period.year, month: period.month, reason },
        ipAddress: input.ipAddress ?? null,
        client: tx,
      });

      return toSafeAccountingPeriod(updated);
    });
  }

  /** Historial de cierres y reaperturas de un periodo. */
  async listEvents(
    periodId: string,
    requesterRole: RoleName,
  ): Promise<
    {
      id: string;
      type: string;
      reason: string | null;
      userId: string;
      createdAt: Date;
    }[]
  > {
    assertCanReadPeriods(requesterRole);
    const rows = await this.prisma.accountingPeriodEvent.findMany({
      where: { periodId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        type: true,
        reason: true,
        userId: true,
        createdAt: true,
      },
    });
    return rows;
  }

  /**
   * Bloquea ejercicio (FOR SHARE) y luego periodo (FOR UPDATE): orden global
   * ejercicio -> periodo, serializable contra posteos y cierre anual.
   */
  private async lockPeriod(
    tx: Prisma.TransactionClient,
    periodId: string,
  ): Promise<{
    id: string;
    year: number;
    month: number;
    status: AccountingPeriodStatus;
    fiscalYearStatus: string | null;
  }> {
    const fy = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`
      SELECT fy.status::text AS status FROM accounting_periods p
      JOIN fiscal_years fy ON fy.id = p.fiscal_year_id
      WHERE p.id = ${periodId}::uuid FOR SHARE OF fy`);
    const rows = await tx.$queryRaw<
      {
        id: string;
        year: number;
        month: number;
        status: AccountingPeriodStatus;
      }[]
    >(Prisma.sql`
      SELECT id, year, month, status FROM accounting_periods
      WHERE id = ${periodId}::uuid FOR UPDATE`);
    const row = rows[0];
    if (row === undefined) {
      throw new NotFoundException('Periodo contable no encontrado');
    }
    return { ...row, fiscalYearStatus: fy[0]?.status ?? null };
  }

  private assertValidYearMonth(year: number, month: number): void {
    if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
      throw new BadRequestException(
        `year debe ser un entero entre ${MIN_YEAR} y ${MAX_YEAR}`,
      );
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new BadRequestException('month debe ser un entero entre 1 y 12');
    }
  }
}
