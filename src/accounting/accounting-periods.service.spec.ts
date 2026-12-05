import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { AccountingPeriodStatus, RoleName } from '@prisma/client';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../database/prisma.service';
import { AccountingCloseChecklistService } from './accounting-close-checklist.service';
import { AccountingPeriodsService } from './accounting-periods.service';

const ACTOR_ID = 'actor-id';
const PERIOD_ID = 'period-1';
const NOW = new Date('2026-01-01T00:00:00.000Z');

function makePeriodRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: PERIOD_ID,
    year: 2026,
    month: 3,
    status: AccountingPeriodStatus.OPEN,
    lastJournalNumber: 0,
    closedAt: null,
    closedBy: null,
    reopenedAt: null,
    reopenedBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function createTxMock() {
  return {
    $queryRaw: jest.fn<Promise<unknown[]>, unknown[]>(),
    fiscalYear: {
      findUnique: jest.fn<Promise<unknown>, [Record<string, unknown>]>(),
    },
    accountingPeriodEvent: {
      create: jest.fn<Promise<unknown>, [Record<string, unknown>]>(),
    },
    accountingPeriod: {
      findUnique: jest.fn<Promise<unknown>, [Record<string, unknown>]>(),
      findFirst: jest.fn<Promise<unknown>, [Record<string, unknown>]>(),
      count: jest.fn<Promise<number>, [Record<string, unknown>]>(),
      create: jest.fn<Promise<unknown>, [Record<string, unknown>]>(),
      update: jest.fn<Promise<unknown>, [Record<string, unknown>]>(),
    },
  };
}

function createPrismaMock() {
  const tx = createTxMock();
  return {
    tx,
    accountingPeriod: {
      findUnique: jest.fn<Promise<unknown>, [Record<string, unknown>]>(),
      findMany: jest.fn<Promise<unknown[]>, [Record<string, unknown>]>(),
      count: jest.fn<Promise<number>, [Record<string, unknown>?]>(),
    },
    $transaction: jest.fn((callback: (client: typeof tx) => unknown) =>
      callback(tx),
    ),
  };
}

function createAuditServiceMock() {
  return { record: jest.fn<Promise<void>, [Record<string, unknown>]>() };
}

describe('AccountingPeriodsService', () => {
  let prisma: ReturnType<typeof createPrismaMock>;
  let auditService: ReturnType<typeof createAuditServiceMock>;
  let service: AccountingPeriodsService;
  let checklist: { forPeriod: jest.Mock };

  beforeEach(() => {
    prisma = createPrismaMock();
    auditService = createAuditServiceMock();
    auditService.record.mockResolvedValue(undefined);

    checklist = { forPeriod: jest.fn() };
    service = new AccountingPeriodsService(
      prisma as unknown as PrismaService,
      auditService as unknown as AuditService,
      checklist as unknown as AccountingCloseChecklistService,
    );
  });

  describe('permisos', () => {
    it.each([RoleName.SELLER, RoleName.WAREHOUSE])(
      '%s no puede leer: ForbiddenException sin tocar Prisma',
      async (role) => {
        await expect(service.listPeriods({}, role)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect(prisma.accountingPeriod.findMany).not.toHaveBeenCalled();
      },
    );

    it('MANAGEMENT puede leer pero no escribir', async () => {
      prisma.accountingPeriod.findMany.mockResolvedValue([]);
      prisma.accountingPeriod.count.mockResolvedValue(0);
      await expect(
        service.listPeriods({}, RoleName.MANAGEMENT),
      ).resolves.toBeDefined();

      await expect(
        service.createPeriod({
          year: 2026,
          month: 5,
          requesterRole: RoleName.MANAGEMENT,
          actorUserId: ACTOR_ID,
          ipAddress: null,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it.each([RoleName.SELLER, RoleName.WAREHOUSE, RoleName.MANAGEMENT])(
      '%s no puede cerrar/reabrir/crear periodos',
      async (role) => {
        await expect(
          service.closePeriod({
            periodId: PERIOD_ID,
            requesterRole: role,
            actorUserId: ACTOR_ID,
            ipAddress: null,
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
          service.reopenPeriod({
            periodId: PERIOD_ID,
            requesterRole: role,
            actorUserId: ACTOR_ID,
            ipAddress: null,
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(prisma.$transaction).not.toHaveBeenCalled();
      },
    );
  });

  describe('createPeriod', () => {
    it('year/month fuera de rango -> BadRequestException', async () => {
      await expect(
        service.createPeriod({
          year: 1999,
          month: 3,
          requesterRole: RoleName.ADMIN,
          actorUserId: ACTOR_ID,
          ipAddress: null,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('ya existe el periodo -> ConflictException, sin crear nada', async () => {
      prisma.tx.accountingPeriod.findUnique.mockResolvedValue({ id: 'x' });
      await expect(
        service.createPeriod({
          year: 2026,
          month: 3,
          requesterRole: RoleName.ADMIN,
          actorUserId: ACTOR_ID,
          ipAddress: null,
        }),
      ).rejects.toThrow(ConflictException);
      expect(prisma.tx.accountingPeriod.create).not.toHaveBeenCalled();
    });

    it('ACCOUNTANT también puede abrir un periodo (D8) y se registra el evento', async () => {
      prisma.tx.accountingPeriod.findUnique.mockResolvedValue(null);
      prisma.tx.fiscalYear.findUnique.mockResolvedValue(null);
      prisma.tx.accountingPeriod.findFirst.mockResolvedValue(null);
      prisma.tx.accountingPeriod.create.mockResolvedValue(makePeriodRow());
      await service.createPeriod({
        year: 2026,
        month: 3,
        requesterRole: RoleName.ACCOUNTANT,
        actorUserId: ACTOR_ID,
        ipAddress: null,
      });
      expect(auditService.record).toHaveBeenCalledTimes(1);
      expect(auditService.record.mock.calls[0][0]).toMatchObject({
        action: AuditAction.ACCOUNTING_PERIOD_OPENED,
      });
      expect(prisma.tx.accountingPeriodEvent.create).toHaveBeenCalledTimes(1);
    });

    it('ejercicio cerrado -> 409 sin crear el periodo', async () => {
      prisma.tx.accountingPeriod.findUnique.mockResolvedValue(null);
      prisma.tx.fiscalYear.findUnique.mockResolvedValue({
        status: 'CLOSED',
        origin: 'NORMAL',
      });
      await expect(
        service.createPeriod({
          year: 2026,
          month: 3,
          requesterRole: RoleName.ADMIN,
          actorUserId: ACTOR_ID,
          ipAddress: null,
        }),
      ).rejects.toThrow(ConflictException);
      expect(prisma.tx.accountingPeriod.create).not.toHaveBeenCalled();
    });

    it('no se abre un periodo anterior al último cerrado (salvo ONBOARDING)', async () => {
      prisma.tx.accountingPeriod.findUnique.mockResolvedValue(null);
      prisma.tx.fiscalYear.findUnique.mockResolvedValue({
        status: 'OPEN',
        origin: 'NORMAL',
      });
      prisma.tx.accountingPeriod.findFirst.mockResolvedValue({
        year: 2026,
        month: 6,
      });
      await expect(
        service.createPeriod({
          year: 2026,
          month: 3,
          requesterRole: RoleName.ADMIN,
          actorUserId: ACTOR_ID,
          ipAddress: null,
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  function mockLock(row: Record<string, unknown> | null, fyStatus = 'OPEN') {
    prisma.tx.$queryRaw
      .mockResolvedValueOnce([{ status: fyStatus }])
      .mockResolvedValueOnce(row === null ? [] : [row]);
  }

  describe('closePeriod', () => {
    const input = () => ({
      periodId: PERIOD_ID,
      requesterRole: RoleName.ADMIN,
      actorUserId: ACTOR_ID,
      ipAddress: null,
    });

    it('no existe -> NotFoundException', async () => {
      mockLock(null);
      await expect(service.closePeriod(input())).rejects.toThrow(
        NotFoundException,
      );
    });

    it('ya está CLOSED -> ConflictException', async () => {
      mockLock({ id: PERIOD_ID, year: 2026, month: 3, status: 'CLOSED' });
      await expect(service.closePeriod(input())).rejects.toThrow(
        ConflictException,
      );
    });

    it('diciembre solo se cierra con el cierre anual (X1) -> 409 USE_ANNUAL_CLOSE', async () => {
      mockLock({ id: PERIOD_ID, year: 2026, month: 12, status: 'OPEN' });
      await expect(service.closePeriod(input())).rejects.toMatchObject({
        response: { code: 'USE_ANNUAL_CLOSE' },
      });
    });

    it('bloqueantes del checklist -> 409 CLOSE_CHECKLIST_BLOCKED, no cierra', async () => {
      mockLock({ id: PERIOD_ID, year: 2026, month: 3, status: 'OPEN' });
      checklist.forPeriod.mockResolvedValue({
        blockers: [{ code: 'DRAFTS_PENDING', message: 'x' }],
        warnings: [],
        canClose: false,
      });
      await expect(service.closePeriod(input())).rejects.toMatchObject({
        response: { code: 'CLOSE_CHECKLIST_BLOCKED' },
      });
      expect(prisma.tx.accountingPeriod.update).not.toHaveBeenCalled();
    });

    it('advertencias sin confirmar -> 409; confirmadas -> cierra', async () => {
      const warning = { code: 'CONTRARY_BALANCES', message: 'w' };
      checklist.forPeriod.mockResolvedValue({
        blockers: [],
        warnings: [warning],
        canClose: true,
      });
      mockLock({ id: PERIOD_ID, year: 2026, month: 3, status: 'OPEN' });
      await expect(service.closePeriod(input())).rejects.toMatchObject({
        response: { code: 'CLOSE_CHECKLIST_WARNINGS_UNACKNOWLEDGED' },
      });

      mockLock({ id: PERIOD_ID, year: 2026, month: 3, status: 'OPEN' });
      prisma.tx.accountingPeriod.update.mockResolvedValue(
        makePeriodRow({ status: AccountingPeriodStatus.CLOSED }),
      );
      await service.closePeriod({ ...input(), acknowledgeWarnings: true });
      expect(prisma.tx.accountingPeriodEvent.create).toHaveBeenCalledTimes(1);
      expect(auditService.record.mock.calls[0][0]).toMatchObject({
        action: AuditAction.ACCOUNTING_PERIOD_CLOSED,
        metadata: { year: 2026, month: 3 },
      });
    });
  });

  describe('reopenPeriod', () => {
    const input = (reason?: string) => ({
      periodId: PERIOD_ID,
      requesterRole: RoleName.ADMIN,
      actorUserId: ACTOR_ID,
      ipAddress: null,
      reason,
    });

    it('sin motivo -> 400 REASON_REQUIRED (D9)', async () => {
      await expect(service.reopenPeriod(input())).rejects.toMatchObject({
        response: { code: 'REASON_REQUIRED' },
      });
      await expect(service.reopenPeriod(input('   '))).rejects.toMatchObject({
        response: { code: 'REASON_REQUIRED' },
      });
    });

    it('ya está OPEN -> ConflictException', async () => {
      mockLock({ id: PERIOD_ID, year: 2026, month: 3, status: 'OPEN' });
      await expect(service.reopenPeriod(input('motivo'))).rejects.toThrow(
        ConflictException,
      );
    });

    it('ejercicio CLOSED -> FISCAL_YEAR_CLOSED', async () => {
      mockLock(
        { id: PERIOD_ID, year: 2026, month: 3, status: 'CLOSED' },
        'CLOSED',
      );
      await expect(service.reopenPeriod(input('motivo'))).rejects.toMatchObject(
        {
          response: { code: 'FISCAL_YEAR_CLOSED' },
        },
      );
    });

    it('periodos posteriores cerrados -> PERIOD_ORDER_VIOLATION', async () => {
      mockLock({ id: PERIOD_ID, year: 2026, month: 3, status: 'CLOSED' });
      prisma.tx.accountingPeriod.count.mockResolvedValue(1);
      await expect(service.reopenPeriod(input('motivo'))).rejects.toMatchObject(
        {
          response: { code: 'PERIOD_ORDER_VIOLATION' },
        },
      );
    });

    it('CLOSED -> OPEN: audita con motivo y registra el evento; conserva closedAt/closedBy', async () => {
      mockLock({ id: PERIOD_ID, year: 2026, month: 3, status: 'CLOSED' });
      prisma.tx.accountingPeriod.count.mockResolvedValue(0);
      prisma.tx.accountingPeriod.update.mockResolvedValue(makePeriodRow());
      await service.reopenPeriod(input('Corrección de un asiento'));
      const updateArgs = prisma.tx.accountingPeriod.update.mock.calls[0][0] as {
        data: Record<string, unknown>;
      };
      expect(updateArgs.data).not.toHaveProperty('closedAt');
      expect(updateArgs.data).not.toHaveProperty('closedByUserId');
      expect(prisma.tx.accountingPeriodEvent.create).toHaveBeenCalledTimes(1);
      expect(auditService.record.mock.calls[0][0]).toMatchObject({
        action: AuditAction.ACCOUNTING_PERIOD_REOPENED,
        metadata: { reason: 'Corrección de un asiento' },
      });
    });
  });

  describe('findPeriodById', () => {
    it('no existe -> NotFoundException', async () => {
      prisma.accountingPeriod.findUnique.mockResolvedValue(null);
      await expect(
        service.findPeriodById(PERIOD_ID, RoleName.ADMIN),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('existe -> lo devuelve mapeado', async () => {
      prisma.accountingPeriod.findUnique.mockResolvedValue(makePeriodRow());
      const result = await service.findPeriodById(PERIOD_ID, RoleName.ADMIN);
      expect(result.id).toBe(PERIOD_ID);
    });
  });
});
