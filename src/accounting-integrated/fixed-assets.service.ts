import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountingSourceType,
  AccountingSystemKey,
  DepreciationMethod,
  OpeningRecognition,
  Prisma,
  RoleName,
} from '@prisma/client';
import { AccountingEngine } from '../accounting/accounting.engine';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { isValidDateOnly } from '../common/date/business-date';
import { PrismaService } from '../database/prisma.service';
import {
  assertRole,
  businessConflict,
  dec,
  R7_ACCOUNTING_READ,
  R7_ACCOUNTING_WRITE,
  round2,
  todayLima,
  ZERO,
} from './common';
import type { Actor } from './valuation-admin.service';

/** Depreciación del mes de un activo (pura, sin acceso a datos). Nunca supera el valor depreciable restante. */
export function monthlyDepreciation(a: {
  cost: Prisma.Decimal;
  residual: Prisma.Decimal;
  accumulated: Prisma.Decimal;
  lifeMonths: number;
  monthsElapsed: number;
  method: DepreciationMethod;
  annualRate: Prisma.Decimal | null;
}): Prisma.Decimal {
  const remaining = a.cost.minus(a.residual).minus(a.accumulated);
  if (remaining.lessThanOrEqualTo(0)) return ZERO;
  if (a.method === DepreciationMethod.STRAIGHT_LINE) {
    if (a.monthsElapsed >= a.lifeMonths - 1) return remaining;
    return Prisma.Decimal.min(
      round2(a.cost.minus(a.residual).dividedBy(a.lifeMonths)),
      remaining,
    );
  }
  const rate = (a.annualRate ?? ZERO).dividedBy(12);
  if (a.monthsElapsed >= a.lifeMonths - 1) return remaining;
  return Prisma.Decimal.min(
    round2(a.cost.minus(a.accumulated).mul(rate)),
    remaining,
  );
}

/**
 * R7 (G, D-10): activos fijos. Sin vidas útiles ni tasas sembradas: cada categoría y cada activo las
 * configura el contador. La depreciación mensual es explícita (vista previa → registrar), idempotente
 * por (activo, periodo), respeta periodos cerrados y se revierte solo si es la última corrida.
 */
@Injectable()
export class FixedAssetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingEngine,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------ categorías
  async listCategories(role: RoleName): Promise<unknown[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar categorías de activos');
    const rows = await this.prisma.fixedAssetCategory.findMany({
      orderBy: { code: 'asc' },
      include: {
        assetAccount: { select: { code: true } },
        accumulatedAccount: { select: { code: true } },
        expenseAccount: { select: { code: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      active: r.active,
      defaultMethod: r.defaultMethod,
      defaultUsefulLifeMonths: r.defaultUsefulLifeMonths,
      assetAccountId: r.assetAccountId,
      accumulatedAccountId: r.accumulatedAccountId,
      expenseAccountId: r.expenseAccountId,
      accounts: `${r.assetAccount.code} / ${r.accumulatedAccount.code} / ${r.expenseAccount.code}`,
    }));
  }

  async saveCategory(
    input: {
      id?: string;
      code: string;
      name: string;
      assetAccountId: string;
      accumulatedAccountId: string;
      expenseAccountId: string;
      defaultMethod?: DepreciationMethod | null;
      defaultUsefulLifeMonths?: number | null;
      active?: boolean;
    },
    actor: Actor,
  ): Promise<unknown> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'administrar categorías de activos',
    );
    const accounts = await this.prisma.account.findMany({
      where: {
        id: {
          in: [
            input.assetAccountId,
            input.accumulatedAccountId,
            input.expenseAccountId,
          ],
        },
      },
    });
    if (
      accounts.length !==
        new Set([
          input.assetAccountId,
          input.accumulatedAccountId,
          input.expenseAccountId,
        ]).size ||
      accounts.some((a) => a.status !== 'ACTIVE' || !a.isPostable)
    )
      throw businessConflict(
        'Las cuentas deben existir, estar activas y ser de movimiento',
        'FIXED_ASSET_ACCOUNTS_INVALID',
      );
    if (
      new Set([
        input.assetAccountId,
        input.accumulatedAccountId,
        input.expenseAccountId,
      ]).size !== 3
    )
      throw businessConflict(
        'Activo, depreciación acumulada y gasto deben ser cuentas distintas',
        'FIXED_ASSET_ACCOUNTS_DUPLICATED',
      );
    const data = {
      code: input.code.trim().toUpperCase(),
      name: input.name.trim(),
      assetAccountId: input.assetAccountId,
      accumulatedAccountId: input.accumulatedAccountId,
      expenseAccountId: input.expenseAccountId,
      defaultMethod: input.defaultMethod ?? null,
      defaultUsefulLifeMonths: input.defaultUsefulLifeMonths ?? null,
      active: input.active ?? true,
    };
    const row = input.id
      ? await this.prisma.fixedAssetCategory.update({
          where: { id: input.id },
          data,
        })
      : await this.prisma.fixedAssetCategory.create({ data });
    await this.audit.record({
      userId: actor.id,
      module: 'FIXED_ASSETS',
      action: AuditAction.FIXED_ASSET_CATEGORY_CHANGED,
      entityType: 'FixedAssetCategory',
      entityId: row.id,
      description: `Categoría de activos ${row.code} guardada`,
      metadata: { documentId: row.id, number: row.code },
      ipAddress: actor.ip,
    });
    return { id: row.id };
  }

  // ------------------------------------------------------------------ activos
  async createAsset(
    input: {
      code: string;
      name: string;
      categoryId: string;
      acquisitionDate: string;
      inServiceDate: string;
      acquisitionCost: string;
      residualValue?: string;
      usefulLifeMonths: number;
      method: DepreciationMethod;
      decliningRate?: string;
      purchaseInvoiceLineId?: string;
      openingRecognition?: OpeningRecognition;
      openingAccumulated?: string;
      taxUsefulLifeMonths?: number;
      taxDepreciationRate?: string;
    },
    actor: Actor,
  ): Promise<unknown> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'registrar activos fijos');
    for (const d of [input.acquisitionDate, input.inServiceDate])
      if (!isValidDateOnly(d)) throw new BadRequestException('Fecha inválida');
    if (input.inServiceDate < input.acquisitionDate)
      throw new BadRequestException(
        'La puesta en uso no puede ser anterior a la adquisición',
      );
    const cost = dec(input.acquisitionCost);
    const residual = dec(input.residualValue ?? 0);
    if (
      cost.lessThanOrEqualTo(0) ||
      residual.isNegative() ||
      residual.greaterThan(cost)
    )
      throw new BadRequestException('Costo y valor residual inválidos');
    if (input.usefulLifeMonths < 1 || input.usefulLifeMonths > 1200)
      throw new BadRequestException('Vida útil inválida');
    if (
      input.method === 'DECLINING_BALANCE' &&
      (!input.decliningRate || dec(input.decliningRate).lessThanOrEqualTo(0))
    )
      throw new BadRequestException(
        'Indique la tasa anual del saldo decreciente',
      );
    const acc = dec(input.openingAccumulated ?? 0);
    if (acc.greaterThan(cost.minus(residual)))
      throw new BadRequestException(
        'La depreciación acumulada inicial excede el valor depreciable',
      );
    if (input.purchaseInvoiceLineId) {
      const line = await this.prisma.purchaseInvoiceLine.findUnique({
        where: { id: input.purchaseInvoiceLineId },
        include: { purchaseInvoice: { select: { status: true } } },
      });
      if (
        line === null ||
        line.purchasePurpose !== 'FIXED_ASSET' ||
        line.purchaseInvoice.status !== 'CONFIRMED'
      )
        throw businessConflict(
          'La línea debe ser de una factura confirmada con propósito de activo fijo',
          'FIXED_ASSET_LINE_INVALID',
        );
    }
    const row = await this.prisma.fixedAsset.create({
      data: {
        code: input.code.trim().toUpperCase(),
        name: input.name.trim(),
        categoryId: input.categoryId,
        purchaseInvoiceLineId: input.purchaseInvoiceLineId ?? null,
        acquisitionDate: new Date(`${input.acquisitionDate}T00:00:00.000Z`),
        inServiceDate: new Date(`${input.inServiceDate}T00:00:00.000Z`),
        acquisitionCost: cost,
        residualValue: residual,
        usefulLifeMonths: input.usefulLifeMonths,
        method: input.method,
        decliningRate: input.decliningRate ? dec(input.decliningRate) : null,
        openingRecognition: input.openingRecognition ?? null,
        openingAccumulated: acc,
        accumulatedDepreciation: acc,
        taxUsefulLifeMonths: input.taxUsefulLifeMonths ?? null,
        taxDepreciationRate: input.taxDepreciationRate
          ? dec(input.taxDepreciationRate)
          : null,
        createdByUserId: actor.id,
      },
      select: { id: true },
    });
    await this.audit.record({
      userId: actor.id,
      module: 'FIXED_ASSETS',
      action: AuditAction.FIXED_ASSET_CHANGED,
      entityType: 'FixedAsset',
      entityId: row.id,
      description: `Activo ${input.code} registrado (borrador)`,
      metadata: { documentId: row.id, number: input.code, status: 'DRAFT' },
      ipAddress: actor.ip,
    });
    return { id: row.id, status: 'DRAFT' };
  }

  async activate(
    id: string,
    input: { counterpartAccountId?: string },
    actor: Actor,
  ): Promise<unknown> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'activar activos fijos');
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ status: string }[]>(
        Prisma.sql`SELECT status::text FROM fixed_assets WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Activo no encontrado');
      if (lock[0].status !== 'DRAFT')
        throw businessConflict(
          'El activo ya fue activado',
          'FIXED_ASSET_ALREADY_ACTIVE',
        );
      const a = await tx.fixedAsset.findUniqueOrThrow({
        where: { id },
        include: { category: true },
      });
      if (!a.category.active)
        throw businessConflict(
          'La categoría está inactiva',
          'FIXED_ASSET_CATEGORY_INACTIVE',
        );
      if (a.openingRecognition === 'POST_NEW') {
        if (!input.counterpartAccountId)
          throw businessConflict(
            'La contrapartida autorizada por el contador es obligatoria',
            'OPENING_COUNTERPART_REQUIRED',
          );
        const date = a.inServiceDate.toISOString().slice(0, 10);
        await this.accounting.postGeneric(tx, {
          sourceType: AccountingSourceType.DEPRECIATION,
          sourceId: a.id,
          description: `Alta de activo existente ${a.code}`,
          accountingDateOnly: todayLima() < date ? todayLima() : todayLima(),
          actorUserId: actor.id,
          ipAddress: actor.ip,
          lines: [
            {
              accountId: a.category.assetAccountId,
              debitAmount: a.acquisitionCost,
              creditAmount: ZERO,
            },
            {
              accountId: a.category.accumulatedAccountId,
              debitAmount: ZERO,
              creditAmount: a.openingAccumulated,
            },
            {
              accountId: input.counterpartAccountId,
              debitAmount: ZERO,
              creditAmount: a.acquisitionCost.minus(a.openingAccumulated),
            },
          ],
        });
      } else if (a.openingRecognition === 'LINK_EXISTING') {
        const exists = await tx.accountingEntryLine.findFirst({
          where: {
            accountId: a.category.assetAccountId,
            debitAmount: { gt: 0 },
            entry: {
              sourceType: AccountingSourceType.OPENING,
              eventType: 'ORIGINAL',
            },
          },
          select: { id: true },
        });
        if (exists === null)
          throw businessConflict(
            'No existe un asiento de apertura con débito en la cuenta del activo',
            'OPENING_ENTRY_NOT_FOUND',
          );
      }
      await tx.fixedAsset.update({ where: { id }, data: { status: 'ACTIVE' } });
      await this.audit.record({
        userId: actor.id,
        module: 'FIXED_ASSETS',
        action: AuditAction.FIXED_ASSET_CHANGED,
        entityType: 'FixedAsset',
        entityId: id,
        description: `Activo ${a.code} activado`,
        metadata: { documentId: id, number: a.code, status: 'ACTIVE' },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id, status: 'ACTIVE' };
    });
  }

  async listAssets(role: RoleName): Promise<unknown[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar activos fijos');
    const rows = await this.prisma.fixedAsset.findMany({
      orderBy: { code: 'asc' },
      include: { category: { select: { name: true } } },
    });
    return rows.map((a) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      status: a.status,
      category: a.category.name,
      acquisitionDate: a.acquisitionDate.toISOString().slice(0, 10),
      inServiceDate: a.inServiceDate.toISOString().slice(0, 10),
      cost: a.acquisitionCost.toFixed(2),
      residual: a.residualValue.toFixed(2),
      accumulated: a.accumulatedDepreciation.toFixed(2),
      netBookValue: a.acquisitionCost
        .minus(a.accumulatedDepreciation)
        .toFixed(2),
      usefulLifeMonths: a.usefulLifeMonths,
      method: a.method,
      openingRecognition: a.openingRecognition,
    }));
  }

  async pendingPurchases(role: RoleName): Promise<unknown[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar compras de activos');
    const lines = await this.prisma.purchaseInvoiceLine.findMany({
      where: {
        purchasePurpose: 'FIXED_ASSET',
        purchaseInvoice: { status: 'CONFIRMED' },
        fixedAssetPurchaseInvoiceLine: null,
      },
      include: {
        purchaseInvoice: {
          select: {
            documentSeries: true,
            documentNumber: true,
            issueDate: true,
          },
        },
      },
    });
    return lines.map((l) => ({
      lineId: l.id,
      description: l.descriptionSnapshot,
      amount:
        (l as unknown as { lineTotal: Prisma.Decimal }).lineTotal?.toFixed(2) ??
        null,
      invoice: `${l.purchaseInvoice.documentSeries ?? ''}-${l.purchaseInvoice.documentNumber}`,
      issueDate: l.purchaseInvoice.issueDate.toISOString().slice(0, 10),
    }));
  }

  // ------------------------------------------------------------------ depreciación
  private async computeRun(
    tx: Prisma.TransactionClient | PrismaService,
    periodId: string,
  ): Promise<{
    period: { year: number; month: number; status: string };
    lines: {
      assetId: string;
      code: string;
      categoryId: string;
      amount: Prisma.Decimal;
    }[];
  }> {
    const period = await tx.accountingPeriod.findUnique({
      where: { id: periodId },
    });
    if (period === null) throw new NotFoundException('Periodo no encontrado');
    const idx = period.year * 12 + period.month;
    const assets = await tx.fixedAsset.findMany({
      where: { status: 'ACTIVE' },
      orderBy: { code: 'asc' },
    });
    const lines: {
      assetId: string;
      code: string;
      categoryId: string;
      amount: Prisma.Decimal;
    }[] = [];
    for (const a of assets) {
      const startIdx =
        a.inServiceDate.getUTCFullYear() * 12 +
        (a.inServiceDate.getUTCMonth() + 1);
      if (idx < startIdx) continue;
      const already = await tx.depreciationLine.count({
        where: { assetId: a.id, periodId, active: true },
      });
      if (already > 0) continue;
      const amount = monthlyDepreciation({
        cost: a.acquisitionCost,
        residual: a.residualValue,
        accumulated: a.accumulatedDepreciation,
        lifeMonths: a.usefulLifeMonths,
        monthsElapsed: idx - startIdx,
        method: a.method,
        annualRate: a.decliningRate,
      });
      if (amount.greaterThan(0))
        lines.push({
          assetId: a.id,
          code: a.code,
          categoryId: a.categoryId,
          amount,
        });
    }
    return { period, lines };
  }

  async preview(
    periodId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar la depreciación');
    const { period, lines } = await this.computeRun(this.prisma, periodId);
    return {
      periodId,
      period: `${period.year}-${String(period.month).padStart(2, '0')}`,
      status: period.status,
      lines: lines.map((l) => ({
        assetId: l.assetId,
        code: l.code,
        amount: l.amount.toFixed(2),
      })),
      total: lines.reduce((s, l) => s.plus(l.amount), ZERO).toFixed(2),
    };
  }

  async post(periodId: string, actor: Actor): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'registrar la depreciación');
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('r7dep'))`,
      );
      const { period, lines } = await this.computeRun(tx, periodId);
      if (period.status !== 'OPEN')
        throw businessConflict('El periodo está cerrado', 'PERIOD_CLOSED');
      const posted = await tx.depreciationRun.findFirst({
        where: { periodId, status: 'POSTED' },
      });
      if (posted !== null)
        throw businessConflict(
          'El periodo ya tiene una depreciación registrada',
          'DEPRECIATION_ALREADY_POSTED',
        );
      if (lines.length === 0)
        throw businessConflict(
          'No hay depreciación por registrar en este periodo',
          'DEPRECIATION_NOTHING_TO_POST',
        );
      // Bloqueo ascendente de activos.
      const ids = lines.map((l) => l.assetId).sort();
      for (const id of ids)
        await tx.$queryRaw(
          Prisma.sql`SELECT id FROM fixed_assets WHERE id = ${id}::uuid FOR UPDATE`,
        );
      const total = lines.reduce((s, l) => s.plus(l.amount), ZERO);
      const run = await tx.depreciationRun.create({
        data: { periodId, totalAmount: total, createdByUserId: actor.id },
        select: { id: true },
      });
      const cats = await tx.fixedAssetCategory.findMany({
        where: {
          id: { in: Array.from(new Set(lines.map((l) => l.categoryId))) },
        },
      });
      const byCat = new Map<string, Prisma.Decimal>();
      for (const l of lines) {
        await tx.depreciationLine.create({
          data: {
            runId: run.id,
            assetId: l.assetId,
            periodId,
            amount: l.amount,
          },
        });
        await tx.fixedAsset.update({
          where: { id: l.assetId },
          data: { accumulatedDepreciation: { increment: l.amount } },
        });
        byCat.set(
          l.categoryId,
          (byCat.get(l.categoryId) ?? ZERO).plus(l.amount),
        );
      }
      const entryLines: Parameters<
        AccountingEngine['postGeneric']
      >[1]['lines'] = [];
      const expense = new Map<string, Prisma.Decimal>();
      const accumulated = new Map<string, Prisma.Decimal>();
      for (const c of cats) {
        const amt = byCat.get(c.id) as Prisma.Decimal;
        expense.set(
          c.expenseAccountId,
          (expense.get(c.expenseAccountId) ?? ZERO).plus(amt),
        );
        accumulated.set(
          c.accumulatedAccountId,
          (accumulated.get(c.accumulatedAccountId) ?? ZERO).plus(amt),
        );
      }
      for (const [accountId, amt] of expense.entries())
        entryLines.push({ accountId, debitAmount: amt, creditAmount: ZERO });
      for (const [accountId, amt] of accumulated.entries())
        entryLines.push({ accountId, debitAmount: ZERO, creditAmount: amt });
      const last = new Date(Date.UTC(period.year, period.month, 0))
        .toISOString()
        .slice(0, 10);
      await this.accounting.postGeneric(tx, {
        sourceType: AccountingSourceType.DEPRECIATION,
        sourceId: run.id,
        description: `Depreciación ${period.year}-${String(period.month).padStart(2, '0')}`,
        accountingDateOnly: last,
        actorUserId: actor.id,
        ipAddress: actor.ip,
        lines: entryLines,
      });
      await this.audit.record({
        userId: actor.id,
        module: 'FIXED_ASSETS',
        action: AuditAction.DEPRECIATION_POSTED,
        entityType: 'DepreciationRun',
        entityId: run.id,
        description: `Depreciación del periodo ${period.year}-${period.month} registrada`,
        metadata: { documentId: run.id, periodId, count: lines.length },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: run.id, total: total.toFixed(2), assets: lines.length };
    });
  }

  async reverse(runId: string, actor: Actor): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'revertir la depreciación');
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ status: string }[]>(
        Prisma.sql`SELECT status::text FROM depreciation_runs WHERE id = ${runId}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Corrida no encontrada');
      if (lock[0].status !== 'POSTED')
        throw businessConflict(
          'La corrida ya fue revertida',
          'DEPRECIATION_ALREADY_REVERSED',
        );
      const run = await tx.depreciationRun.findUniqueOrThrow({
        where: { id: runId },
        include: { lines: true, period: true },
      });
      if (run.period.status !== 'OPEN')
        throw businessConflict('El periodo está cerrado', 'PERIOD_CLOSED');
      const later = await tx.depreciationRun.count({
        where: {
          status: 'POSTED',
          period: {
            OR: [
              { year: { gt: run.period.year } },
              { year: run.period.year, month: { gt: run.period.month } },
            ],
          },
        },
      });
      if (later > 0)
        throw businessConflict(
          'Revierta primero las depreciaciones de periodos posteriores',
          'DEPRECIATION_LATER_RUNS',
        );
      for (const l of run.lines) {
        await tx.fixedAsset.update({
          where: { id: l.assetId },
          data: { accumulatedDepreciation: { decrement: l.amount } },
        });
        await tx.depreciationLine.update({
          where: { id: l.id },
          data: { active: false },
        });
      }
      const last = new Date(Date.UTC(run.period.year, run.period.month, 0))
        .toISOString()
        .slice(0, 10);
      await this.accounting.reverseOriginalForSource(tx, {
        sourceType: AccountingSourceType.DEPRECIATION,
        sourceId: runId,
        sourceNumber: 'DEP',
        postedAt: new Date(),
        accountingDateOnly: last,
        actorUserId: actor.id,
        ipAddress: actor.ip,
      });
      await tx.depreciationRun.update({
        where: { id: runId },
        data: { status: 'REVERSED', reversedAt: new Date() },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'FIXED_ASSETS',
        action: AuditAction.DEPRECIATION_REVERSED,
        entityType: 'DepreciationRun',
        entityId: runId,
        description: 'Depreciación revertida',
        metadata: { documentId: runId },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: runId, status: 'REVERSED' };
    });
  }

  async listRuns(role: RoleName): Promise<unknown[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar depreciaciones');
    const rows = await this.prisma.depreciationRun.findMany({
      orderBy: { createdAt: 'desc' },
      take: 60,
      include: { period: { select: { year: true, month: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      period: `${r.period.year}-${String(r.period.month).padStart(2, '0')}`,
      status: r.status,
      total: r.totalAmount.toFixed(2),
    }));
  }

  // ------------------------------------------------------------------ baja o venta
  async dispose(
    id: string,
    input: {
      disposalDate: string;
      salePrice?: string;
      settlementAccountId?: string;
      reason: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'dar de baja activos fijos');
    if (!isValidDateOnly(input.disposalDate))
      throw new BadRequestException('Fecha inválida');
    if (input.reason.trim().length < 10)
      throw new BadRequestException('Indique el motivo (mínimo 10 caracteres)');
    const price = dec(input.salePrice ?? 0);
    if (price.isNegative()) throw new BadRequestException('Precio inválido');
    if (price.greaterThan(0) && !input.settlementAccountId)
      throw new BadRequestException(
        'Indique la cuenta financiera que recibe el cobro',
      );
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ status: string }[]>(
        Prisma.sql`SELECT status::text FROM fixed_assets WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Activo no encontrado');
      if (lock[0].status !== 'ACTIVE')
        throw businessConflict(
          'Solo un activo vigente puede darse de baja',
          'FIXED_ASSET_NOT_ACTIVE',
        );
      const a = await tx.fixedAsset.findUniqueOrThrow({
        where: { id },
        include: { category: true },
      });
      const fa = input.settlementAccountId
        ? await tx.financialAccount.findUnique({
            where: { id: input.settlementAccountId },
          })
        : null;
      if (input.settlementAccountId && (fa === null || fa.status !== 'ACTIVE'))
        throw businessConflict(
          'Cuenta financiera inválida',
          'FINANCIAL_ACCOUNT_INVALID',
        );
      if (fa !== null) {
        const company = await tx.companySettings.findFirstOrThrow({
          select: { currencyCode: true },
        });
        if (fa.currencyCode !== company.currencyCode)
          throw businessConflict(
            'El cobro de la venta debe ser en moneda funcional',
            'FINANCIAL_ACCOUNT_CURRENCY',
          );
      }
      const carrying = a.acquisitionCost.minus(a.accumulatedDepreciation);
      const gainLoss = price.minus(carrying);
      const lines: Parameters<AccountingEngine['postGeneric']>[1]['lines'] = [
        {
          accountId: a.category.accumulatedAccountId,
          debitAmount: a.accumulatedDepreciation,
          creditAmount: ZERO,
        },
        {
          accountId: a.category.assetAccountId,
          debitAmount: ZERO,
          creditAmount: a.acquisitionCost,
        },
      ];
      if (price.greaterThan(0))
        lines.push({
          accountId: (fa as { accountId: string }).accountId,
          debitAmount: price,
          creditAmount: ZERO,
        });
      if (gainLoss.greaterThan(0))
        lines.push({
          systemKey: AccountingSystemKey.FIXED_ASSET_DISPOSAL_GAIN,
          debitAmount: ZERO,
          creditAmount: gainLoss,
        });
      else if (gainLoss.isNegative())
        lines.push({
          systemKey: AccountingSystemKey.FIXED_ASSET_DISPOSAL_LOSS,
          debitAmount: gainLoss.neg(),
          creditAmount: ZERO,
        });
      await this.accounting.postGeneric(tx, {
        sourceType: AccountingSourceType.FIXED_ASSET_DISPOSAL,
        sourceId: a.id,
        description: `Baja de activo ${a.code}`,
        accountingDateOnly: input.disposalDate,
        actorUserId: actor.id,
        ipAddress: actor.ip,
        lines,
      });
      await tx.fixedAssetDisposal.create({
        data: {
          assetId: a.id,
          disposalDate: new Date(`${input.disposalDate}T00:00:00.000Z`),
          salePrice: price,
          carryingAmount: carrying,
          gainLoss,
          reason: input.reason.trim().slice(0, 200),
          settlementAccountId: fa?.id ?? null,
          createdByUserId: actor.id,
        },
      });
      await tx.fixedAsset.update({
        where: { id },
        data: { status: 'DISPOSED' },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'FIXED_ASSETS',
        action: AuditAction.FIXED_ASSET_DISPOSED,
        entityType: 'FixedAsset',
        entityId: id,
        description: `Activo ${a.code} dado de baja`,
        metadata: { documentId: id, number: a.code, reason: input.reason },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        id,
        status: 'DISPOSED',
        carryingAmount: carrying.toFixed(2),
        gainLoss: gainLoss.toFixed(2),
      };
    });
  }

  /** Conciliación: costo y depreciación acumulada del auxiliar vs. mayor, por categoría. */
  async reconciliation(role: RoleName): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar conciliaciones');
    const cats = await this.prisma.fixedAssetCategory.findMany();
    const rows: Record<string, unknown>[] = [];
    for (const c of cats) {
      const assets = await this.prisma.fixedAsset.findMany({
        where: { categoryId: c.id, status: 'ACTIVE' },
        select: { acquisitionCost: true, accumulatedDepreciation: true },
      });
      const cost = assets.reduce((s, a) => s.plus(a.acquisitionCost), ZERO);
      const acc = assets.reduce(
        (s, a) => s.plus(a.accumulatedDepreciation),
        ZERO,
      );
      const net = async (accountId: string): Promise<Prisma.Decimal> => {
        const g = await this.prisma.accountingEntryLine.aggregate({
          where: { accountId },
          _sum: { debitAmount: true, creditAmount: true },
        });
        return dec(g._sum.debitAmount ?? 0).minus(
          dec(g._sum.creditAmount ?? 0),
        );
      };
      const glCost = await net(c.assetAccountId);
      const glAcc = (await net(c.accumulatedAccountId)).neg();
      rows.push({
        categoryId: c.id,
        category: c.name,
        auxiliaryCost: cost.toFixed(2),
        ledgerCost: glCost.toFixed(2),
        costDifference: glCost.minus(cost).toFixed(2),
        auxiliaryAccumulated: acc.toFixed(2),
        ledgerAccumulated: glAcc.toFixed(2),
        accumulatedDifference: glAcc.minus(acc).toFixed(2),
      });
    }
    return { rows };
  }
}
