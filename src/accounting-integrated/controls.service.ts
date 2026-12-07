import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, RoleName } from '@prisma/client';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../database/prisma.service';
import {
  ControlCode,
  ControlResult,
  computeControls,
} from './controls.calculator';
import {
  assertRole,
  businessConflict,
  dec,
  R7_ACCOUNTING_READ,
  R7_ACCOUNTING_WRITE,
  todayLima,
  ZERO,
} from './common';
import { optionalDateParam } from './receivable-history';
import type { Actor } from './valuation-admin.service';

export const EXCEPTION_CATEGORIES = [
  'TIMING_DIFFERENCE',
  'LEGACY_UNASSIGNED',
  'ROUNDING',
  'DOCUMENTED_PENDING_ADJUSTMENT',
] as const;

/**
 * R7 (I, D-12): centro de conciliaciones. Solo lectura sobre los auxiliares; las excepciones
 * justificadas son por diferencia concreta (control + periodo), con categoría y motivo detallado, y
 * solo para importes NO materiales (≤ materialidad configurada por el contador). Un motivo genérico
 * nunca reemplaza una conciliación o regularización necesaria.
 */
@Injectable()
export class ControlsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async summary(
    role: RoleName,
    asOfParam?: string,
  ): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar las conciliaciones');
    const asOf = optionalDateParam(asOfParam, 'asOf') ?? todayLima();
    const controls = await this.prisma.$transaction(
      (tx) => computeControls(tx, asOf),
      { isolationLevel: 'RepeatableRead' },
    );
    const exceptions = await this.prisma.controlException.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const settings = await this.prisma.accountingSettings.findUnique({
      where: { id: 'singleton' },
    });
    return {
      generatedAt: new Date().toISOString(),
      asOf,
      materialityAmount: (settings?.materialityAmount ?? ZERO).toFixed(2),
      controls: controls.map((c) => ({
        ...c,
        exceptions: exceptions.filter((e) => e.control === c.control).length,
      })),
      exceptions: exceptions.map((e) => ({
        id: e.id,
        control: e.control,
        referenceKey: e.referenceKey,
        category: e.category,
        reason: e.reason,
        amount: e.amount.toFixed(2),
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }

  async recordException(
    input: {
      control: ControlCode;
      periodKey: string;
      category: string;
      reason: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'registrar excepciones de conciliación',
    );
    if (!(EXCEPTION_CATEGORIES as readonly string[]).includes(input.category))
      throw new BadRequestException(
        `Categoría inválida: ${EXCEPTION_CATEGORIES.join(', ')}`,
      );
    if (input.reason.trim().length < 30)
      throw businessConflict(
        'El motivo debe detallar el origen de la diferencia (mínimo 30 caracteres)',
        'EXCEPTION_REASON_TOO_SHORT',
      );
    if (!/^\d{4}(-(0[1-9]|1[0-2]))?$/.test(input.periodKey))
      throw new BadRequestException('Periodo inválido (AAAA o AAAA-MM)');
    return this.prisma.$transaction(async (tx) => {
      const controls = await computeControls(tx, periodCutoff(input.periodKey));
      const current = controls.find((c) => c.control === input.control);
      if (current?.status === 'INSUFFICIENT_HISTORY')
        throw businessConflict(
          current.note as string,
          'CONTROL_HISTORY_INSUFFICIENT',
        );
      if (current === undefined || current.difference === null)
        throw businessConflict(
          'El control no está configurado',
          'CONTROL_NOT_CONFIGURED',
        );
      const amount = dec(current.difference).abs();
      if (amount.isZero())
        throw businessConflict(
          'El control no tiene diferencia que justificar',
          'CONTROL_NO_DIFFERENCE',
        );
      const settings = await tx.accountingSettings.findUnique({
        where: { id: 'singleton' },
      });
      const materiality = settings?.materialityAmount ?? ZERO;
      if (amount.greaterThan(materiality))
        throw businessConflict(
          `La diferencia (${amount.toFixed(2)}) supera la materialidad vigente (${materiality.toFixed(2)}): requiere regularización contable, no una excepción`,
          'EXCEPTION_NOT_ALLOWED_MATERIAL',
        );
      const key = `${input.control}:${input.periodKey}`;
      const row = await tx.controlException.upsert({
        where: {
          control_referenceKey: { control: input.control, referenceKey: key },
        },
        update: {
          category: input.category,
          reason: input.reason.trim(),
          amount,
          createdByUserId: actor.id,
        },
        create: {
          control: input.control,
          referenceKey: key,
          category: input.category,
          reason: input.reason.trim(),
          amount,
          createdByUserId: actor.id,
        },
        select: { id: true },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'ACCOUNTING',
        action: AuditAction.CONTROL_EXCEPTION_RECORDED,
        entityType: 'ControlException',
        entityId: row.id,
        description: `Excepción de conciliación ${key} registrada`,
        metadata: {
          documentId: row.id,
          kind: input.control,
          reason: input.category,
          number: key,
        },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: row.id, referenceKey: key, amount: amount.toFixed(2) };
    });
  }
}

/** Último día del periodo `AAAA-MM` o del ejercicio `AAAA`. */
export function periodCutoff(periodKey: string): string {
  const [year, month = '12'] = periodKey.split('-');
  return new Date(Date.UTC(Number(year), Number(month), 0))
    .toISOString()
    .slice(0, 10);
}

/** Evaluación para el checklist de cierre: devuelve controles con diferencia y si están justificados. */
export async function controlFindings(
  client: Prisma.TransactionClient,
  periodKey: string,
  controls: ControlResult[],
): Promise<{ result: ControlResult; excepted: boolean; material: boolean }[]> {
  const settings = await client.accountingSettings.findUnique({
    where: { id: 'singleton' },
  });
  const materiality = settings?.materialityAmount ?? ZERO;
  const exceptions = await client.controlException.findMany({
    where: { referenceKey: { startsWith: '' } },
  });
  return controls
    .filter((c) => c.status === 'DIFFERENCE')
    .map((c) => {
      const amount = dec(c.difference as string).abs();
      const excepted = exceptions.some(
        (e) =>
          e.control === c.control &&
          e.referenceKey === `${c.control}:${periodKey}` &&
          e.amount.greaterThanOrEqualTo(amount),
      );
      return { result: c, excepted, material: amount.greaterThan(materiality) };
    });
}

/** Ítem de checklist (mismo contrato que el cierre de R6). */
interface R7ChecklistItem {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * R7 (D-12): comprobaciones de cierre. Mensual: muestra las diferencias de conciliación y los
 * procesos pendientes (depreciación, revaluación, conciliación bancaria) como advertencias que exigen
 * revisión. Anual: toda diferencia sin excepción registrada —y toda diferencia material— BLOQUEA el cierre.
 */
export async function r7ChecklistItems(
  client: Prisma.TransactionClient,
  scope: 'MONTH' | 'YEAR',
  key: string,
  period?: { year: number; month: number },
): Promise<{ blockers: R7ChecklistItem[]; warnings: R7ChecklistItem[] }> {
  const blockers: R7ChecklistItem[] = [];
  const warnings: R7ChecklistItem[] = [];
  const asOf = periodCutoff(key);
  const controls = await computeControls(client, asOf);
  const unknown = controls.filter((c) => c.status === 'INSUFFICIENT_HISTORY');
  if (unknown.length > 0)
    warnings.push({
      code: 'CONTROL_HISTORY_INSUFFICIENT',
      message: `Conciliaciones no evaluadas. ${unknown[0].note}.`,
      details: { controls: unknown.map((c) => c.control), asOf },
    });
  for (const f of await controlFindings(client, key, controls)) {
    const item = {
      code: `CONTROL_DIFFERENCE_${f.result.control}`,
      message: `Conciliación «${f.result.label}»: diferencia de ${f.result.difference}${f.excepted ? ' (con excepción justificada)' : ''}.`,
      details: {
        control: f.result.control,
        asOf,
        difference: f.result.difference,
        material: f.material,
        excepted: f.excepted,
      },
    };
    if (scope === 'YEAR' && (!f.excepted || f.material))
      blockers.push({
        ...item,
        message:
          item.message +
          ' Debe regularizarse o justificarse (si no es material) antes del cierre anual.',
      });
    else
      warnings.push({
        ...item,
        message:
          item.message +
          (f.excepted ? '' : ' Revise y justifique antes de cerrar.'),
      });
  }
  if (period !== undefined) {
    const last = new Date(Date.UTC(period.year, period.month, 0))
      .toISOString()
      .slice(0, 10);
    const idx = period.year * 12 + period.month;
    const dep = await client.$queryRaw<{ n: bigint }[]>(Prisma.sql`
      SELECT COUNT(*)::bigint AS n FROM fixed_assets a
      WHERE a.status = 'ACTIVE' AND (EXTRACT(YEAR FROM a.in_service_date)::int * 12 + EXTRACT(MONTH FROM a.in_service_date)::int) <= ${idx}
        AND a.accumulated_depreciation < a.acquisition_cost - a.residual_value
        AND NOT EXISTS (SELECT 1 FROM depreciation_lines l JOIN accounting_periods p ON p.id = l.period_id
                        WHERE l.asset_id = a.id AND l.active = true AND p.year = ${period.year} AND p.month = ${period.month})`);
    if (Number(dep[0]?.n ?? 0) > 0)
      warnings.push({
        code: 'DEPRECIATION_PENDING',
        message: `${dep[0].n} activo(s) fijo(s) sin depreciación registrada en el periodo.`,
      });
    const foreign = await client.$queryRaw<{ n: bigint }[]>(Prisma.sql`
      SELECT (SELECT COUNT(*) FROM financial_accounts fa, company_settings cs WHERE fa.currency_code <> cs.currency_code)
           + (SELECT COUNT(*) FROM purchase_invoices i, company_settings cs WHERE i.status = 'CONFIRMED' AND i.currency_code <> cs.currency_code) AS n`);
    if (Number(foreign[0]?.n ?? 0) > 0) {
      const run = await client.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        SELECT COUNT(*)::bigint AS n FROM fx_revaluation_runs r JOIN accounting_periods p ON p.id = r.period_id
        WHERE p.year = ${period.year} AND p.month = ${period.month}`);
      if (Number(run[0]?.n ?? 0) === 0)
        warnings.push({
          code: 'FX_REVALUATION_PENDING',
          message:
            'Hay partidas en moneda extranjera y no se registró la revaluación cambiaria del periodo.',
        });
    }
    const unrev = await client.$queryRaw<{ n: bigint }[]>(Prisma.sql`
      SELECT COUNT(*)::bigint AS n FROM fx_revaluation_runs r JOIN accounting_periods p ON p.id = r.period_id
      WHERE r.status = 'POSTED' AND (p.year * 12 + p.month) < ${idx}`);
    if (Number(unrev[0]?.n ?? 0) > 0)
      warnings.push({
        code: 'FX_REVERSAL_PENDING',
        message: 'Existe una revaluación cambiaria anterior sin revertir.',
      });
    const bank = await client.$queryRaw<{ n: bigint }[]>(Prisma.sql`
      SELECT COUNT(*)::bigint AS n FROM bank_statement_lines WHERE status = 'PENDING' AND tx_date <= ${last}::date`);
    if (Number(bank[0]?.n ?? 0) > 0)
      warnings.push({
        code: 'BANK_LINES_PENDING',
        message: `${bank[0].n} línea(s) de extracto bancario pendientes de conciliar.`,
      });
  }
  return { blockers, warnings };
}
