import { Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountCashFlowCategory,
  AccountOrigin,
  AccountStatementSection,
  AccountType,
  Prisma,
  RoleName,
} from '@prisma/client';
import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { FieldBadRequestException } from '../common/errors/error-contract';
import { PrismaService } from '../database/prisma.service';
import { accountNormalBalance } from './account-hierarchy.utils';
import { classificationProblems } from './account-classification.utils';
import {
  ACCOUNTING_IMPORT_BATCH_TTL_MS,
  ImportRowError,
  parseAccountingXlsx,
  sha256Hex,
} from './accounting-import.utils';
import { AccountingBusinessConflictException } from './accounting-errors';
import { assertCanManageAccounting } from './accounting-roles';

const HEADERS = [
  'Código',
  'Nombre',
  'Código padre',
  'Tipo',
  'Naturaleza',
  'Sección',
  'Flujo',
  'Postable',
] as const;
const CODE_RE = /^[A-Za-z0-9._-]{1,20}$/;
const MAX_LEVEL = 12;

export type ImportMode = 'CREATE_ONLY' | 'UPDATE_NON_HISTORICAL';

export interface BulkDeactivateFilter {
  origin?: AccountOrigin;
  catalogVersion?: string;
  accountIds?: string[];
}

export interface BulkDeactivatePreview {
  previewHash: string;
  eligible: { id: string; code: string; name: string }[];
  blocked: { id: string; code: string; name: string; reason: string }[];
}

interface ImportRow {
  row: number;
  code: string;
  name: string;
  parentCode: string | null;
  type: AccountType;
  normalBalance: 'DEBIT' | 'CREDIT';
  section: AccountStatementSection | null;
  cashFlow: AccountCashFlowCategory | null;
  postable: boolean;
  action: 'CREATE' | 'UPDATE' | 'SKIP';
}

export interface ChartImportPreview {
  valid: boolean;
  batchId: string | null;
  expiresAt: string | null;
  mode: ImportMode;
  counts: { create: number; update: number; skip: number };
  rows: Omit<ImportRow, 'row'>[];
  errors: ImportRowError[];
}

function parseBool(text: string): boolean | null {
  const t = text.trim().toLowerCase();
  if (['', 'si', 'sí', 'true', '1', 'yes'].includes(t)) {
    return true;
  }
  if (['no', 'false', '0'].includes(t)) {
    return false;
  }
  return null;
}

function enumOrNull<T extends string>(
  text: string,
  values: readonly string[],
): { ok: boolean; value: T | null } {
  const t = text.trim().toUpperCase();
  if (t === '') {
    return { ok: true, value: null };
  }
  return values.includes(t)
    ? { ok: true, value: t as T }
    : { ok: false, value: null };
}

/**
 * R6 (A4/A5): adecuación controlada de códigos legados e importación masiva
 * del plan de cuentas (Excel, preview/confirm todo-o-nada). Nunca borra ni
 * reescribe historial: las líneas de asiento referencian accountId.
 */
@Injectable()
export class ChartMaintenanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  // -------------------------- Códigos legados ---------------------------
  async previewLegacyCodes(
    mappings: { accountId: string; targetCode: string }[],
    role: RoleName,
  ): Promise<{
    changes: { accountId: string; oldCode: string; newCode: string }[];
    errors: string[];
  }> {
    assertCanManageAccounting(role);
    return this.evaluateLegacy(this.prisma, mappings);
  }

  async applyLegacyCodes(input: {
    mappings: { accountId: string; targetCode: string }[];
    reason: string;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<{ changed: number }> {
    assertCanManageAccounting(input.requesterRole);
    const reason = input.reason.trim();
    if (reason.length === 0) {
      throw new FieldBadRequestException({
        message: 'El motivo es obligatorio',
        code: 'REASON_REQUIRED',
        field: 'reason',
        type: 'REQUIRED',
      });
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('r6_legacy_codes'))`;
      const evaluation = await this.evaluateLegacy(tx, input.mappings);
      if (evaluation.errors.length > 0) {
        throw new AccountingBusinessConflictException(
          'La adecuación de códigos tiene conflictos.',
          'ACCOUNT_CODE_CONFLICT',
          { errors: evaluation.errors },
        );
      }
      // Dos fases para permitir intercambios sin chocar con el único de code.
      for (const change of evaluation.changes) {
        await tx.account.update({
          where: { id: change.accountId },
          data: { code: `~${change.accountId.slice(0, 8)}~` },
        });
      }
      for (const change of evaluation.changes) {
        const current = await tx.account.findUniqueOrThrow({
          where: { id: change.accountId },
          select: { legacyCode: true },
        });
        await tx.account.update({
          where: { id: change.accountId },
          data: {
            code: change.newCode,
            legacyCode: current.legacyCode ?? change.oldCode,
          },
        });
        await tx.accountCodeChange.create({
          data: {
            accountId: change.accountId,
            oldCode: change.oldCode,
            newCode: change.newCode,
            reason,
            userId: input.actorUserId,
          },
        });
        await this.auditService.record({
          userId: input.actorUserId,
          module: 'ACCOUNTING',
          action: AuditAction.ACCOUNT_CODE_ADAPTED,
          entityType: 'Account',
          entityId: change.accountId,
          description: `Código ${change.oldCode} adecuado a ${change.newCode}`,
          metadata: {
            oldCode: change.oldCode,
            newCode: change.newCode,
            reason,
          },
          ipAddress: input.ipAddress,
          client: tx,
        });
      }
      return { changed: evaluation.changes.length };
    });
  }

  private async evaluateLegacy(
    client: Prisma.TransactionClient | PrismaService,
    mappings: { accountId: string; targetCode: string }[],
  ): Promise<{
    changes: { accountId: string; oldCode: string; newCode: string }[];
    errors: string[];
  }> {
    const errors: string[] = [];
    const changes: { accountId: string; oldCode: string; newCode: string }[] =
      [];
    const targets = new Set<string>();
    const ids = new Set<string>();
    const accounts = await client.account.findMany({
      where: { id: { in: mappings.map((m) => m.accountId) } },
      select: { id: true, code: true },
    });
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const movingIds = new Set(mappings.map((m) => m.accountId));
    for (const m of mappings) {
      const code = m.targetCode.trim().toUpperCase();
      const account = byId.get(m.accountId);
      if (account === undefined) {
        errors.push(`La cuenta ${m.accountId} no existe`);
        continue;
      }
      if (!CODE_RE.test(code)) {
        errors.push(`Código destino inválido: ${m.targetCode}`);
        continue;
      }
      if (ids.has(m.accountId) || targets.has(code)) {
        errors.push(`Cuenta o código repetido en el mapeo: ${code}`);
        continue;
      }
      ids.add(m.accountId);
      targets.add(code);
      if (code === account.code) {
        continue;
      }
      const clash = await client.account.findUnique({
        where: { code },
        select: { id: true },
      });
      if (clash !== null && !movingIds.has(clash.id)) {
        errors.push(`El código ${code} ya pertenece a otra cuenta`);
        continue;
      }
      changes.push({
        accountId: m.accountId,
        oldCode: account.code,
        newCode: code,
      });
    }
    return { changes, errors };
  }

  // ------------------- Desactivación masiva (con vista previa) -------------------
  async previewBulkDeactivate(
    filter: BulkDeactivateFilter,
    role: RoleName,
  ): Promise<BulkDeactivatePreview> {
    assertCanManageAccounting(role);
    return this.evaluateBulk(this.prisma, filter);
  }

  async confirmBulkDeactivate(input: {
    filter: BulkDeactivateFilter;
    previewHash: string;
    reason: string;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<{ deactivated: number }> {
    assertCanManageAccounting(input.requesterRole);
    const reason = input.reason.trim();
    if (reason.length === 0) {
      throw new FieldBadRequestException({
        message: 'El motivo es obligatorio',
        code: 'REASON_REQUIRED',
        field: 'reason',
        type: 'REQUIRED',
      });
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('r6_bulk_deactivate'))`;
      const preview = await this.evaluateBulk(tx, input.filter);
      if (preview.previewHash !== input.previewHash) {
        throw new AccountingBusinessConflictException(
          'El plan de cuentas cambió desde la vista previa; genérela de nuevo.',
          'BULK_PREVIEW_STALE',
        );
      }
      for (const account of preview.eligible) {
        await tx.account.update({
          where: { id: account.id },
          data: { status: 'INACTIVE' },
        });
        await this.auditService.record({
          userId: input.actorUserId,
          module: 'ACCOUNTING',
          action: AuditAction.ACCOUNT_DEACTIVATED,
          entityType: 'Account',
          entityId: account.id,
          description: `Cuenta ${account.code} desactivada (masiva)`,
          metadata: { code: account.code, reason },
          ipAddress: input.ipAddress,
          client: tx,
        });
      }
      return { deactivated: preview.eligible.length };
    });
  }

  /**
   * Elegible = activa, sin asignación del motor, sin movimientos (asientos ni
   * borradores), no usada como cuenta destino de reclasificación y sin
   * descendientes activos fuera de la selección.
   */
  private async evaluateBulk(
    client: Prisma.TransactionClient | PrismaService,
    filter: BulkDeactivateFilter,
  ): Promise<BulkDeactivatePreview> {
    const candidates = await client.account.findMany({
      where: {
        status: 'ACTIVE',
        ...(filter.origin !== undefined ? { origin: filter.origin } : {}),
        ...(filter.catalogVersion !== undefined
          ? { catalogVersion: filter.catalogVersion }
          : {}),
        ...(filter.accountIds !== undefined
          ? { id: { in: filter.accountIds } }
          : {}),
      },
      select: {
        id: true,
        code: true,
        name: true,
        systemKey: true,
        parentId: true,
      },
      orderBy: { code: 'asc' },
    });
    const ids = candidates.map((c) => c.id);
    const withLines = new Set(
      (
        await client.accountingEntryLine.findMany({
          where: { accountId: { in: ids } },
          select: { accountId: true },
          distinct: ['accountId'],
        })
      ).map((l) => l.accountId),
    );
    const withDrafts = new Set(
      (
        await client.manualJournalDraftLine.findMany({
          where: { accountId: { in: ids } },
          select: { accountId: true },
          distinct: ['accountId'],
        })
      ).map((l) => l.accountId),
    );
    const targets = new Set(
      (
        await client.account.findMany({
          where: { receiptReclassificationTargetAccountId: { in: ids } },
          select: { receiptReclassificationTargetAccountId: true },
        })
      ).map((a) => a.receiptReclassificationTargetAccountId as string),
    );
    const blockedReason = new Map<string, string>();
    for (const c of candidates) {
      if (c.systemKey !== null) {
        blockedReason.set(c.id, 'SYSTEM_KEY_ASSIGNED');
      } else if (withLines.has(c.id) || withDrafts.has(c.id)) {
        blockedReason.set(c.id, 'HAS_MOVEMENTS');
      } else if (targets.has(c.id)) {
        blockedReason.set(c.id, 'REFERENCED_AS_RECLASSIFICATION_TARGET');
      }
    }
    // Jerarquía: una cuenta con hijas activas solo es elegible si TODAS sus
    // descendientes activas también lo son (se evalúa hasta estabilizar).
    const allActive = await client.account.findMany({
      where: { status: 'ACTIVE' },
      select: { id: true, parentId: true },
    });
    const childrenOf = new Map<string, string[]>();
    for (const a of allActive) {
      if (a.parentId !== null) {
        childrenOf.set(a.parentId, [
          ...(childrenOf.get(a.parentId) ?? []),
          a.id,
        ]);
      }
    }
    const selectable = new Set(candidates.map((c) => c.id));
    let changed = true;
    while (changed) {
      changed = false;
      for (const c of candidates) {
        if (blockedReason.has(c.id)) {
          continue;
        }
        const kids = childrenOf.get(c.id) ?? [];
        const bad = kids.some(
          (k) => !selectable.has(k) || blockedReason.has(k),
        );
        if (bad) {
          blockedReason.set(c.id, 'HAS_ACTIVE_CHILDREN_OUTSIDE_SELECTION');
          changed = true;
        }
      }
    }
    const eligible = candidates
      .filter((c) => !blockedReason.has(c.id))
      .map((c) => ({ id: c.id, code: c.code, name: c.name }));
    const blocked = candidates
      .filter((c) => blockedReason.has(c.id))
      .map((c) => ({
        id: c.id,
        code: c.code,
        name: c.name,
        reason: blockedReason.get(c.id) as string,
      }));
    const previewHash = createHash('sha256')
      .update(JSON.stringify({ eligible: eligible.map((e) => e.id), blocked }))
      .digest('hex');
    return { previewHash, eligible, blocked };
  }

  // ----------------------- Importación del plan -------------------------
  async buildTemplate(): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Plan de cuentas');
    sheet.columns = HEADERS.map((h) => ({ header: h, key: h, width: 22 }));
    sheet.getRow(1).font = { bold: true };
    const help = workbook.addWorksheet('Instrucciones');
    [
      'Código: único, hasta 20 caracteres (letras, números, punto, guion). Admite 4, 5 o más dígitos.',
      'Código padre: debe existir en el plan o en este archivo y ser no postable.',
      `Tipo: ${Object.values(AccountType).join(', ')}.`,
      'Naturaleza: DEBIT o CREDIT (por defecto la habitual del tipo; una correctora puede ser contraria).',
      `Sección: ${Object.values(AccountStatementSection).join(', ')}. Obligatoria en cuentas postables (NONE para cuentas de orden u otras que no corresponden a un estado); opcional en agrupadoras.`,
      `Flujo: ${Object.values(AccountCashFlowCategory).join(', ')} (opcional).`,
      'Postable: SI/NO. Sin fórmulas; máximo 5000 filas y 2 MB.',
    ].forEach((line) => help.addRow([line]));
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  async previewImport(input: {
    file: Buffer;
    mode: ImportMode;
    requesterRole: RoleName;
    actorUserId: string;
  }): Promise<ChartImportPreview> {
    assertCanManageAccounting(input.requesterRole);
    const { rows, errors } = await this.validateImport(
      this.prisma,
      input.file,
      input.mode,
    );
    const valid = errors.length === 0;
    let batchId: string | null = null;
    let expiresAt: Date | null = null;
    const counts = {
      create: rows.filter((r) => r.action === 'CREATE').length,
      update: rows.filter((r) => r.action === 'UPDATE').length,
      skip: rows.filter((r) => r.action === 'SKIP').length,
    };
    if (valid) {
      expiresAt = new Date(Date.now() + ACCOUNTING_IMPORT_BATCH_TTL_MS);
      const batch = await this.prisma.accountImportBatch.create({
        data: {
          kind: 'CHART',
          mode: input.mode,
          sha256: sha256Hex(input.file),
          rows: rows as unknown as Prisma.InputJsonValue,
          summary: counts,
          userId: input.actorUserId,
          expiresAt,
        },
        select: { id: true },
      });
      batchId = batch.id;
    }
    return {
      valid,
      batchId,
      expiresAt: expiresAt?.toISOString() ?? null,
      mode: input.mode,
      counts,
      rows: rows.map((r) => ({
        code: r.code,
        name: r.name,
        parentCode: r.parentCode,
        type: r.type,
        normalBalance: r.normalBalance,
        section: r.section,
        cashFlow: r.cashFlow,
        postable: r.postable,
        action: r.action,
      })),
      errors,
    };
  }

  async confirmImport(input: {
    batchId: string;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<{ createdCount: number; updatedCount: number }> {
    assertCanManageAccounting(input.requesterRole);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('r6_chart_import'))`;
      const batch = await tx.accountImportBatch.findUnique({
        where: { id: input.batchId },
      });
      if (batch === null || batch.kind !== 'CHART') {
        throw new NotFoundException('Lote de importación no encontrado');
      }
      if (
        batch.status !== 'PENDING' ||
        batch.expiresAt.getTime() < Date.now()
      ) {
        if (batch.status === 'PENDING') {
          await tx.accountImportBatch.update({
            where: { id: batch.id },
            data: { status: 'EXPIRED' },
          });
        }
        throw new AccountingBusinessConflictException(
          'El lote ya fue confirmado o expiró; genere una nueva vista previa.',
          'IMPORT_BATCH_EXPIRED',
        );
      }
      // Revalida contra el estado actual con el mismo validador.
      const stored = batch.rows as unknown as ImportRow[];
      const current = await this.validateRows(
        tx,
        stored,
        batch.mode as ImportMode,
      );
      if (current.errors.length > 0) {
        throw new AccountingBusinessConflictException(
          'El plan de cuentas cambió desde la vista previa y el lote ya no es válido.',
          'IMPORT_VALIDATION_FAILED',
          { errors: current.errors },
        );
      }
      let created = 0;
      let updated = 0;
      const ordered = [...current.rows].sort(
        (a, b) => a.code.length - b.code.length || a.code.localeCompare(b.code),
      );
      for (const r of ordered) {
        if (r.action === 'SKIP') {
          continue;
        }
        const parent =
          r.parentCode === null
            ? null
            : await tx.account.findUnique({
                where: { code: r.parentCode },
                select: { id: true, level: true },
              });
        if (r.action === 'CREATE') {
          await tx.account.create({
            data: {
              code: r.code,
              name: r.name,
              type: r.type,
              normalBalance: r.normalBalance,
              statementSection: r.section,
              cashFlowCategory: r.cashFlow,
              isPostable: r.postable,
              parentId: parent?.id ?? null,
              level: parent === null ? 1 : parent.level + 1,
              origin: AccountOrigin.COMPANY_IMPORT,
            },
          });
          created += 1;
        } else {
          await tx.account.update({
            where: { code: r.code },
            data: {
              name: r.name,
              normalBalance: r.normalBalance,
              statementSection: r.section,
              cashFlowCategory: r.cashFlow,
            },
          });
          updated += 1;
        }
      }
      await tx.accountImportBatch.update({
        where: { id: batch.id },
        data: { status: 'CONFIRMED' },
      });
      await this.auditService.record({
        userId: input.actorUserId,
        module: 'ACCOUNTING',
        action: AuditAction.ACCOUNT_IMPORT_CONFIRMED,
        entityType: 'AccountImportBatch',
        entityId: batch.id,
        description: 'Importación del plan de cuentas confirmada',
        metadata: {
          batchId: batch.id,
          kind: 'CHART',
          mode: batch.mode,
          createdCount: created,
          updatedCount: updated,
        },
        ipAddress: input.ipAddress,
        client: tx,
      });
      return { createdCount: created, updatedCount: updated };
    });
  }

  private async validateImport(
    client: Prisma.TransactionClient | PrismaService,
    file: Buffer,
    mode: ImportMode,
  ): Promise<{ rows: ImportRow[]; errors: ImportRowError[] }> {
    const parsed = await parseAccountingXlsx(file, HEADERS);
    const errors: ImportRowError[] = [];
    const rows: ImportRow[] = [];
    for (const p of parsed) {
      const fail = (field: string, code: string, message: string): void => {
        errors.push({ row: p.row, field, code, message });
      };
      const c = p.cells;
      const code = c['Código'].toUpperCase();
      const type = enumOrNull<AccountType>(
        c['Tipo'],
        Object.values(AccountType),
      );
      if (!CODE_RE.test(code)) {
        fail(
          'Código',
          'INVALID_CODE',
          'Código inválido (1-20 caracteres: letras, números, . _ -)',
        );
        continue;
      }
      if (c['Nombre'] === '' || c['Nombre'].length > 150) {
        fail(
          'Nombre',
          'INVALID_NAME',
          'Nombre obligatorio de hasta 150 caracteres',
        );
        continue;
      }
      if (!type.ok || type.value === null) {
        fail('Tipo', 'INVALID_TYPE', 'Tipo inválido u omitido');
        continue;
      }
      const nature = enumOrNull<'DEBIT' | 'CREDIT'>(c['Naturaleza'], [
        'DEBIT',
        'CREDIT',
      ]);
      const section = enumOrNull<AccountStatementSection>(
        c['Sección'],
        Object.values(AccountStatementSection),
      );
      const flow = enumOrNull<AccountCashFlowCategory>(
        c['Flujo'],
        Object.values(AccountCashFlowCategory),
      );
      const postable = parseBool(c['Postable']);
      if (!nature.ok) {
        fail('Naturaleza', 'INVALID_NATURE', 'Use DEBIT o CREDIT');
        continue;
      }
      if (!section.ok) {
        fail('Sección', 'INVALID_SECTION', 'Sección inválida');
        continue;
      }
      if (!flow.ok) {
        fail('Flujo', 'INVALID_CASH_FLOW', 'Categoría de flujo inválida');
        continue;
      }
      if (postable === null) {
        fail('Postable', 'INVALID_POSTABLE', 'Use SI o NO');
        continue;
      }
      if (postable && section.value === null) {
        fail(
          'Sección',
          'STATEMENT_SECTION_REQUIRED',
          'Una cuenta postable exige Sección (use NONE si no corresponde a un estado financiero)',
        );
        continue;
      }
      const problems = classificationProblems({
        type: type.value,
        section: section.value,
        cashFlowCategory: flow.value,
      });
      if (problems.length > 0) {
        fail(problems[0].field, problems[0].code, problems[0].message);
        continue;
      }
      rows.push({
        row: p.row,
        code,
        name: c['Nombre'],
        parentCode:
          c['Código padre'] === '' ? null : c['Código padre'].toUpperCase(),
        type: type.value,
        normalBalance: nature.value ?? accountNormalBalance(type.value),
        section: section.value,
        cashFlow: flow.value,
        postable,
        action: 'CREATE',
      });
    }
    if (errors.length > 0) {
      return { rows, errors };
    }
    return this.validateRows(client, rows, mode);
  }

  /** Reglas contra el estado actual (duplicados, padre, jerarquía, historial). */
  private async validateRows(
    client: Prisma.TransactionClient | PrismaService,
    rows: ImportRow[],
    mode: ImportMode,
  ): Promise<{ rows: ImportRow[]; errors: ImportRowError[] }> {
    const errors: ImportRowError[] = [];
    const existing = await client.account.findMany({
      select: {
        id: true,
        code: true,
        name: true,
        type: true,
        isPostable: true,
      },
    });
    const byCode = new Map(existing.map((a) => [a.code, a]));
    const fileCodes = new Map<string, ImportRow>();
    for (const r of rows) {
      if (fileCodes.has(r.code)) {
        errors.push({
          row: r.row,
          field: 'Código',
          code: 'DUPLICATE_IN_FILE',
          message: `El código ${r.code} está repetido en el archivo`,
        });
      }
      fileCodes.set(r.code, r);
    }
    const levelOf = (code: string, seen = new Set<string>()): number => {
      if (seen.has(code)) {
        return MAX_LEVEL + 1;
      }
      seen.add(code);
      const fileRow = fileCodes.get(code);
      const parentCode = fileRow !== undefined ? fileRow.parentCode : null;
      if (parentCode === null) {
        return 1;
      }
      return 1 + levelOf(parentCode, seen);
    };
    const out: ImportRow[] = [];
    for (const r of rows) {
      const found = byCode.get(r.code);
      if (r.parentCode !== null) {
        const parentFile = fileCodes.get(r.parentCode);
        const parentExisting = byCode.get(r.parentCode);
        if (parentFile === undefined && parentExisting === undefined) {
          errors.push({
            row: r.row,
            field: 'Código padre',
            code: 'PARENT_NOT_FOUND',
            message: `El padre ${r.parentCode} no existe`,
          });
          continue;
        }
        const parentPostable =
          parentFile?.postable ?? parentExisting?.isPostable ?? false;
        if (parentPostable) {
          errors.push({
            row: r.row,
            field: 'Código padre',
            code: 'PARENT_POSTABLE',
            message: `El padre ${r.parentCode} es postable; una cuenta agrupadora no puede recibir movimientos`,
          });
          continue;
        }
      }
      if (levelOf(r.code) > MAX_LEVEL) {
        errors.push({
          row: r.row,
          field: 'Código padre',
          code: 'MAX_LEVEL_EXCEEDED',
          message: 'Jerarquía demasiado profunda o con ciclo',
        });
        continue;
      }
      if (found === undefined) {
        out.push({ ...r, action: 'CREATE' });
        continue;
      }
      if (mode === 'CREATE_ONLY') {
        out.push({ ...r, action: 'SKIP' });
        continue;
      }
      const used = await client.accountingEntryLine.findFirst({
        where: { accountId: found.id },
        select: { id: true },
      });
      if (used !== null) {
        out.push({ ...r, action: 'SKIP' });
      } else if (found.type !== r.type) {
        errors.push({
          row: r.row,
          field: 'Tipo',
          code: 'TYPE_CHANGE_NOT_ALLOWED',
          message: `No se cambia el tipo de la cuenta existente ${r.code}`,
        });
      } else {
        out.push({ ...r, action: 'UPDATE' });
      }
    }
    return { rows: out, errors };
  }
}
