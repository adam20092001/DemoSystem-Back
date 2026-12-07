import { Injectable, NotFoundException } from '@nestjs/common';
import { AccountType, Prisma, RoleName } from '@prisma/client';
import ExcelJS from 'exceljs';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { isValidDateOnly } from '../common/date/business-date';
import {
  FieldBadRequestException,
  FieldValidationException,
} from '../common/errors/error-contract';
import { describeCellValue, readMoneyCell } from '../common/excel/money-cell';
import { PrismaService } from '../database/prisma.service';
import { AccountingEngine } from './accounting.engine';
import {
  ACCOUNTING_IMPORT_BATCH_TTL_MS,
  ImportRowError,
  parseAccountingXlsx,
  ParsedImportRow,
  sha256Hex,
} from './accounting-import.utils';
import { AccountingBusinessConflictException } from './accounting-errors';
import {
  assertCanManageAccounting,
  assertCanReadAccounting,
} from './accounting-roles';

const HEADERS = ['Código de cuenta', 'Debe', 'Haber'] as const;
const ZERO = new Prisma.Decimal(0);
/**
 * Versión del lector de importes. Un lote generado con otra versión (o sin
 * ella) no puede confirmarse: pudo interpretar `1,50` como `150.00`.
 */
export const OPENING_PARSER_VERSION = 2;
const RESULT_TYPES: readonly AccountType[] = [
  AccountType.REVENUE,
  AccountType.CONTRA_REVENUE,
  AccountType.EXPENSE,
  AccountType.COST,
];

export interface OpeningPreviewRow {
  accountId: string;
  accountCode: string;
  accountName: string;
  debit: string;
  credit: string;
}

export interface OpeningPreview {
  valid: boolean;
  batchId: string | null;
  expiresAt: string | null;
  ledgerStartDate: string;
  openingDate: string;
  totalDebit: string;
  totalCredit: string;
  rows: OpeningPreviewRow[];
  errors: ImportRowError[];
}

function addDays(dateOnly: string, days: number): string {
  const d = new Date(`${dateOnly}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * R6 (D2): saldos iniciales. Un ÚNICO asiento OPENING vigente incorpora a la
 * empresa al libro continuo (no hay asientos anuales de arrastre). Flujo
 * preview -> confirm con lote vigente 30 minutos; se contabiliza por el
 * mismo AccountingEngine que el resto de asientos manuales.
 */
@Injectable()
export class OpeningBalancesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly engine: AccountingEngine,
  ) {}

  async buildTemplate(): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Saldos iniciales');
    sheet.columns = HEADERS.map((h) => ({ header: h, key: h, width: 24 }));
    sheet.getRow(1).font = { bold: true };
    sheet.getColumn(HEADERS[0]).numFmt = '@';
    sheet.getColumn(HEADERS[1]).numFmt = '0.00';
    sheet.getColumn(HEADERS[2]).numFmt = '0.00';
    const help = workbook.addWorksheet('Instrucciones');
    [
      'Una fila por cuenta postable. Use el código vigente del plan de cuentas.',
      'Importe en Debe o en Haber (nunca ambos). Deje vacía o en 0 la otra columna.',
      'Escriba los importes como celdas numéricas. Se lee el valor guardado en la celda, no su formato visual.',
      'Si un importe va como texto, use solo dígitos y punto decimal: 1500.50. No se admiten comas, separadores de miles, espacios ni símbolos de moneda (1,50 y 1,500.00 se rechazan).',
      'Máximo 2 decimales (no se redondea), sin negativos, hasta 999999999999.99.',
      'No se admiten fórmulas, errores de Excel (#N/A, #REF!), fechas ni valores lógicos.',
      'El total Debe debe ser igual al total Haber.',
      'Por defecto solo cuentas de balance (activo, pasivo, patrimonio). Las cuentas de resultado solo se admiten si declara arranque a mitad de año.',
      'La fecha del asiento es el día anterior al inicio del libro.',
      'Si una fila tiene errores, el archivo completo no puede confirmarse.',
    ].forEach((line) => help.addRow([line]));
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  async preview(input: {
    file: Buffer;
    ledgerStartDate: string;
    declarePartialYear: boolean;
    requesterRole: RoleName;
    actorUserId: string;
  }): Promise<OpeningPreview> {
    assertCanManageAccounting(input.requesterRole);
    if (!isValidDateOnly(input.ledgerStartDate)) {
      throw new FieldBadRequestException({
        message: 'ledgerStartDate debe ser una fecha YYYY-MM-DD válida',
        code: 'INVALID_DATE',
        field: 'ledgerStartDate',
        type: 'FORMAT',
      });
    }
    const openingDate = addDays(input.ledgerStartDate, -1);
    const parsed = await parseAccountingXlsx(input.file, HEADERS, {
      keepRawValues: true,
    });
    const errors: ImportRowError[] = [];

    await this.assertNoActiveOpening(this.prisma);

    const codes = Array.from(
      new Set(parsed.map((r) => r.cells[HEADERS[0]].toUpperCase())),
    );
    const accounts = await this.prisma.account.findMany({
      where: { code: { in: codes } },
      select: {
        id: true,
        code: true,
        name: true,
        type: true,
        isPostable: true,
        status: true,
      },
    });
    const byCode = new Map(accounts.map((a) => [a.code, a]));
    const seen = new Set<string>();
    const rows: OpeningPreviewRow[] = [];
    let totalDebit = ZERO;
    let totalCredit = ZERO;

    for (const parsedRow of parsed) {
      const code = parsedRow.cells[HEADERS[0]].toUpperCase();
      const push = (
        field: string,
        errCode: string,
        message: string,
        detail?: { cell: string; received: string },
      ): void => {
        errors.push({
          row: parsedRow.row,
          field,
          code: errCode,
          message,
          ...detail,
        });
      };
      // Importes primero: se informan aunque la cuenta también tenga error.
      const debit = this.readAmount(parsedRow, HEADERS[1], push);
      const credit = this.readAmount(parsedRow, HEADERS[2], push);
      const codeDetail = {
        cell: parsedRow.addresses[HEADERS[0]],
        received: code,
      };
      if (code === '') {
        push(
          'Código de cuenta',
          'REQUIRED',
          `Celda ${codeDetail.cell}: falta el código de cuenta`,
          codeDetail,
        );
        continue;
      }
      const account = byCode.get(code);
      if (account === undefined) {
        push(
          'Código de cuenta',
          'ACCOUNT_NOT_FOUND',
          `La cuenta ${code} no existe`,
          codeDetail,
        );
        continue;
      }
      if (seen.has(code)) {
        push(
          'Código de cuenta',
          'DUPLICATE_ACCOUNT',
          `La cuenta ${code} está repetida`,
          codeDetail,
        );
        continue;
      }
      seen.add(code);
      if (!account.isPostable || account.status !== 'ACTIVE') {
        push(
          'Código de cuenta',
          'ACCOUNT_NOT_POSTABLE',
          `La cuenta ${code} debe estar activa y ser postable`,
          codeDetail,
        );
        continue;
      }
      if (RESULT_TYPES.includes(account.type) && !input.declarePartialYear) {
        push(
          'Código de cuenta',
          'RESULT_ACCOUNT_NOT_ALLOWED',
          `La cuenta de resultado ${code} solo se admite declarando arranque a mitad de año`,
          codeDetail,
        );
        continue;
      }
      if (debit === null || credit === null) {
        continue;
      }
      const d = debit;
      const c = credit;
      if ((d.isZero() && c.isZero()) || (!d.isZero() && !c.isZero())) {
        push(
          'Debe',
          'ONE_SIDE_REQUIRED',
          'Cada fila debe tener importe en Debe o en Haber, no en ambos ni en ninguno',
          {
            cell: parsedRow.addresses[HEADERS[1]],
            received: parsedRow.cells[HEADERS[1]],
          },
        );
        continue;
      }
      totalDebit = totalDebit.plus(d);
      totalCredit = totalCredit.plus(c);
      rows.push({
        accountId: account.id,
        accountCode: account.code,
        accountName: account.name,
        debit: d.toFixed(2),
        credit: c.toFixed(2),
      });
    }

    if (rows.length < 2 && errors.length === 0) {
      errors.push({
        row: 0,
        field: 'file',
        code: 'TOO_FEW_ROWS',
        message: 'Se requieren al menos 2 cuentas',
      });
    }
    if (!totalDebit.equals(totalCredit)) {
      errors.push({
        row: 0,
        field: 'file',
        code: 'UNBALANCED',
        message: `El total Debe (${totalDebit.toFixed(2)}) no iguala al total Haber (${totalCredit.toFixed(2)})`,
      });
    }

    const valid = errors.length === 0;
    let batchId: string | null = null;
    let expiresAt: Date | null = null;
    if (valid) {
      expiresAt = new Date(Date.now() + ACCOUNTING_IMPORT_BATCH_TTL_MS);
      const batch = await this.prisma.accountImportBatch.create({
        data: {
          kind: 'OPENING',
          mode: input.declarePartialYear
            ? 'PARTIAL_YEAR'
            : 'BALANCE_SHEET_ONLY',
          sha256: sha256Hex(input.file),
          rows: rows as unknown as Prisma.InputJsonValue,
          summary: {
            ledgerStartDate: input.ledgerStartDate,
            openingDate,
            totalDebit: totalDebit.toFixed(2),
            totalCredit: totalCredit.toFixed(2),
            parserVersion: OPENING_PARSER_VERSION,
          },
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
      ledgerStartDate: input.ledgerStartDate,
      openingDate,
      totalDebit: totalDebit.toFixed(2),
      totalCredit: totalCredit.toFixed(2),
      rows,
      errors,
    };
  }

  /** Contabiliza el lote validado: todo o nada, una sola vez. */
  async confirm(input: {
    batchId: string;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<{ entryId: string; draftId: string; openingDate: string }> {
    assertCanManageAccounting(input.requesterRole);

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('r6_opening_balances'))`;
      const batch = await tx.accountImportBatch.findUnique({
        where: { id: input.batchId },
      });
      if (batch === null || batch.kind !== 'OPENING') {
        throw new NotFoundException('Lote de saldos iniciales no encontrado');
      }
      if (batch.status !== 'PENDING') {
        throw new AccountingBusinessConflictException(
          'El lote ya fue confirmado o expiró.',
          'IMPORT_BATCH_EXPIRED',
        );
      }
      if (batch.expiresAt.getTime() < Date.now()) {
        await tx.accountImportBatch.update({
          where: { id: batch.id },
          data: { status: 'EXPIRED' },
        });
        throw new AccountingBusinessConflictException(
          'El lote expiró; vuelva a generar la vista previa.',
          'IMPORT_BATCH_EXPIRED',
        );
      }
      const version = (batch.summary as { parserVersion?: number } | null)
        ?.parserVersion;
      if (version !== OPENING_PARSER_VERSION) {
        throw new AccountingBusinessConflictException(
          'La vista previa se generó con una versión anterior del lector de importes; vuelva a generarla.',
          'IMPORT_BATCH_EXPIRED',
        );
      }
      await this.assertNoActiveOpening(tx);

      const rows = batch.rows as unknown as OpeningPreviewRow[];
      const summary = batch.summary as unknown as {
        ledgerStartDate: string;
        openingDate: string;
      };
      const openingYear = Number(summary.openingDate.slice(0, 4));
      const openingMonth = Number(summary.openingDate.slice(5, 7));

      // Revalida cuentas contra el estado actual (pudo cambiar tras el preview).
      const current = await tx.account.findMany({
        where: { id: { in: rows.map((r) => r.accountId) } },
        select: { id: true, isPostable: true, status: true },
      });
      const okIds = new Set(
        current
          .filter((a) => a.isPostable && a.status === 'ACTIVE')
          .map((a) => a.id),
      );
      const stale = rows.filter((r) => !okIds.has(r.accountId));
      if (stale.length > 0) {
        throw new FieldValidationException(
          ['Hay cuentas que ya no son válidas; genere una nueva vista previa'],
          stale.map((r) => ({
            field: r.accountCode,
            code: 'ACCOUNT_NOT_POSTABLE',
            type: 'BUSINESS' as const,
            message: `La cuenta ${r.accountCode} ya no está activa o no es postable`,
          })),
        );
      }

      // Ejercicio y periodo de la fecha de apertura (explícitos; ONBOARDING si no existen).
      let fiscalYear = await tx.fiscalYear.findUnique({
        where: { year: openingYear },
        select: { id: true, status: true },
      });
      if (fiscalYear === null) {
        fiscalYear = await tx.fiscalYear.create({
          data: {
            year: openingYear,
            origin: 'ONBOARDING',
            ledgerStartDate: new Date(`${summary.ledgerStartDate}T00:00:00Z`),
          },
          select: { id: true, status: true },
        });
      } else {
        if (fiscalYear.status === 'CLOSED') {
          throw new AccountingBusinessConflictException(
            `El ejercicio ${openingYear} está cerrado; no se pueden incorporar saldos iniciales.`,
            'FISCAL_YEAR_CLOSED',
          );
        }
        await tx.fiscalYear.update({
          where: { id: fiscalYear.id },
          data: {
            ledgerStartDate: new Date(`${summary.ledgerStartDate}T00:00:00Z`),
          },
        });
      }
      const period = await tx.accountingPeriod.findUnique({
        where: { year_month: { year: openingYear, month: openingMonth } },
        select: { id: true, status: true },
      });
      if (period === null) {
        await tx.accountingPeriod.create({
          data: {
            year: openingYear,
            month: openingMonth,
            fiscalYearId: fiscalYear.id,
          },
        });
      }

      const draft = await tx.manualJournalDraft.create({
        data: {
          accountingDate: new Date(`${summary.openingDate}T00:00:00Z`),
          description: `Asiento de apertura - saldos iniciales al ${summary.openingDate}`,
          entryKind: 'OPENING',
          createdByUserId: input.actorUserId,
          lines: {
            create: rows.map((r) => ({
              accountId: r.accountId,
              debitAmount: new Prisma.Decimal(r.debit),
              creditAmount: new Prisma.Decimal(r.credit),
            })),
          },
        },
        select: { id: true },
      });
      const posted = await this.engine.postManualEntry(tx, {
        entryKind: 'OPENING',
        draftId: draft.id,
        description: `Asiento de apertura - saldos iniciales al ${summary.openingDate}`,
        accountingDateOnly: summary.openingDate,
        lines: rows.map((r) => ({
          accountId: r.accountId,
          debitAmount: new Prisma.Decimal(r.debit),
          creditAmount: new Prisma.Decimal(r.credit),
        })),
        actorUserId: input.actorUserId,
        ipAddress: input.ipAddress,
      });
      await tx.manualJournalDraft.update({
        where: { id: draft.id },
        data: { status: 'POSTED', postedEntryId: posted.id },
      });
      await tx.fiscalYear.update({
        where: { id: fiscalYear.id },
        data: { openingEntryId: posted.id },
      });
      await tx.accountImportBatch.update({
        where: { id: batch.id },
        data: { status: 'CONFIRMED' },
      });

      await this.auditService.record({
        userId: input.actorUserId,
        module: 'ACCOUNTING',
        action: AuditAction.OPENING_ENTRY_POSTED,
        entityType: 'AccountingEntry',
        entityId: posted.id,
        description: 'Asiento de apertura contabilizado',
        metadata: {
          draftId: draft.id,
          entryId: posted.id,
          accountingDate: summary.openingDate,
        },
        ipAddress: input.ipAddress,
        client: tx,
      });
      return {
        entryId: posted.id,
        draftId: draft.id,
        openingDate: summary.openingDate,
      };
    });
  }

  async getStatus(requesterRole: RoleName): Promise<{
    hasOpening: boolean;
    entryId: string | null;
    draftId: string | null;
    openingDate: string | null;
    canRevert: boolean;
  }> {
    assertCanReadAccounting(requesterRole);
    const active = await this.findActiveOpening(this.prisma);
    if (active === null) {
      return {
        hasOpening: false,
        entryId: null,
        draftId: null,
        openingDate: null,
        canRevert: false,
      };
    }
    return {
      hasOpening: true,
      entryId: active.id,
      draftId: active.sourceId,
      openingDate: active.accountingDate.toISOString().slice(0, 10),
      canRevert: await this.isRevertible(this.prisma, active.accountingDate),
    };
  }

  /** Revierte la apertura solo antes del primer cierre. */
  async revert(input: {
    reason: string;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<{ reversalEntryId: string }> {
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
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('r6_opening_balances'))`;
      const active = await this.findActiveOpening(tx);
      if (active === null) {
        throw new NotFoundException('No existe un asiento de apertura vigente');
      }
      if (!(await this.isRevertible(tx, active.accountingDate))) {
        throw new AccountingBusinessConflictException(
          'La apertura solo puede revertirse antes del primer cierre contable.',
          'OPENING_NOT_REVERTIBLE',
        );
      }
      const openingDate = active.accountingDate.toISOString().slice(0, 10);
      const reversal = await this.engine.reverseOriginalForSource(tx, {
        sourceType: 'OPENING',
        sourceId: active.sourceId,
        sourceNumber: '',
        postedAt: new Date(),
        actorUserId: input.actorUserId,
        ipAddress: input.ipAddress,
        accountingDateOnly: openingDate,
      });
      await tx.fiscalYear.updateMany({
        where: { openingEntryId: active.id },
        data: { openingEntryId: null },
      });
      await this.auditService.record({
        userId: input.actorUserId,
        module: 'ACCOUNTING',
        action: AuditAction.OPENING_ENTRY_POSTED,
        entityType: 'AccountingEntry',
        entityId: reversal.id,
        description: 'Asiento de apertura revertido',
        metadata: { entryId: reversal.id, accountingDate: openingDate },
        ipAddress: input.ipAddress,
        client: tx,
      });
      return { reversalEntryId: reversal.id };
    });
  }

  // ------------------------------------------------------------------

  /** Importe de una celda; null (y error informado) si no es válido. */
  private readAmount(
    row: ParsedImportRow,
    header: (typeof HEADERS)[number],
    push: (
      field: string,
      code: string,
      message: string,
      detail: { cell: string; received: string },
    ) => void,
  ): Prisma.Decimal | null {
    const result = readMoneyCell(row.raw[header]);
    if (result.kind === 'EMPTY') return ZERO;
    if (result.kind === 'AMOUNT') return result.amount;
    const cell = row.addresses[header];
    push(
      header,
      result.code,
      `Celda ${cell} (${header}), valor "${describeCellValue(row.raw[header])}": ${result.reason}`,
      { cell, received: result.received },
    );
    return null;
  }

  private async findActiveOpening(
    client: Pick<Prisma.TransactionClient, 'accountingEntry'>,
  ): Promise<{ id: string; sourceId: string; accountingDate: Date } | null> {
    return client.accountingEntry.findFirst({
      where: {
        entryKind: 'OPENING',
        eventType: 'ORIGINAL',
        reversedByEntry: null,
      },
      select: { id: true, sourceId: true, accountingDate: true },
    });
  }

  private async assertNoActiveOpening(
    client: Pick<Prisma.TransactionClient, 'accountingEntry'>,
  ): Promise<void> {
    if ((await this.findActiveOpening(client)) !== null) {
      throw new AccountingBusinessConflictException(
        'Ya existe un asiento de apertura vigente; los saldos iniciales se incorporan una sola vez.',
        'OPENING_ALREADY_EXISTS',
      );
    }
  }

  private async isRevertible(
    client: Pick<Prisma.TransactionClient, 'fiscalYear' | 'accountingPeriod'>,
    openingDate: Date,
  ): Promise<boolean> {
    const closedYears = await client.fiscalYear.count({
      where: { status: 'CLOSED' },
    });
    if (closedYears > 0) {
      return false;
    }
    const y = openingDate.getUTCFullYear();
    const m = openingDate.getUTCMonth() + 1;
    const closedPeriods = await client.accountingPeriod.count({
      where: {
        status: 'CLOSED',
        OR: [{ year: { gt: y } }, { year: y, month: { gte: m } }],
      },
    });
    return closedPeriods === 0;
  }
}
