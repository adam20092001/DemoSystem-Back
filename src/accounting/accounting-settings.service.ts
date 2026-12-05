import { Injectable, NotFoundException } from '@nestjs/common';
import { CashFlowInterestClassification, RoleName } from '@prisma/client';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../database/prisma.service';
import { AccountingBusinessConflictException } from './accounting-errors';
import {
  assertCanManageAccounting,
  assertCanReadAccounting,
} from './accounting-roles';

export type FlowCategory = 'OPERATING' | 'INVESTING' | 'FINANCING';

export interface AccountingSettingsView {
  cashFlowInterestPaid: CashFlowInterestClassification | null;
  cashFlowInterestReceived: CashFlowInterestClassification | null;
}

/**
 * R6 (D7/X3): parámetros contables sin valor por defecto (la clasificación
 * de intereses la define el contador) y clasificación explícita del flujo de
 * efectivo por asiento cuando la clasificación por cuenta es insuficiente.
 */
@Injectable()
export class AccountingSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async get(role: RoleName): Promise<AccountingSettingsView> {
    assertCanReadAccounting(role);
    const row = await this.prisma.accountingSettings.findUnique({
      where: { id: 'singleton' },
    });
    return {
      cashFlowInterestPaid: row?.cashFlowInterestPaid ?? null,
      cashFlowInterestReceived: row?.cashFlowInterestReceived ?? null,
    };
  }

  async update(input: {
    cashFlowInterestPaid?: CashFlowInterestClassification | null;
    cashFlowInterestReceived?: CashFlowInterestClassification | null;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<AccountingSettingsView> {
    assertCanManageAccounting(input.requesterRole);
    const data: {
      cashFlowInterestPaid?: CashFlowInterestClassification | null;
      cashFlowInterestReceived?: CashFlowInterestClassification | null;
      updatedByUserId: string;
    } = { updatedByUserId: input.actorUserId };
    const changed: string[] = [];
    if (input.cashFlowInterestPaid !== undefined) {
      data.cashFlowInterestPaid = input.cashFlowInterestPaid;
      changed.push('cashFlowInterestPaid');
    }
    if (input.cashFlowInterestReceived !== undefined) {
      data.cashFlowInterestReceived = input.cashFlowInterestReceived;
      changed.push('cashFlowInterestReceived');
    }
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.accountingSettings.upsert({
        where: { id: 'singleton' },
        update: data,
        create: { id: 'singleton', ...data },
      });
      await this.auditService.record({
        userId: input.actorUserId,
        module: 'ACCOUNTING',
        action: AuditAction.ACCOUNTING_SETTINGS_UPDATED,
        entityType: 'AccountingSettings',
        entityId: null,
        description: 'Parámetros contables actualizados',
        metadata: { changedFields: changed },
        ipAddress: input.ipAddress,
        client: tx,
      });
      return {
        cashFlowInterestPaid: row.cashFlowInterestPaid,
        cashFlowInterestReceived: row.cashFlowInterestReceived,
      };
    });
  }

  /** Override explícito de la categoría de flujo de efectivo de un asiento. */
  async classifyEntry(input: {
    entryId: string;
    category: FlowCategory;
    reason: string;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<{ entryId: string; category: FlowCategory }> {
    assertCanManageAccounting(input.requesterRole);
    return this.prisma.$transaction(async (tx) => {
      const entry = await tx.accountingEntry.findUnique({
        where: { id: input.entryId },
        select: { id: true, period: { select: { status: true } } },
      });
      if (entry === null) {
        throw new NotFoundException('Asiento no encontrado');
      }
      if (entry.period.status !== 'OPEN') {
        throw new AccountingBusinessConflictException(
          'Solo se puede clasificar el flujo de un asiento de un periodo abierto.',
          'PERIOD_CLOSED',
        );
      }
      await tx.cashFlowClassification.upsert({
        where: { entryId: input.entryId },
        update: {
          category: input.category,
          reason: input.reason,
          userId: input.actorUserId,
        },
        create: {
          entryId: input.entryId,
          category: input.category,
          reason: input.reason,
          userId: input.actorUserId,
        },
      });
      await this.auditService.record({
        userId: input.actorUserId,
        module: 'ACCOUNTING',
        action: AuditAction.CASH_FLOW_CLASSIFIED,
        entityType: 'AccountingEntry',
        entityId: input.entryId,
        description: 'Flujo de efectivo del asiento clasificado',
        metadata: {
          entryId: input.entryId,
          category: input.category,
          reason: input.reason,
        },
        ipAddress: input.ipAddress,
        client: tx,
      });
      return { entryId: input.entryId, category: input.category };
    });
  }

  /** Retira el override explícito de un asiento (vuelve a regir la clasificación por cuenta). */
  async clearEntryClassification(input: {
    entryId: string;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<{ entryId: string }> {
    assertCanManageAccounting(input.requesterRole);
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.cashFlowClassification.findUnique({
        where: { entryId: input.entryId },
        select: { id: true },
      });
      if (existing === null) {
        throw new NotFoundException(
          'El asiento no tiene clasificación explícita',
        );
      }
      const entry = await tx.accountingEntry.findUniqueOrThrow({
        where: { id: input.entryId },
        select: { period: { select: { status: true } } },
      });
      if (entry.period.status !== 'OPEN') {
        throw new AccountingBusinessConflictException(
          'Solo se puede modificar la clasificación de un asiento de un periodo abierto.',
          'PERIOD_CLOSED',
        );
      }
      await tx.cashFlowClassification.delete({ where: { id: existing.id } });
      await this.auditService.record({
        userId: input.actorUserId,
        module: 'ACCOUNTING',
        action: AuditAction.CASH_FLOW_CLASSIFIED,
        entityType: 'AccountingEntry',
        entityId: input.entryId,
        description: 'Clasificación explícita de flujo retirada',
        metadata: {
          entryId: input.entryId,
          category: 'NONE',
          reason: 'Clasificación retirada',
        },
        ipAddress: input.ipAddress,
        client: tx,
      });
      return { entryId: input.entryId };
    });
  }
}
