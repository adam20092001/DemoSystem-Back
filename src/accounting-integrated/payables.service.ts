import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountingSourceType,
  AccountingSystemKey,
  ExpenseNature,
  Prisma,
  RoleName,
} from '@prisma/client';
import { AccountingEngine } from '../accounting/accounting.engine';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import {
  endOfBusinessDayExclusiveUtc,
  isValidDateOnly,
} from '../common/date/business-date';
import { PrismaService } from '../database/prisma.service';
import { SupplierPaymentsService } from '../supplier-payments/supplier-payments.service';
import {
  assertRole,
  businessConflict,
  dec,
  nextDocumentNumber,
  R7_ACCOUNTING_WRITE,
  R7_PURCHASING_READ,
  R7_PURCHASING_WRITE,
  round2,
  todayLima,
  ZERO,
} from './common';
import { optionalDateParam } from './receivable-history';
import type { Actor } from './valuation-admin.service';

/**
 * R7 (B, H): cuentas por pagar integradas — condiciones de pago y cuotas, anticipos a proveedores
 * (aplicados mediante SupplierPaymentsService, sin duplicar su lógica de asignación y diferencia de
 * cambio), ajustes de compra internos (descuento recibido), categorías de gasto, pago inmediato,
 * estado de cuenta del proveedor y conciliación auxiliar↔mayor.
 */
@Injectable()
export class PayablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingEngine,
    private readonly supplierPayments: SupplierPaymentsService,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------ condiciones de pago
  async listTerms(role: RoleName): Promise<unknown[]> {
    assertRole(role, R7_PURCHASING_READ, 'consultar condiciones de pago');
    return this.prisma.paymentTerm.findMany({ orderBy: { days: 'asc' } });
  }

  async saveTerm(
    input: {
      id?: string;
      code: string;
      name: string;
      days: number;
      active?: boolean;
    },
    actor: Actor,
  ): Promise<unknown> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'administrar condiciones de pago',
    );
    if (input.days < 0 || input.days > 365)
      throw new BadRequestException('Los días deben estar entre 0 y 365');
    const data = {
      code: input.code.trim().toUpperCase(),
      name: input.name.trim(),
      days: input.days,
      active: input.active ?? true,
    };
    const row = input.id
      ? await this.prisma.paymentTerm.update({ where: { id: input.id }, data })
      : await this.prisma.paymentTerm.create({ data });
    await this.audit.record({
      userId: actor.id,
      module: 'PURCHASES',
      action: AuditAction.PAYMENT_TERM_CHANGED,
      entityType: 'PaymentTerm',
      entityId: row.id,
      description: `Condición de pago ${row.code} guardada`,
      metadata: { documentId: row.id, number: row.code },
      ipAddress: actor.ip,
    });
    return row;
  }

  // ------------------------------------------------------------------ categorías de gasto
  async listCategories(role: RoleName): Promise<unknown[]> {
    assertRole(role, R7_PURCHASING_READ, 'consultar categorías de gasto');
    const rows = await this.prisma.expenseCategory.findMany({
      orderBy: { code: 'asc' },
      include: { account: { select: { code: true, name: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      nature: r.nature,
      active: r.active,
      accountId: r.accountId,
      account: `${r.account.code} · ${r.account.name}`,
    }));
  }

  async saveCategory(
    input: {
      id?: string;
      code: string;
      name: string;
      nature: ExpenseNature;
      accountId: string;
      active?: boolean;
    },
    actor: Actor,
  ): Promise<unknown> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'administrar categorías de gasto',
    );
    const acct = await this.prisma.account.findUnique({
      where: { id: input.accountId },
      select: { type: true, status: true, isPostable: true },
    });
    if (
      acct === null ||
      acct.status !== 'ACTIVE' ||
      !acct.isPostable ||
      !['EXPENSE', 'COST'].includes(acct.type)
    )
      throw businessConflict(
        'La cuenta debe ser de gasto o costo, activa y de movimiento',
        'EXPENSE_ACCOUNT_INVALID',
      );
    const data = {
      code: input.code.trim().toUpperCase(),
      name: input.name.trim(),
      nature: input.nature,
      accountId: input.accountId,
      active: input.active ?? true,
    };
    const row = input.id
      ? await this.prisma.expenseCategory.update({
          where: { id: input.id },
          data,
        })
      : await this.prisma.expenseCategory.create({ data });
    await this.audit.record({
      userId: actor.id,
      module: 'PURCHASES',
      action: AuditAction.EXPENSE_CATEGORY_CHANGED,
      entityType: 'ExpenseCategory',
      entityId: row.id,
      description: `Categoría de gasto ${row.code} guardada`,
      metadata: { documentId: row.id, number: row.code },
      ipAddress: actor.ip,
    });
    return row;
  }

  /** Reporte de gastos por categoría y periodo (facturas de compra CONFIRMADAS con propósito de gasto). */
  async expenseReport(
    query: { from?: string; to?: string },
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(role, R7_PURCHASING_READ, 'consultar gastos');
    const rows = await this.prisma.$queryRaw<
      {
        category: string | null;
        nature: string | null;
        month: string;
        total: Prisma.Decimal;
      }[]
    >(Prisma.sql`
      SELECT COALESCE(l.expense_category_name_snapshot, c.name) AS category, c.nature::text AS nature, to_char(i.issue_date, 'YYYY-MM') AS month, SUM(l.line_total) AS total
      FROM purchase_invoice_lines l
      JOIN purchase_invoices i ON i.id = l.purchase_invoice_id AND i.status = 'CONFIRMED'
      LEFT JOIN expense_categories c ON c.id = l.expense_category_id
      WHERE l.purchase_purpose = 'OPERATING_EXPENSE'
        AND (${query.from ?? null}::date IS NULL OR i.issue_date >= ${query.from ?? null}::date)
        AND (${query.to ?? null}::date IS NULL OR i.issue_date <= ${query.to ?? null}::date)
      GROUP BY 1, 2, 3 ORDER BY 3 DESC, 1`);
    return {
      rows: rows.map((r) => ({
        category: r.category ?? 'Sin categoría',
        nature: r.nature,
        month: r.month,
        total: dec(r.total).toFixed(2),
      })),
    };
  }

  // ------------------------------------------------------------------ cuotas y pago inmediato
  async setInstallments(
    invoiceId: string,
    installments: { dueDate: string; amount: string }[],
    actor: Actor,
  ): Promise<unknown> {
    assertRole(actor.role, R7_PURCHASING_WRITE, 'definir cuotas');
    return this.prisma.$transaction(async (tx) => {
      const inv = await tx.purchaseInvoice.findUnique({
        where: { id: invoiceId },
        select: {
          id: true,
          status: true,
          totalAmountOriginal: true,
          issueDate: true,
        },
      });
      if (inv === null) throw new NotFoundException('Factura no encontrada');
      if (inv.status === 'CANCELLED')
        throw businessConflict('La factura está anulada', 'INVOICE_CANCELLED');
      const sum = installments.reduce((s, i) => s.plus(dec(i.amount)), ZERO);
      if (installments.length > 0 && !sum.equals(inv.totalAmountOriginal))
        throw businessConflict(
          'La suma de las cuotas debe igualar el total de la factura',
          'INSTALLMENTS_SUM_MISMATCH',
        );
      for (const i of installments)
        if (!isValidDateOnly(i.dueDate))
          throw new BadRequestException('Fecha de cuota inválida');
      if (
        installments.some(
          (i) =>
            new Date(`${i.dueDate}T00:00:00.000Z`).getTime() <
            inv.issueDate.getTime(),
        )
      )
        throw businessConflict(
          'Ninguna cuota puede vencer antes de la fecha de emisión de la factura',
          'INSTALLMENT_BEFORE_ISSUE',
        );
      await tx.purchaseInstallment.deleteMany({
        where: { purchaseInvoiceId: invoiceId },
      });
      const sorted = [...installments].sort((a, b) =>
        a.dueDate.localeCompare(b.dueDate),
      );
      for (const [idx, i] of sorted.entries())
        await tx.purchaseInstallment.create({
          data: {
            purchaseInvoiceId: invoiceId,
            number: idx + 1,
            dueDate: new Date(`${i.dueDate}T00:00:00.000Z`),
            amount: dec(i.amount),
          },
        });
      return { invoiceId, installments: sorted.length };
    });
  }

  async installments(invoiceId: string, role: RoleName): Promise<unknown> {
    assertRole(role, R7_PURCHASING_READ, 'consultar cuotas');
    const inv = await this.prisma.purchaseInvoice.findUnique({
      where: { id: invoiceId },
      select: { id: true },
    });
    if (inv === null) throw new NotFoundException('Factura no encontrada');
    const paid = await this.prisma.supplierPaymentAllocation.aggregate({
      where: {
        purchaseInvoiceId: invoiceId,
        supplierPayment: { status: 'ACTIVE' },
      },
      _sum: { amount: true },
    });
    let remaining = dec(paid._sum.amount ?? 0);
    const rows = await this.prisma.purchaseInstallment.findMany({
      where: { purchaseInvoiceId: invoiceId },
      orderBy: { number: 'asc' },
    });
    return rows.map((r) => {
      const covered = Prisma.Decimal.min(remaining, r.amount);
      remaining = remaining.minus(covered);
      return {
        number: r.number,
        dueDate: r.dueDate.toISOString().slice(0, 10),
        amount: r.amount.toFixed(2),
        paid: covered.toFixed(2),
        pending: r.amount.minus(covered).toFixed(2),
      };
    });
  }

  /** Gasto o compra pagada de inmediato: registra el pago total pendiente con la cuenta financiera indicada. */
  async payImmediately(
    invoiceId: string,
    input: {
      method: string;
      financialAccountId?: string;
      reference?: string;
      idempotencyKey?: string;
    },
    actor: Actor,
  ): Promise<unknown> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'registrar pagos a proveedores',
    );
    const inv = await this.prisma.purchaseInvoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        supplierId: true,
        status: true,
        currencyCode: true,
        exchangeRate: true,
        totalAmountOriginal: true,
        issueDate: true,
      },
    });
    if (inv === null) throw new NotFoundException('Factura no encontrada');
    if (inv.status !== 'CONFIRMED')
      throw businessConflict(
        'La factura debe estar confirmada',
        'INVOICE_NOT_CONFIRMED',
      );
    const paid = await this.prisma.supplierPaymentAllocation.aggregate({
      where: {
        purchaseInvoiceId: invoiceId,
        supplierPayment: { status: 'ACTIVE' },
      },
      _sum: { amount: true },
    });
    const pending = inv.totalAmountOriginal.minus(dec(paid._sum.amount ?? 0));
    if (pending.lessThanOrEqualTo(0))
      throw businessConflict(
        'La factura no tiene saldo pendiente',
        'INVOICE_NO_BALANCE',
      );
    const company = await this.prisma.companySettings.findFirstOrThrow({
      select: { currencyCode: true },
    });
    const payment = await this.supplierPayments.create({
      supplierId: inv.supplierId,
      amount: pending.toFixed(2),
      method: input.method,
      reference: input.reference,
      financialAccountId: input.financialAccountId,
      idempotencyKey: input.idempotencyKey,
      ...(inv.currencyCode !== company.currencyCode
        ? {
            currencyCode: inv.currencyCode,
            exchangeRate: inv.exchangeRate.toFixed(8),
          }
        : {}),
      allocations: [
        { purchaseInvoiceId: invoiceId, amount: pending.toFixed(2) },
      ],
      requesterRole: RoleName.ADMIN,
      actorUserId: actor.id,
      ipAddress: actor.ip,
    });
    await this.prisma.purchaseInvoice.update({
      where: { id: invoiceId },
      data: {
        paymentMode: 'IMMEDIATE',
        immediateFinancialAccountId: input.financialAccountId ?? null,
      },
    });
    return payment;
  }

  // ------------------------------------------------------------------ anticipos a proveedores
  private async supplierAdvanceBalance(
    tx: Prisma.TransactionClient | PrismaService,
    id: string,
    amount: Prisma.Decimal,
  ): Promise<Prisma.Decimal> {
    const [applied, refunded] = await Promise.all([
      tx.supplierPayment.aggregate({
        where: { supplierAdvanceId: id, status: 'ACTIVE' },
        _sum: { amount: true },
      }),
      tx.supplierAdvanceRefund.aggregate({
        where: { advanceId: id },
        _sum: { amount: true },
      }),
    ]);
    return amount
      .minus(dec(applied._sum.amount ?? 0))
      .minus(dec(refunded._sum.amount ?? 0));
  }

  async createSupplierAdvance(
    input: {
      supplierId: string;
      paidAt?: string;
      amount: string;
      currencyCode?: string;
      exchangeRate?: string;
      paymentMethod: string;
      financialAccountId?: string;
      reference?: string;
      notes?: string;
      idempotencyKey?: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'registrar anticipos a proveedores',
    );
    const paid = input.paidAt ?? todayLima();
    if (!isValidDateOnly(paid) || paid > todayLima())
      throw new BadRequestException('Fecha inválida');
    const amount = dec(input.amount);
    if (amount.lessThanOrEqualTo(0))
      throw new BadRequestException('El importe debe ser positivo');
    return this.prisma.$transaction(async (tx) => {
      if (input.idempotencyKey) {
        const prior = await tx.supplierAdvance.findUnique({
          where: {
            createdByUserId_idempotencyKey: {
              createdByUserId: actor.id,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (prior !== null)
          return { id: prior.id, number: prior.number, replay: true };
      }
      const supplier = await tx.supplier.findUnique({
        where: { id: input.supplierId },
        select: { id: true },
      });
      if (supplier === null)
        throw new NotFoundException('Proveedor no encontrado');
      const company = await tx.companySettings.findFirstOrThrow({
        select: { currencyCode: true },
      });
      const currency = (
        input.currencyCode ?? company.currencyCode
      ).toUpperCase();
      const rate =
        currency === company.currencyCode
          ? dec(1)
          : dec(input.exchangeRate ?? 0);
      if (rate.lessThanOrEqualTo(0))
        throw new BadRequestException('Indique el tipo de cambio');
      const base = round2(amount.mul(rate));
      const method = await tx.paymentMethod.findUnique({
        where: { code: input.paymentMethod.trim().toUpperCase() },
      });
      if (method === null || method.isSystem || !method.active)
        throw businessConflict(
          'Método de pago inválido o inactivo',
          'PAYMENT_METHOD_INVALID',
        );
      const faId = input.financialAccountId ?? method.defaultFinancialAccountId;
      const fa = faId
        ? await tx.financialAccount.findUnique({ where: { id: faId } })
        : null;
      if (
        faId &&
        (fa === null || fa.status !== 'ACTIVE' || fa.currencyCode !== currency)
      )
        throw businessConflict(
          'Cuenta financiera inválida o de otra moneda',
          'FINANCIAL_ACCOUNT_INVALID',
        );
      const number = await nextDocumentNumber(tx, 'SUPPLIER_ADVANCE', 'ANP');
      const row = await tx.supplierAdvance.create({
        data: {
          number,
          supplierId: supplier.id,
          paidAt: new Date(`${paid}T00:00:00.000Z`),
          currencyCode: currency,
          amount,
          exchangeRate: rate,
          baseAmount: base,
          paymentMethodId: method.id,
          financialAccountId: fa?.id ?? null,
          reference: input.reference ?? null,
          notes: input.notes ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          createdByUserId: actor.id,
        },
        select: { id: true },
      });
      const cash =
        fa !== null
          ? { accountId: fa.accountId }
          : {
              systemKey:
                method.accountingDestination === 'BANK'
                  ? AccountingSystemKey.BANK
                  : AccountingSystemKey.CASH,
            };
      await this.accounting.postGeneric(tx, {
        sourceType: AccountingSourceType.SUPPLIER_ADVANCE,
        sourceId: row.id,
        description: `Anticipo a proveedor ${number}`,
        accountingDateOnly: paid,
        actorUserId: actor.id,
        ipAddress: actor.ip,
        lines: [
          {
            systemKey: AccountingSystemKey.SUPPLIER_ADVANCES,
            debitAmount: base,
            creditAmount: ZERO,
          },
          { ...cash, debitAmount: ZERO, creditAmount: base },
        ],
      });
      await this.audit.record({
        userId: actor.id,
        module: 'PURCHASES',
        action: AuditAction.SUPPLIER_ADVANCE_CREATED,
        entityType: 'SupplierAdvance',
        entityId: row.id,
        description: `Anticipo a proveedor ${number} registrado`,
        metadata: { documentId: row.id, number },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: row.id, number, replay: false };
    });
  }

  async listSupplierAdvances(
    query: { supplierId?: string },
    role: RoleName,
  ): Promise<Record<string, unknown>[]> {
    assertRole(role, R7_PURCHASING_READ, 'consultar anticipos a proveedores');
    const rows = await this.prisma.supplierAdvance.findMany({
      where: query.supplierId ? { supplierId: query.supplierId } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { supplier: { select: { legalName: true } } },
    });
    const out: Record<string, unknown>[] = [];
    for (const r of rows)
      out.push({
        id: r.id,
        number: r.number,
        status: r.status,
        supplierId: r.supplierId,
        supplier: r.supplier.legalName,
        paidAt: r.paidAt.toISOString().slice(0, 10),
        currencyCode: r.currencyCode,
        amount: r.amount.toFixed(2),
        exchangeRate: r.exchangeRate.toFixed(8),
        balance:
          r.status === 'CONFIRMED'
            ? (
                await this.supplierAdvanceBalance(this.prisma, r.id, r.amount)
              ).toFixed(2)
            : '0.00',
      });
    return out;
  }

  async applySupplierAdvance(
    advanceId: string,
    input: { purchaseInvoiceId: string; amount: string },
    actor: Actor,
  ): Promise<unknown> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'aplicar anticipos a proveedores',
    );
    const amount = dec(input.amount);
    if (amount.lessThanOrEqualTo(0))
      throw new BadRequestException('El importe debe ser positivo');
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM supplier_advances WHERE id = ${advanceId}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Anticipo no encontrado');
      const adv = await tx.supplierAdvance.findUniqueOrThrow({
        where: { id: advanceId },
      });
      if (adv.status !== 'CONFIRMED')
        throw businessConflict(
          'El anticipo no está vigente',
          'ADVANCE_NOT_ACTIVE',
        );
      const balance = await this.supplierAdvanceBalance(
        tx,
        advanceId,
        adv.amount,
      );
      if (amount.greaterThan(balance))
        throw businessConflict(
          'El importe supera el saldo del anticipo',
          'ADVANCE_BALANCE_EXCEEDED',
        );
      const payment = await this.supplierPayments.create({
        tx,
        supplierId: adv.supplierId,
        amount: amount.toFixed(2),
        method: 'SUPPLIER_ADVANCE_APPLICATION',
        paymentDate: todayLima(),
        currencyCode: adv.currencyCode,
        exchangeRate: adv.exchangeRate.toFixed(8),
        exchangeRateDate: adv.paidAt.toISOString().slice(0, 10),
        internalCredit: {
          methodCode: 'SUPPLIER_ADVANCE_APPLICATION',
          supplierAdvanceId: advanceId,
        },
        allocations: [
          {
            purchaseInvoiceId: input.purchaseInvoiceId,
            amount: amount.toFixed(2),
          },
        ],
        requesterRole: RoleName.ADMIN,
        actorUserId: actor.id,
        ipAddress: actor.ip,
      });
      await this.audit.record({
        userId: actor.id,
        module: 'PURCHASES',
        action: AuditAction.SUPPLIER_ADVANCE_APPLIED,
        entityType: 'SupplierAdvance',
        entityId: advanceId,
        description: `Anticipo ${adv.number} aplicado`,
        metadata: { documentId: advanceId, number: adv.number },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        paymentId: (payment as { id: string }).id,
        advanceBalance: balance.minus(amount).toFixed(2),
      };
    });
  }

  async refundSupplierAdvance(
    advanceId: string,
    input: {
      amount: string;
      reason: string;
      paymentMethod: string;
      financialAccountId?: string;
    },
    actor: Actor,
  ): Promise<unknown> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'registrar devoluciones de anticipos',
    );
    const amount = dec(input.amount);
    if (amount.lessThanOrEqualTo(0))
      throw new BadRequestException('El importe debe ser positivo');
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM supplier_advances WHERE id = ${advanceId}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Anticipo no encontrado');
      const adv = await tx.supplierAdvance.findUniqueOrThrow({
        where: { id: advanceId },
      });
      if (adv.status !== 'CONFIRMED')
        throw businessConflict(
          'El anticipo no está vigente',
          'ADVANCE_NOT_ACTIVE',
        );
      const balance = await this.supplierAdvanceBalance(
        tx,
        advanceId,
        adv.amount,
      );
      if (amount.greaterThan(balance))
        throw businessConflict(
          'El importe supera el saldo del anticipo',
          'ADVANCE_BALANCE_EXCEEDED',
        );
      const method = await tx.paymentMethod.findUnique({
        where: { code: input.paymentMethod.trim().toUpperCase() },
      });
      if (method === null || method.isSystem)
        throw businessConflict(
          'Método de pago inválido',
          'PAYMENT_METHOD_INVALID',
        );
      const faId = input.financialAccountId ?? method.defaultFinancialAccountId;
      const fa = faId
        ? await tx.financialAccount.findUnique({ where: { id: faId } })
        : null;
      // La devolución se valora al costo en libros del anticipo (sin diferencia de cambio).
      const base = round2(amount.mul(adv.exchangeRate));
      const refund = await tx.supplierAdvanceRefund.create({
        data: {
          advanceId,
          refundedAt: new Date(`${todayLima()}T00:00:00.000Z`),
          amount,
          baseAmount: base,
          reason: input.reason.slice(0, 200),
          paymentMethodId: method.id,
          financialAccountId: fa?.id ?? null,
          createdByUserId: actor.id,
        },
        select: { id: true },
      });
      const cash =
        fa !== null
          ? { accountId: fa.accountId }
          : {
              systemKey:
                method.accountingDestination === 'BANK'
                  ? AccountingSystemKey.BANK
                  : AccountingSystemKey.CASH,
            };
      await this.accounting.postGeneric(tx, {
        sourceType: AccountingSourceType.SUPPLIER_ADVANCE_REFUND,
        sourceId: refund.id,
        description: `Devolución de anticipo ${adv.number}`,
        accountingDateOnly: todayLima(),
        actorUserId: actor.id,
        ipAddress: actor.ip,
        lines: [
          { ...cash, debitAmount: base, creditAmount: ZERO },
          {
            systemKey: AccountingSystemKey.SUPPLIER_ADVANCES,
            debitAmount: ZERO,
            creditAmount: base,
          },
        ],
      });
      await this.audit.record({
        userId: actor.id,
        module: 'PURCHASES',
        action: AuditAction.SUPPLIER_ADVANCE_REFUNDED,
        entityType: 'SupplierAdvance',
        entityId: advanceId,
        description: `Anticipo ${adv.number} devuelto`,
        metadata: {
          documentId: advanceId,
          number: adv.number,
          reason: input.reason,
        },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        refundId: refund.id,
        advanceBalance: balance.minus(amount).toFixed(2),
      };
    });
  }

  async cancelSupplierAdvance(
    advanceId: string,
    reason: string,
    actor: Actor,
  ): Promise<unknown> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'anular anticipos a proveedores',
    );
    if (reason.trim().length < 10)
      throw businessConflict(
        'Indique el motivo (mínimo 10 caracteres)',
        'REVERSAL_REASON_REQUIRED',
      );
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM supplier_advances WHERE id = ${advanceId}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Anticipo no encontrado');
      const adv = await tx.supplierAdvance.findUniqueOrThrow({
        where: { id: advanceId },
      });
      if (adv.status !== 'CONFIRMED')
        throw businessConflict(
          'El anticipo ya está anulado',
          'ADVANCE_NOT_ACTIVE',
        );
      const used =
        (await tx.supplierPayment.count({
          where: { supplierAdvanceId: advanceId, status: 'ACTIVE' },
        })) + (await tx.supplierAdvanceRefund.count({ where: { advanceId } }));
      if (used > 0)
        throw businessConflict(
          'El anticipo tiene aplicaciones o devoluciones',
          'ADVANCE_IN_USE',
        );
      await this.accounting.reverseOriginalForSource(tx, {
        sourceType: AccountingSourceType.SUPPLIER_ADVANCE,
        sourceId: advanceId,
        sourceNumber: adv.number,
        postedAt: new Date(),
        actorUserId: actor.id,
        ipAddress: actor.ip,
      });
      await tx.supplierAdvance.update({
        where: { id: advanceId },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancellationReason: reason.slice(0, 200),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'PURCHASES',
        action: AuditAction.SUPPLIER_ADVANCE_CANCELLED,
        entityType: 'SupplierAdvance',
        entityId: advanceId,
        description: `Anticipo ${adv.number} anulado`,
        metadata: { documentId: advanceId, number: adv.number, reason },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: advanceId, status: 'CANCELLED' };
    });
  }

  // ------------------------------------------------------------------ ajustes de compra (descuento recibido)
  async createPurchaseAdjustment(
    input: { purchaseInvoiceId: string; amount: string; reason: string },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_PURCHASING_WRITE, 'registrar ajustes de compra');
    const amount = dec(input.amount);
    if (amount.lessThanOrEqualTo(0))
      throw new BadRequestException('El importe debe ser positivo');
    if (input.reason.trim().length < 10)
      throw new BadRequestException('Indique el motivo (mínimo 10 caracteres)');
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM purchase_invoices WHERE id = ${input.purchaseInvoiceId}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Factura no encontrada');
      const inv = await tx.purchaseInvoice.findUniqueOrThrow({
        where: { id: input.purchaseInvoiceId },
      });
      if (inv.status !== 'CONFIRMED')
        throw businessConflict(
          'La factura debe estar confirmada',
          'INVOICE_NOT_CONFIRMED',
        );
      const paid = await tx.supplierPaymentAllocation.aggregate({
        where: {
          purchaseInvoiceId: inv.id,
          supplierPayment: { status: 'ACTIVE' },
        },
        _sum: { amount: true },
      });
      const pending = inv.totalAmountOriginal.minus(dec(paid._sum.amount ?? 0));
      if (amount.greaterThan(pending))
        throw businessConflict(
          'El ajuste supera el saldo pendiente de la factura (los créditos a favor se manejan con anticipos)',
          'ADJUSTMENT_EXCEEDS_BALANCE',
        );
      const number = await nextDocumentNumber(tx, 'PURCHASE_ADJUSTMENT', 'AJC');
      const adj = await tx.purchaseAdjustment.create({
        data: {
          number,
          type: 'DISCOUNT_RECEIVED',
          purchaseInvoiceId: inv.id,
          reason: input.reason.trim().slice(0, 300),
          netAmount: amount,
          taxAmount: ZERO,
          totalAmount: amount,
          appliedToBalance: amount,
          createdByUserId: actor.id,
        },
        select: { id: true },
      });
      const company = await tx.companySettings.findFirstOrThrow({
        select: { currencyCode: true },
      });
      await this.supplierPayments.create({
        tx,
        supplierId: inv.supplierId,
        amount: amount.toFixed(2),
        method: 'PURCHASE_ADJUSTMENT_CREDIT',
        paymentDate: todayLima(),
        ...(inv.currencyCode !== company.currencyCode
          ? {
              currencyCode: inv.currencyCode,
              exchangeRate: inv.exchangeRate.toFixed(8),
              exchangeRateDate: inv.issueDate.toISOString().slice(0, 10),
            }
          : {}),
        internalCredit: {
          methodCode: 'PURCHASE_ADJUSTMENT_CREDIT',
          purchaseAdjustmentId: adj.id,
        },
        allocations: [{ purchaseInvoiceId: inv.id, amount: amount.toFixed(2) }],
        requesterRole: RoleName.ADMIN,
        actorUserId: actor.id,
        ipAddress: actor.ip,
      });
      await this.audit.record({
        userId: actor.id,
        module: 'PURCHASES',
        action: AuditAction.PURCHASE_ADJUSTMENT_CREATED,
        entityType: 'PurchaseAdjustment',
        entityId: adj.id,
        description: `Ajuste de compra ${number} (documento interno)`,
        metadata: { documentId: adj.id, number },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: adj.id, number, status: 'CONFIRMED' };
    });
  }

  async cancelPurchaseAdjustment(
    id: string,
    reason: string,
    actor: Actor,
  ): Promise<unknown> {
    assertRole(actor.role, R7_PURCHASING_WRITE, 'anular ajustes de compra');
    if (reason.trim().length < 10)
      throw businessConflict(
        'Indique el motivo (mínimo 10 caracteres)',
        'REVERSAL_REASON_REQUIRED',
      );
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ status: string }[]>(
        Prisma.sql`SELECT status::text FROM purchase_adjustments WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Ajuste no encontrado');
      if (lock[0].status !== 'CONFIRMED')
        throw businessConflict(
          'El ajuste ya está anulado',
          'ADJUSTMENT_ALREADY_RESOLVED',
        );
      const payment = await tx.supplierPayment.findFirst({
        where: { purchaseAdjustmentId: id, status: 'ACTIVE' },
      });
      if (payment !== null)
        await this.supplierPayments.cancel({
          tx,
          supplierPaymentId: payment.id,
          reason,
          requesterRole: RoleName.ADMIN,
          actorUserId: actor.id,
          ipAddress: actor.ip,
        });
      await tx.purchaseAdjustment.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancellationReason: reason.slice(0, 200),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'PURCHASES',
        action: AuditAction.PURCHASE_ADJUSTMENT_CANCELLED,
        entityType: 'PurchaseAdjustment',
        entityId: id,
        description: 'Ajuste de compra anulado',
        metadata: { documentId: id, reason },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id, status: 'CANCELLED' };
    });
  }

  async listPurchaseAdjustments(
    role: RoleName,
  ): Promise<Record<string, unknown>[]> {
    assertRole(role, R7_PURCHASING_READ, 'consultar ajustes de compra');
    const rows = await this.prisma.purchaseAdjustment.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        purchaseInvoice: {
          select: { documentSeries: true, documentNumber: true },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      status: r.status,
      type: r.type,
      invoice: `${r.purchaseInvoice.documentSeries ?? ''}-${r.purchaseInvoice.documentNumber}`,
      total: r.totalAmount.toFixed(2),
      reason: r.reason,
      label: 'Documento interno',
    }));
  }

  // ------------------------------------------------------------------ estado de cuenta y conciliación
  /**
   * Estado de cuenta del proveedor en moneda funcional (valor en libros) para el
   * intervalo [from, to] por FECHA CONTABLE: saldo inicial + movimientos = saldo
   * final al cierre de `to`. Cada documento se toma de su asiento y, si fue
   * anulado, de su reversión. Los anticipos aplicados, ajustes y devoluciones
   * regularizadas son SupplierPayment (se cuentan una sola vez); cada pago rebaja
   * el valor en libros aplicado, nunca el desembolso al tipo de cambio del día, y
   * la revaluación cambiaria entra y sale en las fechas de sus asientos.
   */
  async supplierStatement(
    supplierId: string,
    query: { from?: string; to?: string },
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(
      role,
      R7_PURCHASING_READ,
      'consultar el estado de cuenta del proveedor',
    );
    const from = optionalDateParam(query.from, 'from');
    const to = optionalDateParam(query.to, 'to') ?? todayLima();
    if (from !== undefined && from > to)
      throw new BadRequestException('from no puede ser posterior a to');

    const entry = {
      select: {
        accountingDate: true,
        postedAt: true,
        reversedByEntry: { select: { accountingDate: true, postedAt: true } },
      },
    } as const;
    const data = await this.prisma.$transaction(
      async (tx) => {
        const supplier = await tx.supplier.findUnique({
          where: { id: supplierId },
          select: { id: true, legalName: true },
        });
        if (supplier === null)
          throw new NotFoundException('Proveedor no encontrado');
        const invoices = await tx.purchaseInvoice.findMany({
          where: { supplierId, postedEntryId: { not: null } },
          select: {
            id: true,
            documentSeries: true,
            documentNumber: true,
            issueDate: true,
            totalAmount: true,
            currencyCode: true,
            postedEntry: entry,
          },
        });
        const payments = await tx.supplierPayment.findMany({
          where: { supplierId },
          select: {
            amount: true,
            paymentMethodCode: true,
            reference: true,
            supplierAdvanceId: true,
            purchaseAdjustmentId: true,
            purchaseReturnId: true,
            postedEntry: entry,
            allocations: {
              select: { carryingBaseAmount: true, fxDifferenceAmount: true },
            },
          },
        });
        const revalued = await tx.fxRevaluationLine.findMany({
          where: {
            itemKind: 'SUPPLIER_INVOICE',
            itemId: { in: invoices.map((i) => i.id) },
          },
          select: { runId: true, itemId: true, difference: true },
        });
        const revaluationEntries = await tx.accountingEntry.findMany({
          where: {
            sourceType: AccountingSourceType.FX_REVALUATION,
            eventType: 'ORIGINAL',
            sourceId: { in: revalued.map((l) => l.runId) },
          },
          select: { sourceId: true, ...entry.select },
        });
        const advances = await tx.supplierAdvance.findMany({
          where: {
            supplierId,
            status: { not: 'DRAFT' },
            paidAt: { lte: new Date(`${to}T00:00:00.000Z`) },
          },
          orderBy: { createdAt: 'desc' },
          include: {
            refunds: {
              where: { refundedAt: { lte: new Date(`${to}T00:00:00.000Z`) } },
              select: { amount: true },
            },
          },
        });
        return {
          supplier,
          invoices,
          payments,
          revalued,
          revaluationEntries,
          advances,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    type Ev = {
      date: string;
      at: Date;
      kind: string;
      ref: string;
      debit: Prisma.Decimal;
      credit: Prisma.Decimal;
      extra?: Record<string, string>;
    };
    const events: Ev[] = [];
    const iso = (d: Date): string => d.toISOString().slice(0, 10);
    const push = (
      source: { accountingDate: Date; postedAt: Date },
      kind: string,
      ref: string,
      debit: Prisma.Decimal,
      credit: Prisma.Decimal,
      extra?: Record<string, string>,
    ): void => {
      events.push({
        date: iso(source.accountingDate),
        at: source.postedAt,
        kind,
        ref,
        debit,
        credit,
        extra,
      });
    };
    const labels = new Map<string, string>();
    for (const i of data.invoices) {
      const ref = `${i.documentSeries ?? ''}-${i.documentNumber} (${i.currencyCode})`;
      labels.set(i.id, ref);
      const posted = i.postedEntry as NonNullable<typeof i.postedEntry>;
      const extra = { issueDate: iso(i.issueDate) };
      push(posted, 'FACTURA', ref, ZERO, i.totalAmount, extra);
      if (posted.reversedByEntry)
        push(
          posted.reversedByEntry,
          'ANULACIÓN DE FACTURA',
          ref,
          i.totalAmount,
          ZERO,
          extra,
        );
    }
    for (const p of data.payments) {
      const kind = p.supplierAdvanceId
        ? 'ANTICIPO APLICADO'
        : p.purchaseReturnId
          ? 'REGULARIZACIÓN DE DEVOLUCIÓN'
          : p.purchaseAdjustmentId
            ? 'AJUSTE DE COMPRA'
            : 'PAGO';
      const ref = p.reference ?? p.paymentMethodCode;
      const carrying = p.allocations.reduce(
        (sum, a) => sum.plus(a.carryingBaseAmount),
        ZERO,
      );
      const fx = p.allocations.reduce(
        (sum, a) => sum.plus(a.fxDifferenceAmount),
        ZERO,
      );
      const extra = fx.isZero() ? undefined : { fxDifference: fx.toFixed(2) };
      push(p.postedEntry, kind, ref, carrying, ZERO, extra);
      if (p.postedEntry.reversedByEntry)
        push(
          p.postedEntry.reversedByEntry,
          'ANULACIÓN DE PAGO',
          ref,
          ZERO,
          carrying,
          extra,
        );
    }
    for (const run of data.revaluationEntries) {
      for (const line of data.revalued) {
        if (line.runId !== run.sourceId || line.difference.isZero()) continue;
        const ref = labels.get(line.itemId) as string;
        // La diferencia positiva aumenta la deuda; la reversión la deshace.
        const up = line.difference.isPositive() ? line.difference : ZERO;
        const down = line.difference.isNegative()
          ? line.difference.neg()
          : ZERO;
        push(run, 'REVALUACIÓN CAMBIARIA', ref, down, up);
        if (run.reversedByEntry)
          push(run.reversedByEntry, 'REVERSIÓN DE REVALUACIÓN', ref, up, down);
      }
    }
    events.sort(
      (a, b) => a.date.localeCompare(b.date) || a.at.getTime() - b.at.getTime(),
    );

    let running = ZERO;
    let opening = ZERO;
    const lines: Record<string, unknown>[] = [];
    for (const e of events) {
      if (e.date > to) break;
      running = running.plus(e.credit).minus(e.debit);
      if (from !== undefined && e.date < from) {
        opening = running;
        continue;
      }
      lines.push({
        date: e.date,
        kind: e.kind,
        reference: e.ref,
        debit: e.debit.toFixed(2),
        credit: e.credit.toFixed(2),
        balance: running.toFixed(2),
        ...e.extra,
      });
    }

    const end = endOfBusinessDayExclusiveUtc(to);
    const advances = data.advances.map((a) => {
      const cancelled = a.cancelledAt !== null && a.cancelledAt < end;
      const applied = data.payments.filter(
        (p) =>
          p.supplierAdvanceId === a.id &&
          iso(p.postedEntry.accountingDate) <= to &&
          !(
            p.postedEntry.reversedByEntry &&
            iso(p.postedEntry.reversedByEntry.accountingDate) <= to
          ),
      );
      const balance = cancelled
        ? ZERO
        : [...applied, ...a.refunds].reduce(
            (rest, m) => rest.minus(m.amount),
            a.amount,
          );
      return {
        id: a.id,
        number: a.number,
        status: cancelled ? 'CANCELLED' : 'CONFIRMED',
        supplierId: a.supplierId,
        supplier: data.supplier.legalName,
        paidAt: iso(a.paidAt),
        currencyCode: a.currencyCode,
        amount: a.amount.toFixed(2),
        exchangeRate: a.exchangeRate.toFixed(8),
        balance: balance.toFixed(2),
      };
    });
    return {
      supplier: data.supplier,
      baseCurrency: true,
      from: from ?? null,
      to,
      openingBalance: opening.toFixed(2),
      lines,
      closingBalance: running.toFixed(2),
      advances,
    };
  }

  /**
   * Conciliación real auxiliar↔Libro Mayor: Σ saldo en libros de las facturas confirmadas vs. saldo de las
   * cuentas de pasivo realmente utilizadas (históricas o vigentes). Desglosa el mayor por origen
   * (compras, pagos —incluye anticipos aplicados y ajustes—, revaluación cambiaria, asientos manuales).
   * Conserva y complementa la verificación documental existente (`/accounts-payable/reconciliation`).
   */
  async ledgerReconciliation(role: RoleName): Promise<Record<string, unknown>> {
    assertRole(role, R7_PURCHASING_READ, 'consultar conciliaciones');
    const invoices = await this.prisma.purchaseInvoice.findMany({
      where: { postedEntryId: { not: null } },
      select: { postedEntryId: true },
    });
    const entryIds = invoices.map((i) => i.postedEntryId as string);
    const apMapped = await this.prisma.account.findFirst({
      where: { systemKey: AccountingSystemKey.ACCOUNTS_PAYABLE },
      select: { id: true },
    });
    const creditLines =
      entryIds.length === 0
        ? []
        : await this.prisma.accountingEntryLine.findMany({
            where: { entryId: { in: entryIds }, creditAmount: { gt: 0 } },
            select: { accountId: true },
          });
    const accountIds = Array.from(
      new Set([
        ...creditLines.map((l) => l.accountId),
        ...(apMapped ? [apMapped.id] : []),
      ]),
    );
    if (accountIds.length === 0)
      return {
        configured: false,
        message: 'No hay cuentas de pasivo de proveedores con movimientos',
      };
    const confirmed = await this.prisma.purchaseInvoice.aggregate({
      where: { status: 'CONFIRMED' },
      _sum: { totalAmount: true },
    });
    const allocated = await this.prisma.supplierPaymentAllocation.aggregate({
      where: {
        supplierPayment: { status: 'ACTIVE' },
        purchaseInvoice: { status: 'CONFIRMED' },
      },
      _sum: { carryingBaseAmount: true },
    });
    const aux = dec(confirmed._sum.totalAmount ?? 0).minus(
      dec(allocated._sum.carryingBaseAmount ?? 0),
    );
    const bySource = await this.prisma.$queryRaw<
      { source: string; manual: boolean; net: Prisma.Decimal }[]
    >(Prisma.sql`
      SELECT e.source_type::text AS source, e.touches_control_account AS manual, SUM(l.credit_amount - l.debit_amount) AS net
      FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id
      WHERE l.account_id = ANY(${accountIds}::uuid[]) GROUP BY 1, 2`);
    const ledger = bySource.reduce((s, r) => s.plus(dec(r.net)), ZERO);
    const manual = bySource
      .filter((r) => r.manual)
      .reduce((s, r) => s.plus(dec(r.net)), ZERO);
    const reval = bySource
      .filter((r) => r.source === 'FX_REVALUATION')
      .reduce((s, r) => s.plus(dec(r.net)), ZERO);
    const sa = await this.prisma.supplierAdvance.findMany({
      where: { status: 'CONFIRMED' },
      select: { id: true, amount: true, exchangeRate: true },
    });
    let advAux = ZERO;
    for (const a of sa)
      advAux = advAux.plus(
        round2(
          (await this.supplierAdvanceBalance(this.prisma, a.id, a.amount)).mul(
            a.exchangeRate,
          ),
        ),
      );
    const advAcct = await this.prisma.account.findFirst({
      where: { systemKey: AccountingSystemKey.SUPPLIER_ADVANCES },
      select: { id: true },
    });
    const advLedger =
      advAcct === null
        ? ZERO
        : dec(
            (
              await this.prisma.accountingEntryLine.aggregate({
                where: { accountId: advAcct.id },
                _sum: { debitAmount: true, creditAmount: true },
              })
            )._sum.debitAmount ?? 0,
          ).minus(
            dec(
              (
                await this.prisma.accountingEntryLine.aggregate({
                  where: { accountId: advAcct.id },
                  _sum: { creditAmount: true },
                })
              )._sum.creditAmount ?? 0,
            ),
          );
    return {
      configured: true,
      payables: {
        auxiliary: aux.toFixed(2),
        ledger: ledger.toFixed(2),
        difference: ledger.minus(aux).toFixed(2),
        manualEntriesTotal: manual.toFixed(2),
        unrealizedRevaluationTotal: reval.toFixed(2),
        explainedDifference: ledger
          .minus(aux)
          .minus(manual)
          .minus(reval)
          .toFixed(2),
        bySource: bySource.map((r) => ({
          source: r.source,
          manual: r.manual,
          net: dec(r.net).toFixed(2),
        })),
      },
      advances: {
        auxiliary: advAux.toFixed(2),
        ledger: advLedger.toFixed(2),
        difference: advLedger.minus(advAux).toFixed(2),
      },
    };
  }
}
