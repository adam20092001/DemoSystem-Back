import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountingSourceType,
  AccountingSystemKey,
  AdvanceTaxMode,
  InventoryMovementOrigin,
  InventoryMovementType,
  Prisma,
  RoleName,
  SaleStatus,
} from '@prisma/client';
import { AccountingEngine } from '../accounting/accounting.engine';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import {
  businessToday,
  endOfBusinessDayExclusiveUtc,
  isValidDateOnly,
  startOfBusinessDayUtc,
} from '../common/date/business-date';
import { PrismaService } from '../database/prisma.service';
import { StockMovementEngine } from '../inventory/stock-movement.engine';
import { InventoryValuationEngine } from '../inventory-valuation/inventory-valuation.engine';
import { resolveInventoryAccountId } from './inventory-account';
import { PaymentEngine } from '../payments/payment.engine';
import {
  assertCanOperateSale,
  receivableReportScopeWhere,
} from '../sales/sale-access.policy';
import {
  assertRole,
  businessConflict,
  dec,
  nextDocumentNumber,
  R7_ACCOUNTING_READ,
  R7_ACCOUNTING_WRITE,
  round2,
  todayLima,
  ZERO,
} from './common';
import {
  AGING_BUCKETS,
  agingFor,
  dueDateFromTerms,
  optionalDateParam,
  paymentActiveAt,
  saleActiveAt,
} from './receivable-history';
import type { Actor } from './valuation-admin.service';

const SELLING_ROLES: readonly RoleName[] = [
  RoleName.ADMIN,
  RoleName.ACCOUNTANT,
  RoleName.SELLER,
];
/**
 * Matriz de R7 (§10): aplicar anticipos, crear ajustes comerciales y definir
 * vencimientos opera sobre una venta; ACCOUNTANT no las tiene (confirma
 * ajustes y lee).
 */
const SALE_OPERATION_ROLES: readonly RoleName[] = [
  RoleName.ADMIN,
  RoleName.SELLER,
];
const READ_ROLES: readonly RoleName[] = [
  ...R7_ACCOUNTING_READ,
  RoleName.SELLER,
];
const NOT_FOUND = 'Venta no encontrada';

/**
 * R7 (A, D-01, D-02, D-11): cuentas por cobrar integradas — anticipos de clientes (y su aplicación
 * mediante PaymentEngine), ajustes comerciales internos (no son notas de crédito electrónicas),
 * antigüedad por vencimiento, estado de cuenta del cliente y conciliación auxiliar↔mayor.
 */
@Injectable()
export class ReceivablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingEngine,
    private readonly payments: PaymentEngine,
    private readonly stock: StockMovementEngine,
    private readonly valuation: InventoryValuationEngine,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------ anticipos
  private async advanceBalance(
    tx: Prisma.TransactionClient | PrismaService,
    advanceId: string,
    amount: Prisma.Decimal,
  ): Promise<Prisma.Decimal> {
    const [applied, refunded] = await Promise.all([
      tx.payment.aggregate({
        where: { customerAdvanceId: advanceId, status: 'ACTIVE' },
        _sum: { amount: true },
      }),
      tx.customerAdvanceRefund.aggregate({
        where: { advanceId },
        _sum: { amount: true },
      }),
    ]);
    return amount
      .minus(dec(applied._sum.amount ?? 0))
      .minus(dec(refunded._sum.amount ?? 0));
  }

  async createAdvance(
    input: {
      customerId: string;
      receivedAt?: string;
      amount: string;
      originalAmount?: string;
      originalCurrencyCode?: string;
      exchangeRate?: string;
      paymentMethod: string;
      financialAccountId?: string;
      reference?: string;
      notes?: string;
      fiscalVoucherReference?: string;
      idempotencyKey?: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, SELLING_ROLES, 'registrar anticipos de clientes');
    const received = input.receivedAt ?? todayLima();
    if (!isValidDateOnly(received) || received > todayLima())
      throw new BadRequestException('Fecha de recepción inválida');
    const amount = dec(input.amount);
    if (amount.lessThanOrEqualTo(0))
      throw new BadRequestException('El importe debe ser positivo');
    return this.prisma.$transaction(async (tx) => {
      if (input.idempotencyKey) {
        const prior = await tx.customerAdvance.findUnique({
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
      const settings = await tx.accountingSettings.findUnique({
        where: { id: 'singleton' },
      });
      if (
        settings?.advanceTaxMode === null ||
        settings?.advanceTaxMode === undefined
      )
        throw businessConflict(
          'El contador debe definir el tratamiento del IGV de los anticipos antes de registrarlos',
          'ADVANCE_TAX_POLICY_MISSING',
        );
      const customer = await tx.customer.findUnique({
        where: { id: input.customerId },
        select: { id: true, isGeneric: true },
      });
      if (customer === null)
        throw new NotFoundException('Cliente no encontrado');
      if (customer.isGeneric)
        throw businessConflict(
          'No se registran anticipos a Público general',
          'ADVANCE_GENERIC_CUSTOMER',
        );
      const method = await tx.paymentMethod.findUnique({
        where: { code: input.paymentMethod.trim().toUpperCase() },
      });
      if (method === null || method.isSystem || !method.active)
        throw businessConflict(
          'Método de pago inválido o inactivo',
          'PAYMENT_METHOD_INVALID',
        );
      // Cuenta financiera: explícita > fondo del usuario > por defecto del método > cuenta de sistema.
      let faId = input.financialAccountId ?? null;
      if (faId === null) {
        const fund = await tx.financialAccount.findFirst({
          where: {
            type: 'SELLER_FUND',
            custodianUserId: actor.id,
            receivesCollections: true,
            status: 'ACTIVE',
          },
          select: { id: true },
        });
        faId = fund?.id ?? method.defaultFinancialAccountId;
      }
      const fa =
        faId === null
          ? null
          : await tx.financialAccount.findUnique({ where: { id: faId } });
      if (faId !== null && (fa === null || fa.status !== 'ACTIVE'))
        throw businessConflict(
          'Cuenta financiera inválida o inactiva',
          'FINANCIAL_ACCOUNT_INACTIVE',
        );
      const company = await tx.companySettings.findFirstOrThrow({
        select: { currencyCode: true, taxEnabled: true, taxRate: true },
      });
      let original: {
        amount: Prisma.Decimal;
        code: string;
        rate: Prisma.Decimal;
      } | null = null;
      if (fa !== null && fa.currencyCode !== company.currencyCode) {
        if (
          !input.originalAmount ||
          !input.exchangeRate ||
          input.originalCurrencyCode?.toUpperCase() !== fa.currencyCode
        )
          throw new BadRequestException(
            `La cuenta está en ${fa.currencyCode}: indique importe original, moneda y tipo de cambio`,
          );
        original = {
          amount: dec(input.originalAmount),
          code: fa.currencyCode,
          rate: dec(input.exchangeRate),
        };
        if (round2(original.amount.mul(original.rate)).comparedTo(amount) !== 0)
          throw new BadRequestException(
            'El equivalente funcional no coincide con importe original × tipo de cambio',
          );
      }
      const mode = settings.advanceTaxMode;
      let tax = ZERO;
      if (mode === AdvanceTaxMode.TAX_ON_RECEIPT) {
        if (!company.taxEnabled)
          throw businessConflict(
            'El IGV no está activo en la configuración de la empresa',
            'ADVANCE_TAX_DISABLED',
          );
        if (!input.fiscalVoucherReference?.trim())
          throw businessConflict(
            'Con IGV reconocido al recibir el anticipo debe registrar el comprobante fiscal emitido externamente (R7 no emite comprobantes electrónicos)',
            'ADVANCE_FISCAL_VOUCHER_REQUIRED',
          );
        const net = round2(
          amount.dividedBy(dec(1).plus(company.taxRate.dividedBy(100))),
        );
        tax = amount.minus(net);
      }
      const number = await nextDocumentNumber(tx, 'CUSTOMER_ADVANCE', 'ANC');
      const row = await tx.customerAdvance.create({
        data: {
          number,
          customerId: customer.id,
          receivedAt: new Date(`${received}T00:00:00.000Z`),
          amount,
          originalAmount: original?.amount ?? null,
          originalCurrencyCode: original?.code ?? null,
          exchangeRate: original?.rate ?? null,
          taxMode: mode,
          taxAmount: tax,
          fiscalVoucherReference: input.fiscalVoucherReference?.trim() ?? null,
          paymentMethodId: method.id,
          financialAccountId: fa?.id ?? null,
          reference: input.reference ?? null,
          notes: input.notes ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          createdByUserId: actor.id,
        },
        select: { id: true },
      });
      const cashLine =
        fa !== null
          ? { accountId: fa.accountId }
          : {
              systemKey:
                method.accountingDestination === 'BANK'
                  ? AccountingSystemKey.BANK
                  : AccountingSystemKey.CASH,
            };
      await this.accounting.postGeneric(tx, {
        sourceType: AccountingSourceType.CUSTOMER_ADVANCE,
        sourceId: row.id,
        description: `Anticipo de cliente ${number}`,
        accountingDateOnly: received,
        actorUserId: actor.id,
        ipAddress: actor.ip,
        lines: [
          { ...cashLine, debitAmount: amount, creditAmount: ZERO },
          {
            systemKey: AccountingSystemKey.CUSTOMER_ADVANCES,
            debitAmount: ZERO,
            creditAmount: amount.minus(tax),
          },
          {
            systemKey: AccountingSystemKey.VAT_PAYABLE,
            debitAmount: ZERO,
            creditAmount: tax,
          },
        ],
      });
      await this.audit.record({
        userId: actor.id,
        module: 'RECEIVABLES',
        action: AuditAction.CUSTOMER_ADVANCE_CREATED,
        entityType: 'CustomerAdvance',
        entityId: row.id,
        description: `Anticipo ${number} registrado`,
        metadata: { documentId: row.id, number, kind: mode },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        id: row.id,
        number,
        replay: false,
        taxMode: mode,
        taxAmount: tax.toFixed(2),
      };
    });
  }

  async listAdvances(
    query: { customerId?: string },
    role: RoleName,
    user: { id: string },
  ): Promise<Record<string, unknown>[]> {
    assertRole(role, READ_ROLES, 'consultar anticipos');
    const rows = await this.prisma.customerAdvance.findMany({
      where: {
        ...(query.customerId ? { customerId: query.customerId } : {}),
        ...(role === RoleName.SELLER ? { createdByUserId: user.id } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { customer: { select: { name: true } } },
    });
    const out: Record<string, unknown>[] = [];
    for (const r of rows) {
      out.push({
        id: r.id,
        number: r.number,
        status: r.status,
        customerId: r.customerId,
        customer: r.customer.name,
        receivedAt: r.receivedAt.toISOString().slice(0, 10),
        amount: r.amount.toFixed(2),
        taxMode: r.taxMode,
        taxAmount: r.taxAmount.toFixed(2),
        balance:
          r.status === 'CONFIRMED'
            ? (await this.advanceBalance(this.prisma, r.id, r.amount)).toFixed(
                2,
              )
            : '0.00',
        fiscalVoucherReference: r.fiscalVoucherReference,
        isCredit: r.sourceSalesAdjustmentId !== null,
      });
    }
    return out;
  }

  async applyAdvance(
    advanceId: string,
    input: { saleId: string; amount: string },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, SALE_OPERATION_ROLES, 'aplicar anticipos');
    const amount = dec(input.amount);
    if (amount.lessThanOrEqualTo(0))
      throw new BadRequestException('El importe debe ser positivo');
    return this.prisma.$transaction(async (tx) => {
      const adv = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM customer_advances WHERE id = ${advanceId}::uuid FOR UPDATE`);
      if (adv[0] === undefined)
        throw new NotFoundException('Anticipo no encontrado');
      const advance = await tx.customerAdvance.findUniqueOrThrow({
        where: { id: advanceId },
      });
      const saleRows = await tx.$queryRaw<
        {
          id: string;
          seller_id: string;
          status: string;
          total: Prisma.Decimal;
          number: string;
          customer_id: string;
        }[]
      >(
        Prisma.sql`SELECT id, seller_id, status::text, total, number, customer_id FROM sales WHERE id = ${input.saleId}::uuid FOR UPDATE`,
      );
      const sale = saleRows[0];
      if (sale === undefined) throw new NotFoundException(NOT_FOUND);
      assertCanOperateSale(
        { id: actor.id, role: actor.role },
        sale.seller_id,
        NOT_FOUND,
      );
      if (advance.status !== 'CONFIRMED')
        throw businessConflict(
          'El anticipo no está vigente',
          'ADVANCE_NOT_ACTIVE',
        );
      if (sale.status !== SaleStatus.ACTIVE)
        throw businessConflict('La venta no está vigente', 'SALE_NOT_ACTIVE');
      if (sale.customer_id !== advance.customerId)
        throw businessConflict(
          'El anticipo pertenece a otro cliente',
          'ADVANCE_CUSTOMER_MISMATCH',
        );
      if (
        actor.role === RoleName.SELLER &&
        advance.createdByUserId !== actor.id &&
        sale.seller_id !== actor.id
      )
        throw new NotFoundException(NOT_FOUND);
      const balance = await this.advanceBalance(tx, advanceId, advance.amount);
      if (amount.greaterThan(balance))
        throw businessConflict(
          'El importe supera el saldo del anticipo',
          'ADVANCE_BALANCE_EXCEEDED',
        );
      const paid = await this.payments.sumActiveForSale(tx, sale.id);
      if (amount.greaterThan(dec(sale.total).minus(paid)))
        throw businessConflict(
          'El importe supera el saldo pendiente de la venta',
          'SALE_BALANCE_EXCEEDED',
        );
      const taxPart = advance.taxAmount.isZero()
        ? ZERO
        : round2(amount.mul(advance.taxAmount).dividedBy(advance.amount));
      const payment = await this.payments.registerCreditApplication(tx, {
        saleId: sale.id,
        saleNumber: sale.number,
        methodCode: 'ADVANCE_APPLICATION',
        amount,
        customerAdvanceId: advanceId,
        actorUserId: actor.id,
        ipAddress: actor.ip,
        lines: [
          {
            systemKey: AccountingSystemKey.CUSTOMER_ADVANCES,
            debitAmount: amount.minus(taxPart),
            creditAmount: ZERO,
          },
          {
            systemKey: AccountingSystemKey.VAT_PAYABLE,
            debitAmount: taxPart,
            creditAmount: ZERO,
          },
          {
            systemKey: AccountingSystemKey.ACCOUNTS_RECEIVABLE,
            debitAmount: ZERO,
            creditAmount: amount,
          },
        ],
      });
      await this.payments.recalculateSaleSummary(tx, sale.id, dec(sale.total));
      await this.audit.record({
        userId: actor.id,
        module: 'RECEIVABLES',
        action: AuditAction.CUSTOMER_ADVANCE_APPLIED,
        entityType: 'CustomerAdvance',
        entityId: advanceId,
        description: `Anticipo ${advance.number} aplicado a la venta ${sale.number}`,
        metadata: { documentId: advanceId, number: advance.number },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        paymentId: payment.id,
        advanceBalance: balance.minus(amount).toFixed(2),
      };
    });
  }

  async refundAdvance(
    advanceId: string,
    input: {
      amount: string;
      reason: string;
      paymentMethod: string;
      financialAccountId?: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'devolver anticipos');
    const amount = dec(input.amount);
    if (amount.lessThanOrEqualTo(0))
      throw new BadRequestException('El importe debe ser positivo');
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM customer_advances WHERE id = ${advanceId}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Anticipo no encontrado');
      const advance = await tx.customerAdvance.findUniqueOrThrow({
        where: { id: advanceId },
      });
      if (advance.status !== 'CONFIRMED')
        throw businessConflict(
          'El anticipo no está vigente',
          'ADVANCE_NOT_ACTIVE',
        );
      if (advance.taxAmount.greaterThan(0))
        throw businessConflict(
          'El anticipo reconoció IGV al recibirse: su devolución requiere una nota de crédito (Nivel 3, fuera de R7)',
          'ADVANCE_REFUND_REQUIRES_CREDIT_NOTE',
        );
      const balance = await this.advanceBalance(tx, advanceId, advance.amount);
      if (amount.greaterThan(balance))
        throw businessConflict(
          'El importe supera el saldo del anticipo',
          'ADVANCE_BALANCE_EXCEEDED',
        );
      const method = await tx.paymentMethod.findUnique({
        where: { code: input.paymentMethod.trim().toUpperCase() },
      });
      if (method === null || method.isSystem || !method.active)
        throw businessConflict(
          'Método de pago inválido',
          'PAYMENT_METHOD_INVALID',
        );
      const faId = input.financialAccountId ?? method.defaultFinancialAccountId;
      const fa = faId
        ? await tx.financialAccount.findUnique({ where: { id: faId } })
        : null;
      if (
        fa !== null &&
        fa.currencyCode !== advance.originalCurrencyCode &&
        fa.currencyCode !==
          (await tx.companySettings.findFirstOrThrow()).currencyCode
      )
        throw businessConflict(
          'Moneda de la cuenta no coincide',
          'FINANCIAL_ACCOUNT_CURRENCY',
        );
      const refund = await tx.customerAdvanceRefund.create({
        data: {
          advanceId,
          refundedAt: new Date(`${todayLima()}T00:00:00.000Z`),
          amount,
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
        sourceType: AccountingSourceType.CUSTOMER_ADVANCE_REFUND,
        sourceId: refund.id,
        description: `Devolución de anticipo ${advance.number}`,
        accountingDateOnly: todayLima(),
        actorUserId: actor.id,
        ipAddress: actor.ip,
        lines: [
          {
            systemKey: AccountingSystemKey.CUSTOMER_ADVANCES,
            debitAmount: amount,
            creditAmount: ZERO,
          },
          { ...cash, debitAmount: ZERO, creditAmount: amount },
        ],
      });
      await this.audit.record({
        userId: actor.id,
        module: 'RECEIVABLES',
        action: AuditAction.CUSTOMER_ADVANCE_REFUNDED,
        entityType: 'CustomerAdvance',
        entityId: advanceId,
        description: `Anticipo ${advance.number} devuelto`,
        metadata: {
          documentId: advanceId,
          number: advance.number,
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

  async cancelAdvance(
    advanceId: string,
    reason: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'anular anticipos');
    if (reason.trim().length < 10)
      throw businessConflict(
        'Indique el motivo (mínimo 10 caracteres)',
        'REVERSAL_REASON_REQUIRED',
      );
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM customer_advances WHERE id = ${advanceId}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Anticipo no encontrado');
      const advance = await tx.customerAdvance.findUniqueOrThrow({
        where: { id: advanceId },
      });
      if (advance.status !== 'CONFIRMED')
        throw businessConflict(
          'El anticipo ya está anulado',
          'ADVANCE_NOT_ACTIVE',
        );
      const used =
        (await tx.payment.count({
          where: { customerAdvanceId: advanceId, status: 'ACTIVE' },
        })) + (await tx.customerAdvanceRefund.count({ where: { advanceId } }));
      if (used > 0)
        throw businessConflict(
          'El anticipo tiene aplicaciones o devoluciones vigentes',
          'ADVANCE_IN_USE',
        );
      const matched = await tx.bankReconciliationMatch.count({
        where: {
          sourceKind: 'CUSTOMER_ADVANCE',
          sourceId: advanceId,
          cancelledAt: null,
        },
      });
      if (matched > 0)
        throw businessConflict(
          'El anticipo está conciliado con un extracto',
          'ADVANCE_MATCHED',
        );
      await this.accounting.reverseOriginalForSource(tx, {
        sourceType: AccountingSourceType.CUSTOMER_ADVANCE,
        sourceId: advanceId,
        sourceNumber: advance.number,
        postedAt: new Date(),
        actorUserId: actor.id,
        ipAddress: actor.ip,
      });
      await tx.customerAdvance.update({
        where: { id: advanceId },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledByUserId: actor.id,
          cancellationReason: reason.slice(0, 200),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'RECEIVABLES',
        action: AuditAction.CUSTOMER_ADVANCE_CANCELLED,
        entityType: 'CustomerAdvance',
        entityId: advanceId,
        description: `Anticipo ${advance.number} anulado`,
        metadata: { documentId: advanceId, number: advance.number, reason },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: advanceId, status: 'CANCELLED' };
    });
  }

  // ------------------------------------------------------------------ ajustes comerciales internos
  private taxRatio(sale: {
    taxAmount: Prisma.Decimal;
    total: Prisma.Decimal;
  }): Prisma.Decimal {
    return sale.total.isZero() ? ZERO : sale.taxAmount.dividedBy(sale.total);
  }

  async createAdjustment(
    input: {
      saleId: string;
      type: 'RETURN' | 'PRICE_ADJUSTMENT';
      reason: string;
      lines: {
        saleItemId: string;
        quantity?: string;
        amount?: string;
        returnToStock?: boolean;
        locationId?: string;
      }[];
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      SALE_OPERATION_ROLES,
      'solicitar ajustes comerciales',
    );
    if (input.reason.trim().length < 10)
      throw new BadRequestException('Indique el motivo (mínimo 10 caracteres)');
    return this.prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findUnique({
        where: { id: input.saleId },
        include: {
          items: {
            select: {
              id: true,
              productId: true,
              quantity: true,
              lineTotal: true,
            },
          },
        },
      });
      if (sale === null) throw new NotFoundException(NOT_FOUND);
      assertCanOperateSale(
        { id: actor.id, role: actor.role },
        sale.sellerId,
        NOT_FOUND,
      );
      if (sale.status !== SaleStatus.ACTIVE)
        throw businessConflict('La venta no está vigente', 'SALE_NOT_ACTIVE');
      const accepted = await tx.electronicDocument.count({
        where: { saleId: sale.id, status: 'ACCEPTED' },
      });
      if (accepted > 0)
        throw businessConflict(
          'La venta tiene un comprobante aceptado: la corrección fiscal requiere notas de crédito (Nivel 3); este ajuste interno no la reemplaza',
          'ELECTRONIC_DOCUMENT_ACCEPTED',
        );
      const ratio = this.taxRatio(sale);
      let total = ZERO;
      const lines: Prisma.SalesAdjustmentLineCreateWithoutAdjustmentInput[] =
        [];
      for (const l of input.lines) {
        const item = sale.items.find((i) => i.id === l.saleItemId);
        if (item === undefined)
          throw new BadRequestException('Línea de venta inexistente');
        if (input.type === 'RETURN') {
          const qty = dec(l.quantity ?? 0);
          if (qty.lessThanOrEqualTo(0))
            throw new BadRequestException('Cantidad inválida');
          const prior = await tx.salesAdjustmentLine.aggregate({
            where: {
              saleItemId: item.id,
              adjustment: {
                type: 'RETURN',
                status: { in: ['DRAFT', 'CONFIRMED'] },
              },
            },
            _sum: { quantity: true },
          });
          if (
            qty.plus(dec(prior._sum.quantity ?? 0)).greaterThan(item.quantity)
          )
            throw businessConflict(
              'La cantidad devuelta supera lo vendido',
              'RETURN_EXCEEDS_SOLD',
            );
          const lineTotal = round2(
            item.lineTotal.mul(qty).dividedBy(item.quantity),
          );
          if (l.returnToStock) {
            const p = await tx.product.findUniqueOrThrow({
              where: { id: item.productId },
              select: { isInventoryTracked: true, valuationMethod: true },
            });
            if (!p.isInventoryTracked)
              throw new BadRequestException(
                'El producto no controla inventario',
              );
            if (p.valuationMethod !== null) {
              // Producto valorizado: la devolución reingresa al costo de la venta original (debe existir).
              const costed = await tx.inventoryValuation.count({
                where: {
                  saleItemId: item.id,
                  sourceType: 'SALE',
                  eventType: 'ORIGINAL',
                  reversedByValuation: null,
                },
              });
              if (costed === 0)
                throw businessConflict(
                  'La venta no registró costo para este producto: no puede devolverse a stock sin inventar un costo; use una solicitud de ajuste de inventario con su costo',
                  'RETURN_WITHOUT_ORIGINAL_COST',
                );
            }
          }
          total = total.plus(lineTotal);
          lines.push({
            saleItem: { connect: { id: item.id } },
            quantity: qty,
            netAmount: lineTotal,
            returnToStock: l.returnToStock ?? false,
            ...(l.locationId
              ? { location: { connect: { id: l.locationId } } }
              : {}),
          });
        } else {
          const amt = dec(l.amount ?? 0);
          if (amt.lessThanOrEqualTo(0) || amt.greaterThan(item.lineTotal))
            throw new BadRequestException('Importe de ajuste inválido');
          total = total.plus(amt);
          lines.push({
            saleItem: { connect: { id: item.id } },
            quantity: dec(1),
            netAmount: amt,
            returnToStock: false,
          });
        }
      }
      if (total.lessThanOrEqualTo(0))
        throw new BadRequestException('El ajuste debe tener importe');
      const tax = round2(total.mul(ratio));
      const number = await nextDocumentNumber(tx, 'SALES_ADJUSTMENT', 'AJV');
      const row = await tx.salesAdjustment.create({
        data: {
          number,
          type: input.type,
          saleId: sale.id,
          reason: input.reason.trim().slice(0, 300),
          netAmount: total.minus(tax),
          taxAmount: tax,
          totalAmount: total,
          createdByUserId: actor.id,
          lines: { create: lines },
        },
        select: { id: true },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'RECEIVABLES',
        action: AuditAction.SALES_ADJUSTMENT_CREATED,
        entityType: 'SalesAdjustment',
        entityId: row.id,
        description: `Ajuste comercial ${number} creado (documento interno)`,
        metadata: { documentId: row.id, number, kind: input.type },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: row.id, number, status: 'DRAFT', total: total.toFixed(2) };
    });
  }

  async confirmAdjustment(
    id: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'confirmar ajustes comerciales',
    );
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<
        { sale_id: string; status: string }[]
      >(Prisma.sql`
        SELECT sale_id, status::text FROM sales_adjustments WHERE id = ${id}::uuid FOR UPDATE`);
      if (lock[0] === undefined)
        throw new NotFoundException('Ajuste no encontrado');
      if (lock[0].status !== 'DRAFT')
        throw businessConflict(
          'El ajuste ya fue resuelto',
          'ADJUSTMENT_ALREADY_RESOLVED',
        );
      const adj = await tx.salesAdjustment.findUniqueOrThrow({
        where: { id },
        include: { lines: true },
      });
      const saleRows = await tx.$queryRaw<
        {
          id: string;
          status: string;
          total: Prisma.Decimal;
          number: string;
          seller_id: string;
          customer_id: string;
        }[]
      >(
        Prisma.sql`SELECT id, status::text, total, number, seller_id, customer_id FROM sales WHERE id = ${adj.saleId}::uuid FOR UPDATE`,
      );
      const sale = saleRows[0];
      if (sale.status !== SaleStatus.ACTIVE)
        throw businessConflict('La venta no está vigente', 'SALE_NOT_ACTIVE');
      const accepted = await tx.electronicDocument.count({
        where: { saleId: sale.id, status: 'ACCEPTED' },
      });
      if (accepted > 0)
        throw businessConflict(
          'La venta tiene un comprobante aceptado',
          'ELECTRONIC_DOCUMENT_ACCEPTED',
        );
      // Devolución física: productos sin valorización solo mueven stock; los valorizados reingresan al costo
      // de la venta original (promedio o capas FIFO) y revierten el costo de ventas.
      const costByInventoryAccount = new Map<string, Prisma.Decimal>();
      const returnLines = adj.lines
        .filter((x) => x.returnToStock)
        .sort((a, b) => a.id.localeCompare(b.id));
      for (const l of returnLines) {
        const item = await tx.saleItem.findUniqueOrThrow({
          where: { id: l.saleItemId },
          select: { productId: true },
        });
        const movement = await this.stock.apply(tx, {
          productId: item.productId,
          quantity: l.quantity,
          movementType: InventoryMovementType.ENTRY,
          origin: InventoryMovementOrigin.MANUAL,
          reason: `Devolución ${adj.number}`,
          notes: null,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          referenceType: 'SalesAdjustment',
          referenceId: adj.id,
          locationId: l.locationId ?? undefined,
        });
        const costed = await this.valuation.recordSaleReturn(tx, {
          productId: item.productId,
          saleItemId: l.saleItemId,
          quantity: l.quantity,
          salesAdjustmentLineId: l.id,
          inventoryMovementId: movement.id,
          actorUserId: actor.id,
        });
        if (costed !== null && costed.totalCost.greaterThan(0)) {
          const accountId = await resolveInventoryAccountId(tx, item.productId);
          costByInventoryAccount.set(
            accountId,
            (costByInventoryAccount.get(accountId) ?? ZERO).plus(
              costed.totalCost,
            ),
          );
        }
      }
      if (costByInventoryAccount.size > 0) {
        let totalCost = ZERO;
        const costLines: Parameters<
          AccountingEngine['postGeneric']
        >[1]['lines'] = [];
        for (const [accountId, amount] of costByInventoryAccount.entries()) {
          totalCost = totalCost.plus(amount);
          costLines.push({
            accountId,
            debitAmount: amount,
            creditAmount: ZERO,
          });
        }
        costLines.push({
          systemKey: AccountingSystemKey.COST_OF_GOODS_SOLD,
          debitAmount: ZERO,
          creditAmount: totalCost,
        });
        await this.accounting.postGeneric(tx, {
          sourceType: AccountingSourceType.SALES_ADJUSTMENT,
          sourceId: adj.id,
          description: `Reversión de costo de ventas por devolución ${adj.number}`,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          lines: costLines,
        });
      }
      const paid = await this.payments.sumActiveForSale(tx, sale.id);
      const balance = dec(sale.total).minus(paid);
      const applied = Prisma.Decimal.min(adj.totalAmount, balance);
      const credit = adj.totalAmount.minus(applied);
      const ratio = adj.totalAmount.isZero()
        ? ZERO
        : adj.taxAmount.dividedBy(adj.totalAmount);
      const taxApplied = round2(applied.mul(ratio));
      if (applied.greaterThan(0)) {
        await this.payments.registerCreditApplication(tx, {
          saleId: sale.id,
          saleNumber: sale.number,
          methodCode: 'SALES_ADJUSTMENT_CREDIT',
          amount: applied,
          salesAdjustmentId: adj.id,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          lines: [
            {
              systemKey: AccountingSystemKey.SALES_RETURNS,
              debitAmount: applied.minus(taxApplied),
              creditAmount: ZERO,
            },
            {
              systemKey: AccountingSystemKey.VAT_PAYABLE,
              debitAmount: taxApplied,
              creditAmount: ZERO,
            },
            {
              systemKey: AccountingSystemKey.ACCOUNTS_RECEIVABLE,
              debitAmount: ZERO,
              creditAmount: applied,
            },
          ],
        });
        await this.payments.recalculateSaleSummary(
          tx,
          sale.id,
          dec(sale.total),
        );
      }
      if (credit.greaterThan(0)) {
        const method = await tx.paymentMethod.findUniqueOrThrow({
          where: { code: 'SALES_ADJUSTMENT_CREDIT' },
        });
        const taxCredit = adj.taxAmount.minus(taxApplied);
        const advNumber = await nextDocumentNumber(
          tx,
          'CUSTOMER_ADVANCE',
          'ANC',
        );
        const adv = await tx.customerAdvance.create({
          data: {
            number: advNumber,
            customerId: sale.customer_id,
            receivedAt: new Date(`${todayLima()}T00:00:00.000Z`),
            amount: credit,
            taxMode: 'DEFER_TO_SALE',
            taxAmount: ZERO,
            paymentMethodId: method.id,
            sourceSalesAdjustmentId: adj.id,
            notes: `Saldo a favor del ajuste ${adj.number}`,
            createdByUserId: actor.id,
          },
          select: { id: true },
        });
        await this.accounting.postGeneric(tx, {
          sourceType: AccountingSourceType.CUSTOMER_ADVANCE,
          sourceId: adv.id,
          description: `Saldo a favor por ajuste ${adj.number}`,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          lines: [
            {
              systemKey: AccountingSystemKey.SALES_RETURNS,
              debitAmount: credit.minus(taxCredit),
              creditAmount: ZERO,
            },
            {
              systemKey: AccountingSystemKey.VAT_PAYABLE,
              debitAmount: taxCredit,
              creditAmount: ZERO,
            },
            {
              systemKey: AccountingSystemKey.CUSTOMER_ADVANCES,
              debitAmount: ZERO,
              creditAmount: credit,
            },
          ],
        });
      }
      await tx.salesAdjustment.update({
        where: { id },
        data: {
          status: 'CONFIRMED',
          confirmedAt: new Date(),
          confirmedByUserId: actor.id,
          appliedToBalance: applied,
          creditedToCustomer: credit,
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'RECEIVABLES',
        action: AuditAction.SALES_ADJUSTMENT_CONFIRMED,
        entityType: 'SalesAdjustment',
        entityId: id,
        description: `Ajuste comercial ${adj.number} confirmado`,
        metadata: { documentId: id, number: adj.number },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        id,
        status: 'CONFIRMED',
        appliedToBalance: applied.toFixed(2),
        creditedToCustomer: credit.toFixed(2),
      };
    });
  }

  async cancelAdjustment(
    id: string,
    reason: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_ACCOUNTING_WRITE, 'anular ajustes comerciales');
    if (reason.trim().length < 10)
      throw businessConflict(
        'Indique el motivo (mínimo 10 caracteres)',
        'REVERSAL_REASON_REQUIRED',
      );
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ status: string }[]>(
        Prisma.sql`SELECT status::text FROM sales_adjustments WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Ajuste no encontrado');
      const adj = await tx.salesAdjustment.findUniqueOrThrow({
        where: { id },
        include: { lines: true },
      });
      if (adj.status === 'CANCELLED')
        throw businessConflict(
          'El ajuste ya está anulado',
          'ADJUSTMENT_ALREADY_RESOLVED',
        );
      if (adj.status === 'DRAFT') {
        await tx.salesAdjustment.update({
          where: { id },
          data: {
            status: 'CANCELLED',
            cancelledAt: new Date(),
            cancellationReason: reason.slice(0, 200),
          },
        });
        return { id, status: 'CANCELLED' };
      }
      // Devolución física: se retira del stock (el motor valida disponibilidad), se reversa el costo y el asiento.
      for (const l of adj.lines
        .filter((x) => x.returnToStock)
        .sort((a, b) => a.id.localeCompare(b.id))) {
        const item = await tx.saleItem.findUniqueOrThrow({
          where: { id: l.saleItemId },
          select: { productId: true },
        });
        const movement = await this.stock.apply(tx, {
          productId: item.productId,
          quantity: l.quantity,
          movementType: InventoryMovementType.EXIT,
          origin: InventoryMovementOrigin.MANUAL,
          reason: `Anulación de devolución ${adj.number}`,
          notes: null,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          referenceType: 'SalesAdjustment',
          referenceId: adj.id,
          locationId: l.locationId ?? undefined,
        });
        await this.valuation.reverseSaleReturn(tx, {
          salesAdjustmentLineId: l.id,
          newInventoryMovementId: movement.id,
          actorUserId: actor.id,
        });
      }
      const costEntry = await tx.accountingEntry.findFirst({
        where: {
          sourceType: AccountingSourceType.SALES_ADJUSTMENT,
          sourceId: id,
          eventType: 'ORIGINAL',
        },
        select: { id: true },
      });
      if (costEntry !== null)
        await this.accounting.reverseOriginalForSource(tx, {
          sourceType: AccountingSourceType.SALES_ADJUSTMENT,
          sourceId: id,
          sourceNumber: adj.number,
          postedAt: new Date(),
          actorUserId: actor.id,
          ipAddress: actor.ip,
        });
      const saleRows = await tx.$queryRaw<
        { total: Prisma.Decimal; number: string }[]
      >(
        Prisma.sql`SELECT total, number FROM sales WHERE id = ${adj.saleId}::uuid FOR UPDATE`,
      );
      const payment = await tx.payment.findFirst({
        where: { salesAdjustmentId: id, status: 'ACTIVE' },
      });
      if (payment !== null)
        await this.payments.cancel(tx, {
          saleId: adj.saleId,
          saleNumber: saleRows[0].number,
          paymentId: payment.id,
          reason: `Anulación de ajuste ${adj.number}`,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          bypassCreditGuard: true,
        });
      const credit = await tx.customerAdvance.findUnique({
        where: { sourceSalesAdjustmentId: id },
      });
      if (credit !== null) {
        const used =
          (await tx.payment.count({
            where: { customerAdvanceId: credit.id, status: 'ACTIVE' },
          })) +
          (await tx.customerAdvanceRefund.count({
            where: { advanceId: credit.id },
          }));
        if (used > 0)
          throw businessConflict(
            'El saldo a favor ya fue aplicado o devuelto',
            'ADVANCE_IN_USE',
          );
        await this.accounting.reverseOriginalForSource(tx, {
          sourceType: AccountingSourceType.CUSTOMER_ADVANCE,
          sourceId: credit.id,
          sourceNumber: credit.number,
          postedAt: new Date(),
          actorUserId: actor.id,
          ipAddress: actor.ip,
        });
        await tx.customerAdvance.update({
          where: { id: credit.id },
          data: {
            status: 'CANCELLED',
            cancelledAt: new Date(),
            cancelledByUserId: actor.id,
            cancellationReason: reason.slice(0, 200),
          },
        });
      }
      await this.payments.recalculateSaleSummary(
        tx,
        adj.saleId,
        dec(saleRows[0].total),
      );
      await tx.salesAdjustment.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancellationReason: reason.slice(0, 200),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'RECEIVABLES',
        action: AuditAction.SALES_ADJUSTMENT_CANCELLED,
        entityType: 'SalesAdjustment',
        entityId: id,
        description: `Ajuste comercial ${adj.number} anulado`,
        metadata: { documentId: id, number: adj.number, reason },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id, status: 'CANCELLED' };
    });
  }

  async listAdjustments(
    role: RoleName,
    user: { id: string },
  ): Promise<Record<string, unknown>[]> {
    assertRole(role, READ_ROLES, 'consultar ajustes comerciales');
    const rows = await this.prisma.salesAdjustment.findMany({
      where: role === RoleName.SELLER ? { sale: { sellerId: user.id } } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { sale: { select: { number: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      status: r.status,
      type: r.type,
      saleNumber: r.sale.number,
      saleId: r.saleId,
      total: r.totalAmount.toFixed(2),
      appliedToBalance: r.appliedToBalance.toFixed(2),
      creditedToCustomer: r.creditedToCustomer.toFixed(2),
      reason: r.reason,
      label: 'Documento interno — no es una nota de crédito electrónica',
    }));
  }

  /** Define el plazo/vencimiento de una venta a crédito (nunca modifica montos ni asientos). */
  async setDueDate(
    saleId: string,
    input: { dueDate?: string; paymentTermsDays?: number },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, SALE_OPERATION_ROLES, 'definir vencimientos');
    return this.prisma.$transaction(async (tx) => {
      // Lock de la venta: el valor anterior auditado es el realmente reemplazado.
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM sales WHERE id = ${saleId}::uuid FOR UPDATE`,
      );
      const sale = await tx.sale.findUnique({
        where: { id: saleId },
        select: {
          number: true,
          sellerId: true,
          confirmedAt: true,
          status: true,
          dueDate: true,
        },
      });
      if (sale === null) throw new NotFoundException(NOT_FOUND);
      assertCanOperateSale(
        { id: actor.id, role: actor.role },
        sale.sellerId,
        NOT_FOUND,
      );
      if (sale.status !== 'ACTIVE')
        throw businessConflict('La venta no está vigente', 'SALE_NOT_ACTIVE');
      const saleDate = businessToday(sale.confirmedAt);
      let dueDate: string;
      let days: number | null = null;
      if (input.dueDate !== undefined) {
        if (!isValidDateOnly(input.dueDate))
          throw new BadRequestException('Fecha de vencimiento inválida');
        dueDate = input.dueDate;
      } else if (
        input.paymentTermsDays !== undefined &&
        input.paymentTermsDays >= 0
      ) {
        days = input.paymentTermsDays;
        dueDate = dueDateFromTerms(sale.confirmedAt, days);
      } else
        throw new BadRequestException(
          'Indique fecha de vencimiento o plazo en días',
        );
      if (dueDate < saleDate)
        throw new BadRequestException(
          'El vencimiento no puede ser anterior a la venta',
        );
      const due = new Date(`${dueDate}T00:00:00.000Z`);
      await tx.sale.update({
        where: { id: saleId },
        data: { dueDate: due, paymentTermsDays: days },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'RECEIVABLES',
        action: AuditAction.SALE_DUE_DATE_CHANGED,
        entityType: 'Sale',
        entityId: saleId,
        description: `Vencimiento de la venta ${sale.number} definido`,
        metadata: {
          saleNumber: sale.number,
          previousDueDate: sale.dueDate?.toISOString().slice(0, 10) ?? null,
          dueDate,
          paymentTermsDays: days,
        },
        ipAddress: actor.ip,
        client: tx,
      });
      return { saleId, dueDate, paymentTermsDays: days };
    });
  }

  // ------------------------------------------------------------------ antigüedad, estado de cuenta, conciliación
  /**
   * Antigüedad a una fecha de corte INCLUSIVA (todo el día en America/Lima). El
   * saldo se reconstruye con los hechos registrados: total de la venta menos los
   * Payment vigentes al corte (cobros, anticipos aplicados y créditos por
   * ajustes/devoluciones son todos Payment: no se restan dos veces). Nunca usa
   * Sale.status/balanceDue, que describen solo el estado actual.
   * El vencimiento es el vigente: el sistema no guarda su historial.
   */
  async aging(
    query: { customerId?: string; asOf?: string },
    role: RoleName,
    user: { id: string },
  ): Promise<Record<string, unknown>> {
    assertRole(
      role,
      READ_ROLES,
      'consultar la antigüedad de cuentas por cobrar',
    );
    const asOf = optionalDateParam(query.asOf, 'asOf') ?? todayLima();
    const scope = receivableReportScopeWhere({ id: user.id, role });
    if (scope === null) return { rows: [], totals: {} };
    const end = endOfBusinessDayExclusiveUtc(asOf);
    const sales = await this.prisma.$transaction(
      (tx) =>
        tx.sale.findMany({
          where: {
            ...scope,
            ...(query.customerId ? { customerId: query.customerId } : {}),
            ...saleActiveAt(end),
          },
          select: {
            id: true,
            number: true,
            customerId: true,
            customerName: true,
            dueDate: true,
            total: true,
            payments: {
              where: paymentActiveAt(end),
              select: { amount: true },
            },
          },
          orderBy: [{ confirmedAt: 'asc' }, { id: 'asc' }],
        }),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    const totals: Record<string, Prisma.Decimal> = Object.fromEntries(
      AGING_BUCKETS.map((b) => [b, ZERO]),
    );
    const rows: Record<string, unknown>[] = [];
    let total = ZERO;
    for (const s of sales) {
      const balance = s.payments.reduce(
        (rest, p) => rest.minus(p.amount),
        s.total,
      );
      if (balance.lessThanOrEqualTo(0)) continue;
      const dueDate = s.dueDate?.toISOString().slice(0, 10) ?? null;
      const { bucket, daysPastDue } = agingFor(asOf, dueDate);
      totals[bucket] = totals[bucket].plus(balance);
      total = total.plus(balance);
      rows.push({
        saleId: s.id,
        number: s.number,
        customerId: s.customerId,
        customer: s.customerName,
        dueDate,
        hasDefinedDueDate: dueDate !== null,
        daysPastDue,
        bucket,
        balanceDue: balance.toFixed(2),
      });
    }
    return {
      asOf,
      rows,
      totals: Object.fromEntries(
        Object.entries(totals).map(([k, v]) => [k, v.toFixed(2)]),
      ),
      total: total.toFixed(2),
    };
  }

  /**
   * Estado de cuenta del intervalo [from, to] (días de Lima, inclusivos):
   * saldo inicial + movimientos del intervalo = saldo final al cierre de `to`.
   * Los anticipos disponibles también son los de `to`.
   */
  async customerStatement(
    customerId: string,
    query: { from?: string; to?: string },
    role: RoleName,
    user: { id: string },
  ): Promise<Record<string, unknown>> {
    assertRole(role, READ_ROLES, 'consultar el estado de cuenta del cliente');
    const from = optionalDateParam(query.from, 'from');
    const to = optionalDateParam(query.to, 'to') ?? todayLima();
    if (from !== undefined && from > to)
      throw new BadRequestException('from no puede ser posterior a to');
    const scope = receivableReportScopeWhere({ id: user.id, role });
    if (scope === null) throw new NotFoundException('Cliente no encontrado');
    const start = from === undefined ? null : startOfBusinessDayUtc(from);
    const end = endOfBusinessDayExclusiveUtc(to);

    const { customer, sales, advances } = await this.prisma.$transaction(
      async (tx) => {
        const customer = await tx.customer.findUnique({
          where: { id: customerId },
          select: { id: true, name: true },
        });
        if (customer === null)
          throw new NotFoundException('Cliente no encontrado');
        const sales = await tx.sale.findMany({
          where: { ...scope, customerId, confirmedAt: { lt: end } },
          include: {
            payments: { orderBy: [{ paidAt: 'asc' }, { id: 'asc' }] },
          },
          orderBy: [{ confirmedAt: 'asc' }, { id: 'asc' }],
        });
        const advances = await tx.customerAdvance.findMany({
          where: {
            customerId,
            status: { not: 'DRAFT' },
            receivedAt: { lte: new Date(`${to}T00:00:00.000Z`) },
            OR: [{ cancelledAt: null }, { cancelledAt: { gte: end } }],
            ...(role === RoleName.SELLER ? { createdByUserId: user.id } : {}),
          },
          select: {
            amount: true,
            payments: {
              where: paymentActiveAt(end),
              select: { amount: true },
            },
            refunds: {
              where: { refundedAt: { lte: new Date(`${to}T00:00:00.000Z`) } },
              select: { amount: true },
            },
          },
        });
        return { customer, sales, advances };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    type Ev = {
      at: Date;
      kind: string;
      ref: string;
      debit: Prisma.Decimal;
      credit: Prisma.Decimal;
    };
    const events: Ev[] = [];
    for (const s of sales) {
      events.push({
        at: s.confirmedAt,
        kind: 'VENTA',
        ref: s.number,
        debit: s.total,
        credit: ZERO,
      });
      for (const p of s.payments) {
        events.push({
          at: p.paidAt,
          kind: p.customerAdvanceId
            ? 'ANTICIPO APLICADO'
            : p.salesAdjustmentId
              ? 'AJUSTE COMERCIAL'
              : 'COBRO',
          ref: s.number,
          debit: ZERO,
          credit: p.amount,
        });
        if (p.status === 'CANCELLED' && p.cancelledAt)
          events.push({
            at: p.cancelledAt,
            kind: 'ANULACIÓN DE COBRO',
            ref: s.number,
            debit: p.amount,
            credit: ZERO,
          });
      }
      if (s.status === 'CANCELLED' && s.cancelledAt)
        events.push({
          at: s.cancelledAt,
          kind: 'ANULACIÓN DE VENTA',
          ref: s.number,
          debit: ZERO,
          credit: s.total,
        });
    }
    events.sort((a, b) => a.at.getTime() - b.at.getTime());
    let running = ZERO;
    let opening = ZERO;
    const lines: Record<string, unknown>[] = [];
    for (const e of events) {
      if (e.at >= end) break;
      running = running.plus(e.debit).minus(e.credit);
      if (start !== null && e.at < start) {
        opening = running;
        continue;
      }
      lines.push({
        date: businessToday(e.at),
        kind: e.kind,
        reference: e.ref,
        debit: e.debit.toFixed(2),
        credit: e.credit.toFixed(2),
        balance: running.toFixed(2),
      });
    }
    const advanceBalance = advances.reduce(
      (sum, a) =>
        [...a.payments, ...a.refunds].reduce(
          (rest, m) => rest.minus(m.amount),
          sum.plus(a.amount),
        ),
      ZERO,
    );
    return {
      customer,
      from: from ?? null,
      to,
      openingBalance: opening.toFixed(2),
      lines,
      closingBalance: running.toFixed(2),
      advanceBalance: advanceBalance.toFixed(2),
    };
  }

  /** Conciliación CxC: Σ saldo de ventas vigentes vs. saldo del mayor de la cuenta de cuentas por cobrar. */
  async reconciliation(role: RoleName): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar conciliaciones');
    const arAccount = await this.prisma.account.findFirst({
      where: { systemKey: AccountingSystemKey.ACCOUNTS_RECEIVABLE },
      select: { id: true, code: true, name: true },
    });
    if (arAccount === null)
      return {
        configured: false,
        message: 'Falta asignar la cuenta ACCOUNTS_RECEIVABLE',
      };
    const auxAgg = await this.prisma.sale.aggregate({
      where: { status: 'ACTIVE' },
      _sum: { balanceDue: true },
    });
    const aux = dec(auxAgg._sum.balanceDue ?? 0);
    const bySource = await this.prisma.$queryRaw<
      { source: string; manual: boolean; net: Prisma.Decimal }[]
    >(Prisma.sql`
      SELECT e.source_type::text AS source, e.touches_control_account AS manual, SUM(l.debit_amount - l.credit_amount) AS net
      FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id
      WHERE l.account_id = ${arAccount.id}::uuid GROUP BY 1, 2`);
    const ledger = bySource.reduce((s, r) => s.plus(dec(r.net)), ZERO);
    const manual = bySource
      .filter((r) => r.manual)
      .reduce((s, r) => s.plus(dec(r.net)), ZERO);
    // Diferencias por venta: saldo operativo vs. asientos SALE + PAYMENT de esa venta.
    const mismatches = await this.prisma.$queryRaw<
      {
        id: string;
        number: string;
        balance_due: Prisma.Decimal;
        ledger: Prisma.Decimal;
      }[]
    >(Prisma.sql`
      SELECT s.id, s.number, s.balance_due,
        COALESCE((SELECT SUM(l.debit_amount - l.credit_amount) FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id
          WHERE l.account_id = ${arAccount.id}::uuid AND ((e.source_type = 'SALE' AND e.source_id = s.id)
            OR (e.source_type = 'PAYMENT' AND e.source_id IN (SELECT id FROM payments WHERE sale_id = s.id)))), 0) AS ledger
      FROM sales s WHERE s.status = 'ACTIVE'`);
    const bad = mismatches.filter(
      (m) => !dec(m.balance_due).equals(dec(m.ledger)),
    );
    return {
      configured: true,
      ledgerAccount: `${arAccount.code} · ${arAccount.name}`,
      auxiliary: aux.toFixed(2),
      ledger: ledger.toFixed(2),
      difference: ledger.minus(aux).toFixed(2),
      manualEntriesTotal: manual.toFixed(2),
      bySource: bySource.map((r) => ({
        source: r.source,
        manual: r.manual,
        net: dec(r.net).toFixed(2),
      })),
      differences: bad.map((m) => ({
        saleId: m.id,
        number: m.number,
        operational: dec(m.balance_due).toFixed(2),
        ledger: dec(m.ledger).toFixed(2),
      })),
    };
  }
}
