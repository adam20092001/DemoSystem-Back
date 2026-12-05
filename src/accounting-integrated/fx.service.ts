import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountingSourceType,
  AccountingSystemKey,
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
  ZERO,
} from './common';
import { TREASURY_LEDGER_SQL } from './treasury.sql';
import type { Actor } from './valuation-admin.service';

interface RevalItem {
  itemKind: 'FINANCIAL_ACCOUNT' | 'SUPPLIER_INVOICE' | 'SUPPLIER_ADVANCE';
  itemId: string;
  label: string;
  accountId: string;
  currencyCode: string;
  foreignBalance: Prisma.Decimal;
  carryingBase: Prisma.Decimal;
  closingRate: Prisma.Decimal;
  revaluedBase: Prisma.Decimal;
  difference: Prisma.Decimal;
  /** +1: activo (el aumento es débito); -1: pasivo (el aumento es crédito). */
  nature: 1 | -1;
}

function lastDayOf(year: number, month: number): string {
  const d = new Date(Date.UTC(year, month, 0));
  return d.toISOString().slice(0, 10);
}

/**
 * R7 (F): tipos de cambio por fecha (inmutables una vez usados) y revaluación de partidas monetarias
 * en moneda extranjera al cierre. La diferencia NO REALIZADA se reconoce en un asiento propio
 * (FX_REVALUATION) con reversión explícita al inicio del periodo siguiente; nunca modifica el tipo de
 * cambio ni los importes originales de los documentos.
 */
@Injectable()
export class FxService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingEngine,
    private readonly audit: AuditService,
  ) {}

  async listRates(role: RoleName, currencyCode?: string): Promise<unknown[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar tipos de cambio');
    const rows = await this.prisma.exchangeRate.findMany({
      where: currencyCode ? { currencyCode: currencyCode.toUpperCase() } : {},
      orderBy: { rateDate: 'desc' },
      take: 400,
    });
    return rows.map((r) => ({
      id: r.id,
      date: r.rateDate.toISOString().slice(0, 10),
      currencyCode: r.currencyCode,
      rate: r.rate.toFixed(8),
      source: r.source,
    }));
  }

  async saveRate(
    input: { rateDate: string; currencyCode: string; rate: string },
    actor: Actor,
  ): Promise<unknown> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'registrar tipos de cambio');
    if (!isValidDateOnly(input.rateDate))
      throw new BadRequestException('Fecha inválida');
    const rate = dec(input.rate);
    if (rate.lessThanOrEqualTo(0))
      throw new BadRequestException('El tipo de cambio debe ser positivo');
    const company = await this.prisma.companySettings.findFirstOrThrow({
      select: { currencyCode: true },
    });
    const code = input.currencyCode.toUpperCase();
    if (code === company.currencyCode)
      throw new BadRequestException(
        'La moneda funcional no lleva tipo de cambio',
      );
    const date = new Date(`${input.rateDate}T00:00:00.000Z`);
    const existing = await this.prisma.exchangeRate.findUnique({
      where: { rateDate_currencyCode: { rateDate: date, currencyCode: code } },
    });
    if (existing !== null) {
      const used = await this.prisma.fxRevaluationRun.count({
        where: { valuationDate: date },
      });
      if (used > 0)
        throw businessConflict(
          'El tipo de cambio de esa fecha ya fue usado en una revaluación',
          'EXCHANGE_RATE_IN_USE',
        );
    }
    const row = await this.prisma.exchangeRate.upsert({
      where: { rateDate_currencyCode: { rateDate: date, currencyCode: code } },
      update: { rate },
      create: {
        rateDate: date,
        currencyCode: code,
        rate,
        createdByUserId: actor.id,
      },
    });
    await this.audit.record({
      userId: actor.id,
      module: 'ACCOUNTING',
      action: AuditAction.EXCHANGE_RATE_RECORDED,
      entityType: 'ExchangeRate',
      entityId: row.id,
      description: `Tipo de cambio ${code} ${input.rateDate} registrado`,
      metadata: { documentId: row.id, kind: code },
      ipAddress: actor.ip,
    });
    return { id: row.id };
  }

  private async items(
    tx: Prisma.TransactionClient | PrismaService,
    valuationDate: string,
    currencyCode: string,
    rate: Prisma.Decimal,
  ): Promise<RevalItem[]> {
    const out: RevalItem[] = [];
    // 1) Cuentas financieras en moneda extranjera.
    const accounts = await tx.financialAccount.findMany({
      where: { currencyCode },
    });
    for (const a of accounts) {
      const rows = await tx.$queryRawUnsafe<
        { amount: Prisma.Decimal | null; base: Prisma.Decimal | null }[]
      >(
        `SELECT COALESCE(SUM(amount),0) AS amount, COALESCE(SUM(base),0) AS base FROM (${TREASURY_LEDGER_SQL}) l WHERE fa_id = $1::uuid AND day <= $2::date`,
        a.id,
        valuationDate,
      );
      const foreign = dec(rows[0].amount ?? 0);
      const carrying = dec(rows[0].base ?? 0);
      if (foreign.isZero() && carrying.isZero()) continue;
      const revalued = round2(foreign.mul(rate));
      out.push({
        itemKind: 'FINANCIAL_ACCOUNT',
        itemId: a.id,
        label: `${a.code} · ${a.name}`,
        accountId: a.accountId,
        currencyCode,
        foreignBalance: foreign,
        carryingBase: carrying,
        closingRate: rate,
        revaluedBase: revalued,
        difference: revalued.minus(carrying),
        nature: 1,
      });
    }
    // 2) Facturas de proveedor en moneda extranjera pendientes.
    const invoices = await tx.purchaseInvoice.findMany({
      where: {
        status: 'CONFIRMED',
        currencyCode,
        issueDate: { lte: new Date(`${valuationDate}T00:00:00.000Z`) },
      },
      select: {
        id: true,
        documentSeries: true,
        documentNumber: true,
        totalAmount: true,
        totalAmountOriginal: true,
        postedEntryId: true,
      },
    });
    for (const i of invoices) {
      const paid = await tx.supplierPaymentAllocation.aggregate({
        where: {
          purchaseInvoiceId: i.id,
          supplierPayment: {
            status: 'ACTIVE',
            paymentDate: { lte: new Date(`${valuationDate}T00:00:00.000Z`) },
          },
        },
        _sum: { amount: true, carryingBaseAmount: true },
      });
      const foreign = i.totalAmountOriginal.minus(dec(paid._sum.amount ?? 0));
      const carrying = i.totalAmount.minus(
        dec(paid._sum.carryingBaseAmount ?? 0),
      );
      if (foreign.isZero()) continue;
      const line = await tx.accountingEntryLine.findFirst({
        where: { entryId: i.postedEntryId as string, creditAmount: { gt: 0 } },
        select: { accountId: true },
      });
      if (line === null) continue;
      const revalued = round2(foreign.mul(rate));
      out.push({
        itemKind: 'SUPPLIER_INVOICE',
        itemId: i.id,
        label: `Factura ${i.documentSeries ?? ''}-${i.documentNumber}`,
        accountId: line.accountId,
        currencyCode,
        foreignBalance: foreign,
        carryingBase: carrying,
        closingRate: rate,
        revaluedBase: revalued,
        difference: revalued.minus(carrying),
        nature: -1,
      });
    }
    // 3) Anticipos a proveedores en moneda extranjera con saldo.
    const advances = await tx.supplierAdvance.findMany({
      where: {
        status: 'CONFIRMED',
        currencyCode,
        paidAt: { lte: new Date(`${valuationDate}T00:00:00.000Z`) },
      },
    });
    const advAccount = await tx.account.findFirst({
      where: { systemKey: AccountingSystemKey.SUPPLIER_ADVANCES },
      select: { id: true },
    });
    for (const a of advances) {
      if (advAccount === null) break;
      const [applied, refunded] = await Promise.all([
        tx.supplierPayment.aggregate({
          where: { supplierAdvanceId: a.id, status: 'ACTIVE' },
          _sum: { amount: true },
        }),
        tx.supplierAdvanceRefund.aggregate({
          where: { advanceId: a.id },
          _sum: { amount: true },
        }),
      ]);
      const foreign = a.amount
        .minus(dec(applied._sum.amount ?? 0))
        .minus(dec(refunded._sum.amount ?? 0));
      if (foreign.isZero()) continue;
      const carrying = round2(foreign.mul(a.exchangeRate));
      const revalued = round2(foreign.mul(rate));
      out.push({
        itemKind: 'SUPPLIER_ADVANCE',
        itemId: a.id,
        label: `Anticipo ${a.number}`,
        accountId: advAccount.id,
        currencyCode,
        foreignBalance: foreign,
        carryingBase: carrying,
        closingRate: rate,
        revaluedBase: revalued,
        difference: revalued.minus(carrying),
        nature: 1,
      });
    }
    return out;
  }

  private async period(
    periodId: string,
  ): Promise<{ id: string; year: number; month: number; status: string }> {
    const p = await this.prisma.accountingPeriod.findUnique({
      where: { id: periodId },
      select: { id: true, year: true, month: true, status: true },
    });
    if (p === null) throw new NotFoundException('Periodo no encontrado');
    return p;
  }

  async preview(
    periodId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar la revaluación');
    const p = await this.period(periodId);
    const valuationDate = lastDayOf(p.year, p.month);
    const company = await this.prisma.companySettings.findFirstOrThrow({
      select: { currencyCode: true },
    });
    const rates = await this.prisma.exchangeRate.findMany({
      where: { rateDate: new Date(`${valuationDate}T00:00:00.000Z`) },
    });
    const missing: string[] = [];
    const lines: Record<string, unknown>[] = [];
    let net = ZERO;
    const foreign = await this.prisma.$queryRaw<{ c: string }[]>(Prisma.sql`
      SELECT DISTINCT currency_code AS c FROM financial_accounts WHERE currency_code <> ${company.currencyCode}
      UNION SELECT DISTINCT currency_code FROM purchase_invoices WHERE currency_code <> ${company.currencyCode} AND status = 'CONFIRMED'
      UNION SELECT DISTINCT currency_code FROM supplier_advances WHERE currency_code <> ${company.currencyCode} AND status = 'CONFIRMED'`);
    for (const { c } of foreign) {
      const rate = rates.find((r) => r.currencyCode === c);
      const items = await this.items(
        this.prisma,
        valuationDate,
        c,
        rate?.rate ?? dec(1),
      );
      if (rate === undefined) {
        if (items.length > 0) missing.push(c);
        continue;
      }
      for (const i of items) {
        net = net.plus(i.difference.mul(i.nature));
        lines.push({
          itemKind: i.itemKind,
          itemId: i.itemId,
          label: i.label,
          currencyCode: c,
          foreignBalance: i.foreignBalance.toFixed(2),
          carryingBase: i.carryingBase.toFixed(2),
          closingRate: i.closingRate.toFixed(8),
          revaluedBase: i.revaluedBase.toFixed(2),
          difference: i.difference.toFixed(2),
        });
      }
    }
    return {
      periodId,
      valuationDate,
      lines,
      missingRates: missing,
      netEffectOnResult: net.neg().toFixed(2),
      canPost: missing.length === 0 && lines.length > 0 && p.status === 'OPEN',
    };
  }

  async post(periodId: string, actor: Actor): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'registrar la revaluación cambiaria',
    );
    const p = await this.period(periodId);
    if (p.status !== 'OPEN')
      throw businessConflict('El periodo está cerrado', 'PERIOD_CLOSED');
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('r7fx'))`,
      );
      const pending = await tx.fxRevaluationRun.findFirst({
        where: { status: 'POSTED' },
      });
      if (pending !== null)
        throw businessConflict(
          'Existe una revaluación vigente sin revertir; revierta la anterior antes de registrar otra',
          'FX_REVALUATION_PENDING_REVERSAL',
        );
      const valuationDate = lastDayOf(p.year, p.month);
      const company = await tx.companySettings.findFirstOrThrow({
        select: { currencyCode: true },
      });
      const foreign = await tx.$queryRaw<{ c: string }[]>(Prisma.sql`
        SELECT DISTINCT currency_code AS c FROM financial_accounts WHERE currency_code <> ${company.currencyCode}
        UNION SELECT DISTINCT currency_code FROM purchase_invoices WHERE currency_code <> ${company.currencyCode} AND status = 'CONFIRMED'
        UNION SELECT DISTINCT currency_code FROM supplier_advances WHERE currency_code <> ${company.currencyCode} AND status = 'CONFIRMED'`);
      const all: RevalItem[] = [];
      for (const { c } of foreign) {
        const rate = await tx.exchangeRate.findUnique({
          where: {
            rateDate_currencyCode: {
              rateDate: new Date(`${valuationDate}T00:00:00.000Z`),
              currencyCode: c,
            },
          },
        });
        const items = await this.items(
          tx,
          valuationDate,
          c,
          rate?.rate ?? dec(1),
        );
        if (rate === null && items.length > 0)
          throw businessConflict(
            `Falta el tipo de cambio de ${c} al ${valuationDate}`,
            'FX_RATE_MISSING',
          );
        all.push(...items);
      }
      const withDiff = all.filter((i) => !i.difference.isZero());
      if (withDiff.length === 0)
        throw businessConflict(
          'No hay diferencias por revaluar',
          'FX_NOTHING_TO_REVALUE',
        );
      const run = await tx.fxRevaluationRun.create({
        data: {
          periodId,
          valuationDate: new Date(`${valuationDate}T00:00:00.000Z`),
          netDifference: ZERO,
          createdByUserId: actor.id,
          lines: {
            create: all.map((i) => ({
              itemKind: i.itemKind,
              itemId: i.itemId,
              accountId: i.accountId,
              currencyCode: i.currencyCode,
              foreignBalance: i.foreignBalance,
              carryingBase: i.carryingBase,
              closingRate: i.closingRate,
              revaluedBase: i.revaluedBase,
              difference: i.difference,
            })),
          },
        },
        select: { id: true },
      });
      // Asiento: por cuenta, variación en términos de débito; contrapartida ganancia/pérdida no realizada.
      const byAccount = new Map<string, Prisma.Decimal>();
      for (const i of withDiff)
        byAccount.set(
          i.accountId,
          (byAccount.get(i.accountId) ?? ZERO).plus(i.difference.mul(i.nature)),
        );
      const lines: Parameters<AccountingEngine['postGeneric']>[1]['lines'] = [];
      let netDebit = ZERO;
      for (const [accountId, d] of byAccount.entries()) {
        if (d.isZero()) continue;
        netDebit = netDebit.plus(d);
        lines.push(
          d.greaterThan(0)
            ? { accountId, debitAmount: d, creditAmount: ZERO }
            : { accountId, debitAmount: ZERO, creditAmount: d.neg() },
        );
      }
      if (netDebit.greaterThan(0))
        lines.push({
          systemKey: AccountingSystemKey.FX_UNREALIZED_GAIN,
          debitAmount: ZERO,
          creditAmount: netDebit,
        });
      else if (netDebit.isNegative())
        lines.push({
          systemKey: AccountingSystemKey.FX_UNREALIZED_LOSS,
          debitAmount: netDebit.neg(),
          creditAmount: ZERO,
        });
      await this.accounting.postGeneric(tx, {
        sourceType: AccountingSourceType.FX_REVALUATION,
        sourceId: run.id,
        description: `Revaluación cambiaria al ${valuationDate}`,
        accountingDateOnly: valuationDate,
        actorUserId: actor.id,
        ipAddress: actor.ip,
        lines,
      });
      await tx.fxRevaluationRun.update({
        where: { id: run.id },
        data: { netDifference: netDebit },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'ACCOUNTING',
        action: AuditAction.FX_REVALUATION_POSTED,
        entityType: 'FxRevaluationRun',
        entityId: run.id,
        description: `Revaluación cambiaria ${valuationDate} registrada`,
        metadata: { documentId: run.id, periodId, count: withDiff.length },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        id: run.id,
        valuationDate,
        netDifference: netDebit.toFixed(2),
        items: withDiff.length,
      };
    });
  }

  async reverse(
    id: string,
    input: { accountingDate?: string },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'revertir la revaluación cambiaria',
    );
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ status: string }[]>(
        Prisma.sql`SELECT status::text FROM fx_revaluation_runs WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Revaluación no encontrada');
      if (lock[0].status !== 'POSTED')
        throw businessConflict(
          'La revaluación ya fue revertida',
          'FX_ALREADY_REVERSED',
        );
      const run = await tx.fxRevaluationRun.findUniqueOrThrow({
        where: { id },
        include: { period: true },
      });
      const next = new Date(Date.UTC(run.period.year, run.period.month, 1))
        .toISOString()
        .slice(0, 10);
      const date = input.accountingDate ?? next;
      if (
        !isValidDateOnly(date) ||
        date <= run.valuationDate.toISOString().slice(0, 10)
      )
        throw new BadRequestException(
          'La reversión debe fecharse después de la fecha de revaluación',
        );
      await this.accounting.reverseOriginalForSource(tx, {
        sourceType: AccountingSourceType.FX_REVALUATION,
        sourceId: id,
        sourceNumber: 'REVAL',
        postedAt: new Date(),
        accountingDateOnly: date,
        actorUserId: actor.id,
        ipAddress: actor.ip,
      });
      await tx.fxRevaluationRun.update({
        where: { id },
        data: { status: 'REVERSED', reversedAt: new Date() },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'ACCOUNTING',
        action: AuditAction.FX_REVALUATION_REVERSED,
        entityType: 'FxRevaluationRun',
        entityId: id,
        description: 'Revaluación cambiaria revertida',
        metadata: { documentId: id },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id, status: 'REVERSED', accountingDate: date };
    });
  }

  async listRuns(role: RoleName): Promise<unknown[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar revaluaciones');
    const rows = await this.prisma.fxRevaluationRun.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { period: { select: { year: true, month: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      period: `${r.period.year}-${String(r.period.month).padStart(2, '0')}`,
      valuationDate: r.valuationDate.toISOString().slice(0, 10),
      status: r.status,
      netDifference: r.netDifference.toFixed(2),
    }));
  }

  /** Saldos por moneda: cuentas financieras, cuentas por pagar y anticipos, con equivalente funcional a una fecha. */
  async balancesByCurrency(role: RoleName): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar saldos por moneda');
    const treasury = await this.prisma.$queryRawUnsafe<
      { currency: string; amount: Prisma.Decimal; base: Prisma.Decimal }[]
    >(
      `SELECT fa.currency_code AS currency, SUM(l.amount) AS amount, SUM(l.base) AS base FROM (${TREASURY_LEDGER_SQL}) l JOIN financial_accounts fa ON fa.id = l.fa_id GROUP BY 1 ORDER BY 1`,
    );
    const payables = await this.prisma.$queryRaw<
      { currency: string; foreign: Prisma.Decimal; base: Prisma.Decimal }[]
    >(Prisma.sql`
      SELECT i.currency_code AS currency, SUM(i.total_amount_original - COALESCE(a.amount,0)) AS foreign, SUM(i.total_amount - COALESCE(a.carrying,0)) AS base
      FROM purchase_invoices i
      LEFT JOIN (SELECT a.purchase_invoice_id, SUM(a.amount) AS amount, SUM(a.carrying_base_amount) AS carrying
                 FROM supplier_payment_allocations a JOIN supplier_payments p ON p.id = a.supplier_payment_id AND p.status = 'ACTIVE' GROUP BY 1) a ON a.purchase_invoice_id = i.id
      WHERE i.status = 'CONFIRMED' GROUP BY 1 ORDER BY 1`);
    return {
      treasury: treasury.map((r) => ({
        currency: r.currency,
        amount: dec(r.amount).toFixed(2),
        base: dec(r.base).toFixed(2),
      })),
      payables: payables.map((r) => ({
        currency: r.currency,
        amount: dec(r.foreign).toFixed(2),
        base: dec(r.base).toFixed(2),
      })),
    };
  }
}
