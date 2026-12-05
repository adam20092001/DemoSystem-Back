import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountingSourceType,
  AccountingSystemKey,
  InventoryMovementOrigin,
  InventoryMovementType,
  Prisma,
  PurchaseReceiptStatus,
  RoleName,
} from '@prisma/client';
import { AccountingEngine } from '../accounting/accounting.engine';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../database/prisma.service';
import { StockMovementEngine } from '../inventory/stock-movement.engine';
import { InventoryValuationEngine } from '../inventory-valuation/inventory-valuation.engine';
import { SupplierPaymentsService } from '../supplier-payments/supplier-payments.service';
import {
  assertRole,
  businessConflict,
  dec,
  nextDocumentNumber,
  R7_PURCHASING_READ,
  R7_PURCHASING_WRITE,
  todayLima,
  ZERO,
} from './common';
import { resolveInventoryAccountId } from './inventory-account';
import type { Actor } from './valuation-admin.service';

/**
 * R7 (cierre): devolución FÍSICA a proveedores, separada del ajuste financiero y tributario.
 * - Referencia la recepción original; cantidades parciales/totales y acumulativas (nunca más de lo recibido).
 * - Retira stock (el motor valida disponibilidad por ubicación) y lo valoriza al costo de la recepción.
 * - Asiento: Dr «devoluciones a proveedores por regularizar» / Cr existencias. No toca la deuda ni el IGV.
 * - La regularización con el proveedor (reducir la obligación) es un paso posterior y explícito (`settle`):
 *   el IGV/crédito fiscal exige el documento correspondiente y NO se automatiza.
 */
@Injectable()
export class PurchaseReturnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingEngine,
    private readonly stock: StockMovementEngine,
    private readonly valuation: InventoryValuationEngine,
    private readonly supplierPayments: SupplierPaymentsService,
    private readonly audit: AuditService,
  ) {}

  async create(
    input: {
      purchaseReceiptId: string;
      reason: string;
      lines: {
        purchaseReceiptLineId: string;
        quantity: string;
        locationId?: string;
      }[];
      idempotencyKey?: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'registrar devoluciones a proveedores',
    );
    if (input.reason.trim().length < 10)
      throw new BadRequestException('Indique el motivo (mínimo 10 caracteres)');
    if (input.lines.length === 0)
      throw new BadRequestException('Indique al menos una línea');
    if (
      new Set(input.lines.map((l) => l.purchaseReceiptLineId)).size !==
      input.lines.length
    )
      throw new BadRequestException(
        'Una línea de recepción no puede repetirse',
      );
    return this.prisma.$transaction(async (tx) => {
      if (input.idempotencyKey) {
        const prior = await tx.purchaseReturn.findUnique({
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
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${'r7pret:' + input.purchaseReceiptId}))`,
      );
      const receipt = await tx.purchaseReceipt.findUnique({
        where: { id: input.purchaseReceiptId },
        include: {
          lines: {
            include: { purchaseInvoiceLine: { select: { productId: true } } },
          },
        },
      });
      if (receipt === null)
        throw new NotFoundException('Recepción no encontrada');
      if (receipt.status !== PurchaseReceiptStatus.ACTIVE)
        throw businessConflict(
          'La recepción no está vigente',
          'RECEIPT_NOT_ACTIVE',
        );
      const invoice = await tx.purchaseInvoice.findUniqueOrThrow({
        where: { id: receipt.purchaseInvoiceId },
        select: { id: true, status: true },
      });
      if (invoice.status !== 'CONFIRMED')
        throw businessConflict(
          'La factura no está confirmada',
          'INVOICE_NOT_CONFIRMED',
        );
      const sorted = input.lines
        .map((l) => {
          const rl = receipt.lines.find(
            (x) => x.id === l.purchaseReceiptLineId,
          );
          if (rl === undefined)
            throw new BadRequestException(
              'La línea no pertenece a la recepción',
            );
          const productId = rl.purchaseInvoiceLine.productId;
          if (productId === null)
            throw businessConflict(
              'La línea no es de un producto de catálogo',
              'RETURN_LINE_NOT_PRODUCT',
            );
          return { l, rl, productId, qty: dec(l.quantity) };
        })
        .sort(
          (a, b) =>
            a.productId.localeCompare(b.productId) ||
            a.rl.id.localeCompare(b.rl.id),
        );
      const number = await nextDocumentNumber(tx, 'PURCHASE_RETURN', 'DVP');
      const header = await tx.purchaseReturn.create({
        data: {
          number,
          purchaseInvoiceId: invoice.id,
          purchaseReceiptId: receipt.id,
          reason: input.reason.trim().slice(0, 300),
          totalCost: ZERO,
          idempotencyKey: input.idempotencyKey ?? null,
          createdByUserId: actor.id,
        },
        select: { id: true },
      });
      const byAccount = new Map<string, Prisma.Decimal>();
      let total = ZERO;
      for (const { l, rl, productId, qty } of sorted) {
        if (qty.lessThanOrEqualTo(0))
          throw new BadRequestException('Cantidad inválida');
        const returned = await tx.purchaseReturnLine.aggregate({
          where: {
            purchaseReceiptLineId: rl.id,
            return: { status: 'CONFIRMED' },
          },
          _sum: { quantity: true },
        });
        if (qty.plus(returned._sum.quantity ?? ZERO).greaterThan(rl.quantity))
          throw businessConflict(
            'La cantidad supera lo recibido y aún no devuelto',
            'RETURN_EXCEEDS_RECEIVED',
          );
        const locationId = l.locationId ?? rl.locationId ?? undefined;
        const movement = await this.stock.apply(tx, {
          productId,
          quantity: qty,
          movementType: InventoryMovementType.EXIT,
          origin: InventoryMovementOrigin.MANUAL,
          reason: `Devolución a proveedor ${number}`,
          notes: null,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          referenceType: 'PurchaseReturn',
          referenceId: header.id,
          locationId,
        });
        const line = await tx.purchaseReturnLine.create({
          data: {
            returnId: header.id,
            purchaseReceiptLineId: rl.id,
            quantity: qty,
            costAmount: ZERO,
            locationId: (movement.location as { id: string }).id,
          },
          select: { id: true },
        });
        const costed = await this.valuation.consumeForSupplierReturn(tx, {
          productId,
          receiptLineId: rl.id,
          quantity: qty,
          purchaseReturnLineId: line.id,
          inventoryMovementId: movement.id,
          actorUserId: actor.id,
        });
        if (costed !== null) {
          await tx.purchaseReturnLine.update({
            where: { id: line.id },
            data: { costAmount: costed.totalCost },
          });
          if (costed.totalCost.greaterThan(0)) {
            const accountId = await resolveInventoryAccountId(tx, productId);
            byAccount.set(
              accountId,
              (byAccount.get(accountId) ?? ZERO).plus(costed.totalCost),
            );
            total = total.plus(costed.totalCost);
          }
        }
      }
      if (total.greaterThan(0)) {
        const lines: Parameters<AccountingEngine['postGeneric']>[1]['lines'] = [
          {
            systemKey: AccountingSystemKey.SUPPLIER_RETURNS_CLEARING,
            debitAmount: total,
            creditAmount: ZERO,
          },
        ];
        for (const [accountId, amount] of byAccount.entries())
          lines.push({ accountId, debitAmount: ZERO, creditAmount: amount });
        await this.accounting.postGeneric(tx, {
          sourceType: AccountingSourceType.PURCHASE_RETURN,
          sourceId: header.id,
          description: `Devolución a proveedor ${number}`,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          lines,
        });
      }
      await tx.purchaseReturn.update({
        where: { id: header.id },
        data: { totalCost: total },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'PURCHASES',
        action: AuditAction.PURCHASE_RETURN_CREATED,
        entityType: 'PurchaseReturn',
        entityId: header.id,
        description: `Devolución a proveedor ${number} registrada`,
        metadata: { documentId: header.id, number },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        id: header.id,
        number,
        totalCost: total.toFixed(2),
        replay: false,
      };
    });
  }

  async cancel(
    id: string,
    reason: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'anular devoluciones a proveedores',
    );
    if (reason.trim().length < 10)
      throw businessConflict(
        'Indique el motivo (mínimo 10 caracteres)',
        'REVERSAL_REASON_REQUIRED',
      );
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ status: string }[]>(
        Prisma.sql`SELECT status::text FROM purchase_returns WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Devolución no encontrada');
      if (lock[0].status !== 'CONFIRMED')
        throw businessConflict(
          'La devolución ya está anulada',
          'RETURN_ALREADY_CANCELLED',
        );
      const ret = await tx.purchaseReturn.findUniqueOrThrow({
        where: { id },
        include: {
          lines: {
            include: {
              purchaseReceiptLine: {
                include: {
                  purchaseInvoiceLine: { select: { productId: true } },
                },
              },
            },
          },
        },
      });
      const settled = await tx.supplierPayment.count({
        where: { purchaseReturnId: id, status: 'ACTIVE' },
      });
      if (settled > 0)
        throw businessConflict(
          'La devolución tiene regularizaciones vigentes; anúlelas primero',
          'RETURN_HAS_SETTLEMENTS',
        );
      for (const l of [...ret.lines].sort((a, b) => a.id.localeCompare(b.id))) {
        const productId = l.purchaseReceiptLine.purchaseInvoiceLine
          .productId as string;
        const movement = await this.stock.apply(tx, {
          productId,
          quantity: l.quantity,
          movementType: InventoryMovementType.ENTRY,
          origin: InventoryMovementOrigin.MANUAL,
          reason: `Anulación de devolución a proveedor ${ret.number}`,
          notes: null,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          referenceType: 'PurchaseReturn',
          referenceId: id,
          locationId: l.locationId,
        });
        await this.valuation.reverseSupplierReturn(tx, {
          purchaseReturnLineId: l.id,
          newInventoryMovementId: movement.id,
          actorUserId: actor.id,
        });
      }
      const entry = await tx.accountingEntry.findFirst({
        where: {
          sourceType: AccountingSourceType.PURCHASE_RETURN,
          sourceId: id,
          eventType: 'ORIGINAL',
        },
        select: { id: true },
      });
      if (entry !== null)
        await this.accounting.reverseOriginalForSource(tx, {
          sourceType: AccountingSourceType.PURCHASE_RETURN,
          sourceId: id,
          sourceNumber: ret.number,
          postedAt: new Date(),
          actorUserId: actor.id,
          ipAddress: actor.ip,
        });
      await tx.purchaseReturn.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancellationReason: reason.trim().slice(0, 200),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'PURCHASES',
        action: AuditAction.PURCHASE_RETURN_CANCELLED,
        entityType: 'PurchaseReturn',
        entityId: id,
        description: `Devolución a proveedor ${ret.number} anulada`,
        metadata: { documentId: id, number: ret.number, reason },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id, status: 'CANCELLED' };
    });
  }

  /**
   * Regularización financiera (separada de la física): reduce la obligación con el proveedor contra la cuenta de
   * devoluciones por regularizar. El importe (incluido el IGV que corresponda según el documento del proveedor) lo
   * decide el usuario; el sistema no calcula ni ajusta el crédito fiscal.
   */
  async settle(
    id: string,
    input: { amount: string; reason?: string },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'regularizar devoluciones a proveedores',
    );
    const amount = dec(input.amount);
    if (amount.lessThanOrEqualTo(0))
      throw new BadRequestException('El importe debe ser positivo');
    return this.prisma.$transaction(async (tx) => {
      const lock = await tx.$queryRaw<{ status: string }[]>(
        Prisma.sql`SELECT status::text FROM purchase_returns WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (lock[0] === undefined)
        throw new NotFoundException('Devolución no encontrada');
      if (lock[0].status !== 'CONFIRMED')
        throw businessConflict(
          'La devolución no está vigente',
          'RETURN_NOT_ACTIVE',
        );
      const ret = await tx.purchaseReturn.findUniqueOrThrow({ where: { id } });
      const invoice = await tx.purchaseInvoice.findUniqueOrThrow({
        where: { id: ret.purchaseInvoiceId },
      });
      const paid = await tx.supplierPaymentAllocation.aggregate({
        where: {
          purchaseInvoiceId: invoice.id,
          supplierPayment: { status: 'ACTIVE' },
        },
        _sum: { amount: true },
      });
      const pending = invoice.totalAmountOriginal.minus(
        dec(paid._sum.amount ?? 0),
      );
      if (amount.greaterThan(pending))
        throw businessConflict(
          'El importe supera el saldo pendiente de la factura',
          'SETTLEMENT_EXCEEDS_BALANCE',
        );
      const clearing = await tx.account.findFirst({
        where: {
          systemKey: AccountingSystemKey.SUPPLIER_RETURNS_CLEARING,
          status: 'ACTIVE',
          isPostable: true,
        },
        select: { id: true },
      });
      if (clearing === null)
        throw businessConflict(
          'Falta asignar la clave SUPPLIER_RETURNS_CLEARING',
          'ACCOUNTING_MAPPING_MISSING',
        );
      const company = await tx.companySettings.findFirstOrThrow({
        select: { currencyCode: true },
      });
      const payment = await this.supplierPayments.create({
        tx,
        supplierId: invoice.supplierId,
        amount: amount.toFixed(2),
        method: 'PURCHASE_ADJUSTMENT_CREDIT',
        paymentDate: todayLima(),
        ...(invoice.currencyCode !== company.currencyCode
          ? {
              currencyCode: invoice.currencyCode,
              exchangeRate: invoice.exchangeRate.toFixed(8),
              exchangeRateDate: invoice.issueDate.toISOString().slice(0, 10),
            }
          : {}),
        internalCredit: {
          methodCode: 'PURCHASE_ADJUSTMENT_CREDIT',
          purchaseReturnId: id,
          creditAccountId: clearing.id,
        },
        allocations: [
          { purchaseInvoiceId: invoice.id, amount: amount.toFixed(2) },
        ],
        requesterRole: RoleName.ADMIN,
        actorUserId: actor.id,
        ipAddress: actor.ip,
      });
      await this.audit.record({
        userId: actor.id,
        module: 'PURCHASES',
        action: AuditAction.PURCHASE_RETURN_SETTLED,
        entityType: 'PurchaseReturn',
        entityId: id,
        description: `Devolución ${ret.number} regularizada con el proveedor`,
        metadata: {
          documentId: id,
          number: ret.number,
          reason: input.reason ?? null,
        },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        paymentId: (payment as { id: string }).id,
        unsettledPhysicalCost: ret.totalCost.toFixed(2),
      };
    });
  }

  async cancelSettlement(
    paymentId: string,
    reason: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(actor.role, R7_PURCHASING_WRITE, 'anular regularizaciones');
    if (reason.trim().length < 10)
      throw businessConflict(
        'Indique el motivo (mínimo 10 caracteres)',
        'REVERSAL_REASON_REQUIRED',
      );
    await this.prisma.$transaction(async (tx) => {
      const p = await tx.supplierPayment.findUnique({
        where: { id: paymentId },
        select: { purchaseReturnId: true, status: true },
      });
      if (p === null || p.purchaseReturnId === null || p.status !== 'ACTIVE')
        throw new NotFoundException('Regularización no encontrada');
      await this.supplierPayments.cancel({
        tx,
        supplierPaymentId: paymentId,
        reason,
        requesterRole: RoleName.ADMIN,
        actorUserId: actor.id,
        ipAddress: actor.ip,
      });
    });
    return { id: paymentId, status: 'CANCELLED' };
  }

  async list(role: RoleName): Promise<Record<string, unknown>[]> {
    assertRole(
      role,
      R7_PURCHASING_READ,
      'consultar devoluciones a proveedores',
    );
    const rows = await this.prisma.purchaseReturn.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        purchaseInvoice: {
          select: { documentSeries: true, documentNumber: true },
        },
        lines: true,
        supplierPayments: {
          where: { status: 'ACTIVE' },
          select: { id: true, baseAmount: true },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      status: r.status,
      invoice: `${r.purchaseInvoice.documentSeries ?? ''}-${r.purchaseInvoice.documentNumber}`,
      lines: r.lines.length,
      totalCost: r.totalCost.toFixed(2),
      reason: r.reason,
      settledBase: r.supplierPayments
        .reduce((s, p) => s.plus(p.baseAmount), ZERO)
        .toFixed(2),
      settlementIds: r.supplierPayments.map((p) => p.id),
    }));
  }

  /** Líneas recibidas y devolubles de una recepción (cantidad recibida, ya devuelta y disponible para devolver). */
  async returnableLines(
    receiptId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>[]> {
    assertRole(
      role,
      R7_PURCHASING_READ,
      'consultar devoluciones a proveedores',
    );
    const lines = await this.prisma.purchaseReceiptLine.findMany({
      where: { purchaseReceiptId: receiptId },
      include: {
        purchaseInvoiceLine: {
          select: { descriptionSnapshot: true, productId: true },
        },
      },
    });
    const out: Record<string, unknown>[] = [];
    for (const l of lines) {
      const r = await this.prisma.purchaseReturnLine.aggregate({
        where: { purchaseReceiptLineId: l.id, return: { status: 'CONFIRMED' } },
        _sum: { quantity: true },
      });
      const returned = r._sum.quantity ?? ZERO;
      out.push({
        purchaseReceiptLineId: l.id,
        description: l.purchaseInvoiceLine.descriptionSnapshot,
        isProduct: l.purchaseInvoiceLine.productId !== null,
        received: l.quantity.toFixed(3),
        returned: returned.toFixed(3),
        available: l.quantity.minus(returned).toFixed(3),
      });
    }
    return out;
  }
}
