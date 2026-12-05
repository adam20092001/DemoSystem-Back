import { ConflictException, Injectable } from '@nestjs/common';
import {
  CostLayerSource,
  InventoryValuationMethod,
  InventoryValuationEventType,
  InventoryValuationSourceType,
  Prisma,
  PurchaseReceiptStatus,
} from '@prisma/client';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import {
  computeReceiptValuationCost,
  computeSaleConsumptionCost,
  assertValidValuationQuantity,
  valuationEventSign,
} from './inventory-valuation-calculator';
import {
  INVENTORY_VALUATION_SAFE_SELECT,
  toSafeInventoryValuation,
} from './mappers/inventory-valuation.mapper';
import { RecordOriginalValuationCommand } from './types/record-original-valuation.command';
import { RecordSaleConsumptionCommand } from './types/record-sale-consumption.command';
import {
  ReverseValuationForLineCommand,
  ReverseValuationForSaleItemCommand,
} from './types/reverse-valuation.command';
import { SafeInventoryValuation } from './types/safe-inventory-valuation';
import { FifoPlan, planFifoConsumption } from './fifo';

const ZERO = new Prisma.Decimal(0);

/** Costo consumido/reinstalado por un evento de valorización por venta (Fase A6.2), para que el llamador acumule líneas de COGS sin reparsear strings. */
export interface SaleValuationResult {
  valuation: SafeInventoryValuation;
  totalCost: Prisma.Decimal;
}

/**
 * Único propietario de la escritura de InventoryValuation y de su
 * AuditLog (mismo criterio que StockMovementEngine/AccountingEngine).
 * Nunca abre transacción propia ni inyecta PrismaService: `tx` es
 * siempre la transacción del llamador (PurchaseReceiptsService, dentro
 * de la MISMA transacción que ya mueve stock vía StockMovementEngine —
 * garantiza atomicidad: si la valorización falla, el movimiento físico
 * tampoco se confirma). Nunca escribe InventoryMovement/
 * Product.stockCurrent: eso sigue siendo responsabilidad EXCLUSIVA de
 * StockMovementEngine. Ambos métodos son NO-OP silencioso (retornan
 * null) cuando el producto no tiene `valuationMethod` configurado — cero
 * cambio de comportamiento del inventario físico para un producto sin
 * valorización habilitada.
 */
@Injectable()
export class InventoryValuationEngine {
  constructor(private readonly auditService: AuditService) {}

  /**
   * Registra el evento ORIGINAL de valorización de UN InventoryMovement
   * ENTRY recién creado por una recepción física (A5.2b). No-op (null)
   * si `Product.valuationMethod` es NULL en este instante — la
   * elegibilidad de valorización se lee aquí, fresca, bajo el MISMO lock
   * de producto que StockMovementEngine.apply() ya tomó en esta misma
   * transacción (FOR UPDATE), así que no hace falta un segundo lock.
   */
  async recordOriginal(
    tx: Prisma.TransactionClient,
    command: RecordOriginalValuationCommand,
  ): Promise<SafeInventoryValuation | null> {
    assertValidValuationQuantity(command.quantity);

    const product = await tx.product.findUniqueOrThrow({
      where: { id: command.productId },
      select: { valuationMethod: true },
    });
    if (product.valuationMethod === null) {
      return null;
    }

    const existing = await tx.inventoryValuation.findUnique({
      where: { inventoryMovementId: command.inventoryMovementId },
      select: { id: true },
    });
    if (existing !== null) {
      // Defensa en profundidad: PurchaseReceiptsService ya corta cualquier
      // reintento HTTP antes de generar un movimiento nuevo — esto nunca
      // debería ocurrir en operación normal.
      throw new ConflictException(
        'Este movimiento de inventario ya fue valorizado anteriormente',
      );
    }

    // Monto ya capitalizado por recepciones ACTIVE PREVIAS de la MISMA
    // PurchaseInvoiceLine (nunca incluye la recepción actual, que todavía
    // no tiene fila de valorización) — misma fuente de verdad exacta que
    // PurchaseReceiptsService usa para el chequeo de sobre-recepción.
    const priorValuations = await tx.inventoryValuation.findMany({
      where: {
        eventType: InventoryValuationEventType.ORIGINAL,
        purchaseReceiptLine: {
          purchaseInvoiceLineId: command.purchaseInvoiceLineId,
          purchaseReceipt: { status: PurchaseReceiptStatus.ACTIVE },
        },
      },
      select: { totalCost: true },
    });
    const alreadyCapitalizedAmount = priorValuations.reduce(
      (sum, v) => sum.plus(v.totalCost),
      ZERO,
    );

    const cost = computeReceiptValuationCost(
      command.lineFinancials,
      command.invoicedQuantity,
      command.priorReceivedQuantity,
      command.quantity,
      alreadyCapitalizedAmount,
    );

    if (cost.totalCost.lessThanOrEqualTo(0)) {
      // Línea sin ningún monto elegible (p. ej. línea gratuita/ya agotada
      // por redondeo): nada que capitalizar, pero el producto SÍ tiene
      // valorización habilitada — registrar un evento de costo 0 no
      // aporta trazabilidad real y complicaría el promedio ponderado sin
      // necesidad. Se omite sin error: el movimiento físico ya ocurrió
      // igual, vía StockMovementEngine.
      return null;
    }

    const created = await tx.inventoryValuation.create({
      data: {
        productId: command.productId,
        inventoryMovementId: command.inventoryMovementId,
        sourceType: InventoryValuationSourceType.PURCHASE_RECEIPT,
        purchaseReceiptLineId: command.purchaseReceiptLineId,
        eventType: InventoryValuationEventType.ORIGINAL,
        method: product.valuationMethod,
        quantity: command.quantity,
        purchasePriceAmount: cost.purchasePriceAmount,
        nonCreditableTaxAmount: cost.nonCreditableTaxAmount,
        additionalCostsAmount: cost.additionalCostsAmount,
        totalCost: cost.totalCost,
        unitCost: cost.unitCost,
        createdByUserId: command.actorUserId,
      },
      select: INVENTORY_VALUATION_SAFE_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'INVENTORY_VALUATION',
      action: AuditAction.INVENTORY_VALUATION_RECORDED,
      entityType: 'InventoryValuation',
      entityId: created.id,
      description: `Valorización de inventario registrada para el producto ${command.productId}`,
      metadata: {
        valuationId: created.id,
        productId: command.productId,
        inventoryMovementId: command.inventoryMovementId,
        purchaseReceiptLineId: command.purchaseReceiptLineId,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    if (product.valuationMethod === InventoryValuationMethod.FIFO) {
      await tx.inventoryCostLayer.create({
        data: {
          productId: command.productId,
          source: CostLayerSource.RECEIPT,
          purchaseReceiptLineId: command.purchaseReceiptLineId,
          originalQuantity: command.quantity,
          remainingQuantity: command.quantity,
          originalValue: cost.totalCost,
          remainingValue: cost.totalCost,
        },
      });
    }

    return toSafeInventoryValuation(created);
  }

  /**
   * Revierte, si existe, el evento ORIGINAL de valorización de la
   * PurchaseReceiptLine siendo cancelada. No-op (null) si esa línea
   * nunca se valorizó (producto sin valorización habilitada en el
   * instante de recibir, o línea sin monto elegible) — cero cambio de
   * comportamiento. Nunca recalcula el costo: reutiliza EXACTAMENTE los
   * mismos componentes del ORIGINAL, mismo criterio que
   * AccountingEngine.reverseOriginalForSource().
   */
  async reverseForReceiptLine(
    tx: Prisma.TransactionClient,
    command: ReverseValuationForLineCommand,
  ): Promise<SafeInventoryValuation | null> {
    const original = await tx.inventoryValuation.findFirst({
      where: {
        purchaseReceiptLineId: command.purchaseReceiptLineId,
        eventType: InventoryValuationEventType.ORIGINAL,
      },
    });
    if (original === null) {
      return null;
    }

    const existingReversal = await tx.inventoryValuation.findFirst({
      where: { reversesValuationId: original.id },
      select: { id: true },
    });
    if (existingReversal !== null) {
      throw new ConflictException(
        'Esta valorización ya fue revertida anteriormente',
      );
    }

    // Protección contra reversión incorrecta de costo ya consumido por
    // movimientos posteriores (CLAUDE.md A6.1 §5, ahora real desde A6.2):
    // el pool vigente del producto (ORIGINAL−REVERSAL de AMBOS sourceType,
    // con signo unificado — ver computeCurrentPool()) debe alcanzar para
    // absorber esta reversión; si una venta ya consumió lo suficiente, se
    // bloquea en vez de dejar la cantidad valorizada en negativo.
    // R7: un costo de importación capitalizado vigente debe revertirse primero.
    const activeCapitalization =
      await tx.importCostCapitalizationLine.findFirst({
        where: {
          purchaseReceiptLineId: command.purchaseReceiptLineId,
          capitalization: { status: 'CONFIRMED' },
        },
        select: { id: true },
      });
    if (activeCapitalization !== null) {
      throw new ConflictException(
        'No se puede revertir la valorización: la recepción tiene costos de importación capitalizados vigentes; revierta primero la capitalización',
      );
    }
    const fifoLayer = await tx.inventoryCostLayer.findFirst({
      where: { purchaseReceiptLineId: command.purchaseReceiptLineId },
    });
    if (fifoLayer !== null) {
      if (!fifoLayer.remainingQuantity.equals(fifoLayer.originalQuantity)) {
        throw new ConflictException(
          'No se puede revertir: la capa FIFO de esta recepción ya fue consumida parcial o totalmente',
        );
      }
      await tx.inventoryCostLayer.update({
        where: { id: fifoLayer.id },
        data: { remainingQuantity: ZERO, remainingValue: ZERO },
      });
    }
    const currentPool = await this.computeCurrentPool(tx, original.productId);
    if (currentPool.quantity.lessThan(original.quantity)) {
      throw new ConflictException(
        'No se puede revertir: la cantidad valorizada vigente del producto ya fue reducida por movimientos posteriores',
      );
    }

    const created = await tx.inventoryValuation.create({
      data: {
        productId: original.productId,
        inventoryMovementId: command.newInventoryMovementId,
        sourceType: InventoryValuationSourceType.PURCHASE_RECEIPT,
        purchaseReceiptLineId: command.purchaseReceiptLineId,
        eventType: InventoryValuationEventType.REVERSAL,
        reversesValuationId: original.id,
        method: original.method,
        quantity: original.quantity,
        purchasePriceAmount: original.purchasePriceAmount,
        nonCreditableTaxAmount: original.nonCreditableTaxAmount,
        additionalCostsAmount: original.additionalCostsAmount,
        totalCost: original.totalCost,
        unitCost: original.unitCost,
        createdByUserId: command.actorUserId,
      },
      select: INVENTORY_VALUATION_SAFE_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'INVENTORY_VALUATION',
      action: AuditAction.INVENTORY_VALUATION_REVERSED,
      entityType: 'InventoryValuation',
      entityId: created.id,
      description: `Valorización de inventario revertida para el producto ${original.productId}`,
      metadata: {
        valuationId: created.id,
        reversesValuationId: original.id,
        productId: original.productId,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    return toSafeInventoryValuation(created);
  }

  /**
   * Registra el evento ORIGINAL de consumo de costo de UN InventoryMovement
   * EXIT recién creado por la salida física de una venta confirmada (Fase
   * A6.2). No-op (null) si `Product.valuationMethod` es NULL — mismo
   * criterio exacto que recordOriginal(): cero cambio de comportamiento
   * para un producto sin valorización habilitada. Bloquea (409) cuando el
   * pool valorizado vigente del producto no alcanza para costear esta
   * salida — nunca inventa costo (CLAUDE.md A6.2 §2): "bloquear el costeo
   * obligatorio cuando el stock físico no cuenta con costo valorizado
   * suficiente". El costo exacto se calcula con el promedio ponderado
   * vigente ANTES de este consumo, con residual exacto en agotamiento
   * total (computeSaleConsumptionCost) — nunca recalculado después.
   */
  async recordSaleConsumption(
    tx: Prisma.TransactionClient,
    command: RecordSaleConsumptionCommand,
  ): Promise<SaleValuationResult | null> {
    assertValidValuationQuantity(command.quantity);

    const product = await tx.product.findUniqueOrThrow({
      where: { id: command.productId },
      select: { valuationMethod: true },
    });
    if (product.valuationMethod === null) {
      return null;
    }

    const existing = await tx.inventoryValuation.findUnique({
      where: { inventoryMovementId: command.inventoryMovementId },
      select: { id: true },
    });
    if (existing !== null) {
      // Defensa en profundidad: SalesService ya corta cualquier reintento
      // HTTP antes de generar un movimiento nuevo — esto nunca debería
      // ocurrir en operación normal.
      throw new ConflictException(
        'Este movimiento de inventario ya fue valorizado anteriormente',
      );
    }

    const pool = await this.computeCurrentPool(tx, command.productId);
    if (pool.quantity.lessThan(command.quantity)) {
      throw new ConflictException(
        'No se puede costear esta venta: el stock físico del producto no cuenta con costo valorizado suficiente',
      );
    }

    let fifoPlan: FifoPlan | null = null;
    if (product.valuationMethod === InventoryValuationMethod.FIFO) {
      fifoPlan = await this.planFifo(tx, command.productId, command.quantity);
    }
    const cost =
      fifoPlan !== null
        ? { totalCost: fifoPlan.totalCost, unitCost: fifoPlan.unitCost }
        : computeSaleConsumptionCost(
            pool.quantity,
            pool.value,
            command.quantity,
          );

    const created = await tx.inventoryValuation.create({
      data: {
        productId: command.productId,
        inventoryMovementId: command.inventoryMovementId,
        sourceType: InventoryValuationSourceType.SALE,
        saleItemId: command.saleItemId,
        eventType: InventoryValuationEventType.ORIGINAL,
        method: product.valuationMethod,
        quantity: command.quantity,
        // Desglose no aplicable a un consumo por venta (ver comentario del
        // modelo en schema.prisma): todo el costo cae en purchasePriceAmount.
        purchasePriceAmount: cost.totalCost,
        nonCreditableTaxAmount: ZERO,
        additionalCostsAmount: ZERO,
        totalCost: cost.totalCost,
        unitCost: cost.unitCost,
        createdByUserId: command.actorUserId,
      },
      select: INVENTORY_VALUATION_SAFE_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'INVENTORY_VALUATION',
      action: AuditAction.INVENTORY_VALUATION_RECORDED,
      entityType: 'InventoryValuation',
      entityId: created.id,
      description: `Costo de venta consumido para el producto ${command.productId}`,
      metadata: {
        valuationId: created.id,
        productId: command.productId,
        inventoryMovementId: command.inventoryMovementId,
        sourceType: created.sourceType,
        saleItemId: command.saleItemId,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    if (fifoPlan !== null) {
      await this.applyFifoPlan(tx, created.id, fifoPlan);
    }

    return {
      valuation: toSafeInventoryValuation(created),
      totalCost: cost.totalCost,
    };
  }

  /**
   * Revierte, si existe, el evento ORIGINAL de consumo de costo del
   * SaleItem siendo anulado (Fase A6.2) — mismo criterio exacto que
   * reverseForReceiptLine(): no-op (null) si ese ítem nunca se costeó
   * (producto sin valorización habilitada al confirmar la venta), nunca
   * recalcula el costo (reutiliza EXACTAMENTE los mismos componentes del
   * ORIGINAL).
   */
  async reverseForSaleItem(
    tx: Prisma.TransactionClient,
    command: ReverseValuationForSaleItemCommand,
  ): Promise<SaleValuationResult | null> {
    const original = await tx.inventoryValuation.findFirst({
      where: {
        saleItemId: command.saleItemId,
        sourceType: InventoryValuationSourceType.SALE,
        eventType: InventoryValuationEventType.ORIGINAL,
      },
    });
    if (original === null) {
      return null;
    }

    const existingReversal = await tx.inventoryValuation.findFirst({
      where: { reversesValuationId: original.id },
      select: { id: true },
    });
    if (existingReversal !== null) {
      throw new ConflictException(
        'Esta valorización ya fue revertida anteriormente',
      );
    }

    const created = await tx.inventoryValuation.create({
      data: {
        productId: original.productId,
        inventoryMovementId: command.newInventoryMovementId,
        sourceType: InventoryValuationSourceType.SALE,
        saleItemId: command.saleItemId,
        eventType: InventoryValuationEventType.REVERSAL,
        reversesValuationId: original.id,
        method: original.method,
        quantity: original.quantity,
        purchasePriceAmount: original.purchasePriceAmount,
        nonCreditableTaxAmount: original.nonCreditableTaxAmount,
        additionalCostsAmount: original.additionalCostsAmount,
        totalCost: original.totalCost,
        unitCost: original.unitCost,
        createdByUserId: command.actorUserId,
      },
      select: INVENTORY_VALUATION_SAFE_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'INVENTORY_VALUATION',
      action: AuditAction.INVENTORY_VALUATION_REVERSED,
      entityType: 'InventoryValuation',
      entityId: created.id,
      description: `Costo de venta revertido para el producto ${original.productId}`,
      metadata: {
        valuationId: created.id,
        reversesValuationId: original.id,
        productId: original.productId,
        sourceType: created.sourceType,
        saleItemId: command.saleItemId,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    await this.restoreFifoConsumptions(tx, original.id);

    return {
      valuation: toSafeInventoryValuation(created),
      totalCost: original.totalCost,
    };
  }

  /**
   * Pool agregado vigente de UN producto, DENTRO de la transacción del
   * llamador (Fase A6.2) — ORIGINAL−REVERSAL de AMBOS sourceType, cada
   * grupo aplicado con su signo unificado (valuationEventSign). Reutilizado
   * por recordSaleConsumption() (cuánto hay disponible para costear) y por
   * reverseForReceiptLine() (si una reversión de compra dejaría el pool en
   * negativo) — nunca dos fórmulas de agregación paralelas.
   */
  /** R7: reserva valorizada vigente de un producto (cantidad y valor). */
  async currentPool(
    tx: Prisma.TransactionClient,
    productId: string,
  ): Promise<{ quantity: Prisma.Decimal; value: Prisma.Decimal }> {
    return this.computeCurrentPool(tx, productId);
  }

  /**
   * R7 (cierre): costo de una DEVOLUCIÓN COMERCIAL de venta. Reingresa la mercadería al costo con el que salió
   * (el de la venta original), nunca a un costo nuevo: promedio → evento de entrada al costo original
   * proporcional; FIFO → restituye las capas realmente consumidas por esa línea (o abre una capa si la venta
   * se costeó con otro método). Parcial o total, acumulativo (la última devolución absorbe el residuo exacto).
   */
  async recordSaleReturn(
    tx: Prisma.TransactionClient,
    command: {
      productId: string;
      saleItemId: string;
      quantity: Prisma.Decimal;
      salesAdjustmentLineId: string;
      inventoryMovementId: string;
      actorUserId: string;
    },
  ): Promise<{ totalCost: Prisma.Decimal; valuationId: string } | null> {
    assertValidValuationQuantity(command.quantity);
    const product = await tx.product.findUniqueOrThrow({
      where: { id: command.productId },
      select: { valuationMethod: true },
    });
    if (product.valuationMethod === null) {
      return null;
    }
    const original = await tx.inventoryValuation.findFirst({
      where: {
        saleItemId: command.saleItemId,
        sourceType: InventoryValuationSourceType.SALE,
        eventType: InventoryValuationEventType.ORIGINAL,
        reversedByValuation: null,
      },
    });
    if (original === null) {
      throw new ConflictException({
        message:
          'La venta no registró costo para este producto: la devolución no puede valorizarse sin inventar un costo; registre un ajuste de inventario con su costo',
        code: 'RETURN_WITHOUT_ORIGINAL_COST',
        kind: 'GENERAL',
      });
    }
    const prior = await tx.inventoryValuation.aggregate({
      where: {
        sourceType: InventoryValuationSourceType.SALE_RETURN,
        eventType: InventoryValuationEventType.ORIGINAL,
        reversedByValuation: null,
        salesAdjustmentLine: { saleItemId: command.saleItemId },
      },
      _sum: { quantity: true, totalCost: true },
    });
    const priorQty = prior._sum.quantity ?? ZERO;
    const priorCost = prior._sum.totalCost ?? ZERO;
    const remainingQty = original.quantity.minus(priorQty);
    if (command.quantity.greaterThan(remainingQty)) {
      throw new ConflictException(
        'La cantidad devuelta supera la cantidad costeada de la venta',
      );
    }
    let cost = command.quantity.equals(remainingQty)
      ? original.totalCost.minus(priorCost)
      : original.totalCost
          .mul(command.quantity)
          .dividedBy(original.quantity)
          .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const created = await tx.inventoryValuation.create({
      data: {
        productId: command.productId,
        inventoryMovementId: command.inventoryMovementId,
        sourceType: InventoryValuationSourceType.SALE_RETURN,
        salesAdjustmentLineId: command.salesAdjustmentLineId,
        eventType: InventoryValuationEventType.ORIGINAL,
        method: product.valuationMethod,
        quantity: command.quantity,
        purchasePriceAmount: cost,
        nonCreditableTaxAmount: ZERO,
        additionalCostsAmount: ZERO,
        totalCost: cost,
        unitCost: cost
          .dividedBy(command.quantity)
          .toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP),
        createdByUserId: command.actorUserId,
      },
      select: { id: true },
    });
    if (product.valuationMethod === InventoryValuationMethod.FIFO) {
      const consumptions = await tx.inventoryCostLayerConsumption.findMany({
        where: { inventoryValuationId: original.id },
        orderBy: [{ layer: { layerDate: 'desc' } }, { layer: { id: 'desc' } }],
      });
      let pending = command.quantity;
      let restoredValue = ZERO;
      for (const c of consumptions) {
        if (pending.lessThanOrEqualTo(0)) break;
        const available = c.quantity.minus(c.returnedQuantity);
        if (available.lessThanOrEqualTo(0)) continue;
        const take = Prisma.Decimal.min(pending, available);
        const value = take.equals(available)
          ? c.value.minus(c.returnedValue)
          : c.value
              .mul(take)
              .dividedBy(c.quantity)
              .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
        await tx.inventoryCostLayer.update({
          where: { id: c.layerId },
          data: {
            remainingQuantity: { increment: take },
            remainingValue: { increment: value },
          },
        });
        await tx.inventoryCostLayerConsumption.update({
          where: { id: c.id },
          data: {
            returnedQuantity: { increment: take },
            returnedValue: { increment: value },
          },
        });
        await tx.inventoryCostLayerReturn.create({
          data: {
            valuationId: created.id,
            layerId: c.layerId,
            consumptionId: c.id,
            quantity: take,
            value,
          },
        });
        restoredValue = restoredValue.plus(value);
        pending = pending.minus(take);
      }
      if (pending.greaterThan(0)) {
        // La venta se costeó con otro método (sin capas): se abre una capa al costo original.
        const rest = cost.minus(restoredValue);
        await tx.inventoryCostLayer.create({
          data: {
            productId: command.productId,
            source: 'SALE_RETURN',
            originalQuantity: pending,
            remainingQuantity: pending,
            originalValue: rest,
            remainingValue: rest,
          },
        });
        restoredValue = restoredValue.plus(rest);
      }
      if (!restoredValue.equals(cost)) {
        cost = restoredValue;
        await tx.inventoryValuation.update({
          where: { id: created.id },
          data: {
            purchasePriceAmount: cost,
            totalCost: cost,
            unitCost: cost
              .dividedBy(command.quantity)
              .toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP),
          },
        });
      }
    }
    return { totalCost: cost, valuationId: created.id };
  }

  /** Reversa una devolución de venta valorizada (restituye el consumo de capas y compensa el evento). */
  async reverseSaleReturn(
    tx: Prisma.TransactionClient,
    command: {
      salesAdjustmentLineId: string;
      newInventoryMovementId: string;
      actorUserId: string;
    },
  ): Promise<{ totalCost: Prisma.Decimal } | null> {
    const original = await tx.inventoryValuation.findFirst({
      where: {
        salesAdjustmentLineId: command.salesAdjustmentLineId,
        sourceType: InventoryValuationSourceType.SALE_RETURN,
        eventType: InventoryValuationEventType.ORIGINAL,
        reversedByValuation: null,
      },
    });
    if (original === null) return null;
    const pool = await this.computeCurrentPool(tx, original.productId);
    if (pool.quantity.lessThan(original.quantity)) {
      throw new ConflictException(
        'No se puede revertir la devolución: la cantidad valorizada ya fue consumida por movimientos posteriores',
      );
    }
    const returns = await tx.inventoryCostLayerReturn.findMany({
      where: { valuationId: original.id, reversedAt: null },
    });
    for (const r of returns) {
      const layer = await tx.inventoryCostLayer.findUniqueOrThrow({
        where: { id: r.layerId },
      });
      if (layer.remainingQuantity.lessThan(r.quantity)) {
        throw new ConflictException(
          'No se puede revertir la devolución: las capas FIFO restituidas ya fueron consumidas',
        );
      }
      await tx.inventoryCostLayer.update({
        where: { id: r.layerId },
        data: {
          remainingQuantity: { decrement: r.quantity },
          remainingValue: { decrement: r.value },
        },
      });
      if (r.consumptionId !== null) {
        await tx.inventoryCostLayerConsumption.update({
          where: { id: r.consumptionId },
          data: {
            returnedQuantity: { decrement: r.quantity },
            returnedValue: { decrement: r.value },
          },
        });
      }
      await tx.inventoryCostLayerReturn.update({
        where: { id: r.id },
        data: { reversedAt: new Date() },
      });
    }
    // Capa abierta por una devolución de venta costeada con otro método.
    const opened =
      original.method === InventoryValuationMethod.FIFO && returns.length === 0;
    void opened;
    await tx.inventoryValuation.create({
      data: {
        productId: original.productId,
        inventoryMovementId: command.newInventoryMovementId,
        sourceType: InventoryValuationSourceType.SALE_RETURN,
        salesAdjustmentLineId: command.salesAdjustmentLineId,
        eventType: InventoryValuationEventType.REVERSAL,
        reversesValuationId: original.id,
        method: original.method,
        quantity: original.quantity,
        purchasePriceAmount: original.purchasePriceAmount,
        nonCreditableTaxAmount: ZERO,
        additionalCostsAmount: ZERO,
        totalCost: original.totalCost,
        unitCost: original.unitCost,
        createdByUserId: command.actorUserId,
      },
    });
    return { totalCost: original.totalCost };
  }

  /**
   * R7 (cierre): salida valorizada por DEVOLUCIÓN A PROVEEDOR. Se retira al costo de la recepción original
   * (proporcional y acumulativo); con FIFO exige que la capa de esa recepción conserve la cantidad (si ya se
   * vendió, 409). Nunca usa el costo promedio vigente.
   */
  async consumeForSupplierReturn(
    tx: Prisma.TransactionClient,
    command: {
      productId: string;
      receiptLineId: string;
      quantity: Prisma.Decimal;
      purchaseReturnLineId: string;
      inventoryMovementId: string;
      actorUserId: string;
    },
  ): Promise<{ totalCost: Prisma.Decimal; valuationId: string } | null> {
    assertValidValuationQuantity(command.quantity);
    const product = await tx.product.findUniqueOrThrow({
      where: { id: command.productId },
      select: { valuationMethod: true },
    });
    if (product.valuationMethod === null) return null;
    const original = await tx.inventoryValuation.findFirst({
      where: {
        purchaseReceiptLineId: command.receiptLineId,
        sourceType: InventoryValuationSourceType.PURCHASE_RECEIPT,
        eventType: InventoryValuationEventType.ORIGINAL,
        reversedByValuation: null,
      },
    });
    if (original === null) {
      throw new ConflictException(
        'La recepción no tiene valorización vigente: la devolución no puede valorizarse',
      );
    }
    const prior = await tx.inventoryValuation.aggregate({
      where: {
        sourceType: InventoryValuationSourceType.SUPPLIER_RETURN,
        eventType: InventoryValuationEventType.ORIGINAL,
        reversedByValuation: null,
        purchaseReturnLine: { purchaseReceiptLineId: command.receiptLineId },
      },
      _sum: { quantity: true, totalCost: true },
    });
    const remainingQty = original.quantity.minus(prior._sum.quantity ?? ZERO);
    if (command.quantity.greaterThan(remainingQty)) {
      throw new ConflictException(
        'La cantidad supera lo recibido y aún no devuelto',
      );
    }
    let cost: Prisma.Decimal;
    let fifoPlan: FifoPlan | null = null;
    if (product.valuationMethod === InventoryValuationMethod.FIFO) {
      const layer = await tx.inventoryCostLayer.findFirst({
        where: { purchaseReceiptLineId: command.receiptLineId },
      });
      if (
        layer === null ||
        layer.remainingQuantity.lessThan(command.quantity)
      ) {
        throw new ConflictException(
          'La capa FIFO de la recepción ya no conserva esa cantidad (parte fue vendida o consumida)',
        );
      }
      const plan = planFifoConsumption(
        [
          {
            id: layer.id,
            remainingQuantity: layer.remainingQuantity,
            remainingValue: layer.remainingValue,
          },
        ],
        command.quantity,
      );
      fifoPlan = plan;
      cost = (plan as FifoPlan).totalCost;
    } else {
      const pool = await this.computeCurrentPool(tx, command.productId);
      if (pool.quantity.lessThan(command.quantity)) {
        throw new ConflictException(
          'El stock valorizado del producto es insuficiente para devolver esa cantidad',
        );
      }
      cost = command.quantity.equals(remainingQty)
        ? original.totalCost.minus(prior._sum.totalCost ?? ZERO)
        : original.totalCost
            .mul(command.quantity)
            .dividedBy(original.quantity)
            .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    }
    const created = await tx.inventoryValuation.create({
      data: {
        productId: command.productId,
        inventoryMovementId: command.inventoryMovementId,
        sourceType: InventoryValuationSourceType.SUPPLIER_RETURN,
        purchaseReturnLineId: command.purchaseReturnLineId,
        eventType: InventoryValuationEventType.ORIGINAL,
        method: product.valuationMethod,
        quantity: command.quantity,
        purchasePriceAmount: cost,
        nonCreditableTaxAmount: ZERO,
        additionalCostsAmount: ZERO,
        totalCost: cost,
        unitCost: cost
          .dividedBy(command.quantity)
          .toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP),
        createdByUserId: command.actorUserId,
      },
      select: { id: true },
    });
    if (fifoPlan !== null) await this.applyFifoPlan(tx, created.id, fifoPlan);
    return { totalCost: cost, valuationId: created.id };
  }

  /** Reversa una devolución a proveedor valorizada (reingresa el costo y restituye la capa). */
  async reverseSupplierReturn(
    tx: Prisma.TransactionClient,
    command: {
      purchaseReturnLineId: string;
      newInventoryMovementId: string;
      actorUserId: string;
    },
  ): Promise<{ totalCost: Prisma.Decimal } | null> {
    const original = await tx.inventoryValuation.findFirst({
      where: {
        purchaseReturnLineId: command.purchaseReturnLineId,
        sourceType: InventoryValuationSourceType.SUPPLIER_RETURN,
        eventType: InventoryValuationEventType.ORIGINAL,
        reversedByValuation: null,
      },
    });
    if (original === null) return null;
    await tx.inventoryValuation.create({
      data: {
        productId: original.productId,
        inventoryMovementId: command.newInventoryMovementId,
        sourceType: InventoryValuationSourceType.SUPPLIER_RETURN,
        purchaseReturnLineId: command.purchaseReturnLineId,
        eventType: InventoryValuationEventType.REVERSAL,
        reversesValuationId: original.id,
        method: original.method,
        quantity: original.quantity,
        purchasePriceAmount: original.purchasePriceAmount,
        nonCreditableTaxAmount: ZERO,
        additionalCostsAmount: ZERO,
        totalCost: original.totalCost,
        unitCost: original.unitCost,
        createdByUserId: command.actorUserId,
      },
    });
    await this.restoreFifoConsumptions(tx, original.id);
    return { totalCost: original.totalCost };
  }

  private async planFifo(
    tx: Prisma.TransactionClient,
    productId: string,
    quantity: Prisma.Decimal,
  ): Promise<FifoPlan> {
    const layers = await tx.$queryRaw<
      {
        id: string;
        remainingQuantity: Prisma.Decimal;
        remainingValue: Prisma.Decimal;
      }[]
    >(Prisma.sql`
      SELECT id, remaining_quantity AS "remainingQuantity", remaining_value AS "remainingValue"
      FROM inventory_cost_layers
      WHERE product_id = ${productId}::uuid AND remaining_quantity > 0
      ORDER BY layer_date ASC, id ASC
      FOR UPDATE
    `);
    const plan = planFifoConsumption(
      layers.map((l) => ({
        id: l.id,
        remainingQuantity: new Prisma.Decimal(l.remainingQuantity),
        remainingValue: new Prisma.Decimal(l.remainingValue),
      })),
      quantity,
    );
    if (plan === null) {
      throw new ConflictException(
        'No se puede costear: las capas FIFO del producto no alcanzan para la cantidad solicitada',
      );
    }
    return plan;
  }

  private async applyFifoPlan(
    tx: Prisma.TransactionClient,
    valuationId: string,
    plan: FifoPlan,
  ): Promise<void> {
    for (const a of plan.allocations) {
      await tx.inventoryCostLayer.update({
        where: { id: a.layerId },
        data: {
          remainingQuantity: { decrement: a.quantity },
          remainingValue: { decrement: a.value },
        },
      });
      await tx.inventoryCostLayerConsumption.create({
        data: {
          layerId: a.layerId,
          inventoryValuationId: valuationId,
          quantity: a.quantity,
          value: a.value,
        },
      });
    }
  }

  private async restoreFifoConsumptions(
    tx: Prisma.TransactionClient,
    originalValuationId: string,
  ): Promise<void> {
    const consumptions = await tx.inventoryCostLayerConsumption.findMany({
      where: { inventoryValuationId: originalValuationId, restoredAt: null },
    });
    for (const c of consumptions) {
      await tx.inventoryCostLayer.update({
        where: { id: c.layerId },
        data: {
          remainingQuantity: { increment: c.quantity },
          remainingValue: { increment: c.value },
        },
      });
      await tx.inventoryCostLayerConsumption.update({
        where: { id: c.id },
        data: { restoredAt: new Date() },
      });
    }
  }

  /**
   * R7: costo unitario vigente (promedio) o capas FIFO para una salida no comercial (ajuste negativo).
   */
  async consumeForAdjustment(
    tx: Prisma.TransactionClient,
    command: {
      productId: string;
      quantity: Prisma.Decimal;
      inventoryMovementId: string;
      adjustmentRequestId: string;
      actorUserId: string;
    },
  ): Promise<{ totalCost: Prisma.Decimal; valuationId: string } | null> {
    assertValidValuationQuantity(command.quantity);
    const product = await tx.product.findUniqueOrThrow({
      where: { id: command.productId },
      select: { valuationMethod: true },
    });
    if (product.valuationMethod === null) {
      return null;
    }
    const pool = await this.computeCurrentPool(tx, command.productId);
    if (pool.quantity.lessThan(command.quantity)) {
      throw new ConflictException(
        'No se puede costear el ajuste: el stock valorizado del producto es insuficiente',
      );
    }
    const fifoPlan =
      product.valuationMethod === InventoryValuationMethod.FIFO
        ? await this.planFifo(tx, command.productId, command.quantity)
        : null;
    const cost =
      fifoPlan !== null
        ? { totalCost: fifoPlan.totalCost, unitCost: fifoPlan.unitCost }
        : computeSaleConsumptionCost(
            pool.quantity,
            pool.value,
            command.quantity,
          );
    const created = await tx.inventoryValuation.create({
      data: {
        productId: command.productId,
        inventoryMovementId: command.inventoryMovementId,
        sourceType: InventoryValuationSourceType.ADJUSTMENT_OUT,
        adjustmentRequestId: command.adjustmentRequestId,
        eventType: InventoryValuationEventType.ORIGINAL,
        method: product.valuationMethod,
        quantity: command.quantity,
        purchasePriceAmount: cost.totalCost,
        nonCreditableTaxAmount: ZERO,
        additionalCostsAmount: ZERO,
        totalCost: cost.totalCost,
        unitCost: cost.unitCost,
        createdByUserId: command.actorUserId,
      },
      select: { id: true },
    });
    if (fifoPlan !== null) {
      await this.applyFifoPlan(tx, created.id, fifoPlan);
    }
    return { totalCost: cost.totalCost, valuationId: created.id };
  }

  /**
   * R7: ingreso valorizado no comercial (saldo inicial o ajuste positivo). Crea el evento y,
   * para FIFO, la capa correspondiente.
   */
  async recordIncrease(
    tx: Prisma.TransactionClient,
    command: {
      productId: string;
      quantity: Prisma.Decimal;
      unitCost: Prisma.Decimal;
      totalCost: Prisma.Decimal;
      source: 'OPENING' | 'ADJUSTMENT';
      inventoryMovementId: string | null;
      openingLineId?: string;
      adjustmentRequestId?: string;
      actorUserId: string;
    },
  ): Promise<{ valuationId: string }> {
    assertValidValuationQuantity(command.quantity);
    const product = await tx.product.findUniqueOrThrow({
      where: { id: command.productId },
      select: { valuationMethod: true },
    });
    if (product.valuationMethod === null) {
      throw new ConflictException(
        'El producto no tiene método de valorización configurado',
      );
    }
    const created = await tx.inventoryValuation.create({
      data: {
        productId: command.productId,
        inventoryMovementId: command.inventoryMovementId,
        sourceType:
          command.source === 'OPENING'
            ? InventoryValuationSourceType.OPENING
            : InventoryValuationSourceType.ADJUSTMENT_IN,
        openingLineId: command.openingLineId ?? null,
        adjustmentRequestId: command.adjustmentRequestId ?? null,
        eventType: InventoryValuationEventType.ORIGINAL,
        method: product.valuationMethod,
        quantity: command.quantity,
        purchasePriceAmount: command.totalCost,
        nonCreditableTaxAmount: ZERO,
        additionalCostsAmount: ZERO,
        totalCost: command.totalCost,
        unitCost: command.unitCost,
        createdByUserId: command.actorUserId,
      },
      select: { id: true },
    });
    if (product.valuationMethod === InventoryValuationMethod.FIFO) {
      await tx.inventoryCostLayer.create({
        data: {
          productId: command.productId,
          source:
            command.source === 'OPENING'
              ? CostLayerSource.OPENING
              : CostLayerSource.ADJUSTMENT,
          originalQuantity: command.quantity,
          remainingQuantity: command.quantity,
          originalValue: command.totalCost,
          remainingValue: command.totalCost,
        },
      });
    }
    return { valuationId: created.id };
  }

  /** Capas FIFO: suma de valor restante vigente por producto (para conciliación). */
  async fifoRemaining(
    tx: Prisma.TransactionClient,
    productId: string,
  ): Promise<{ quantity: Prisma.Decimal; value: Prisma.Decimal }> {
    const agg = await tx.inventoryCostLayer.aggregate({
      where: { productId },
      _sum: { remainingQuantity: true, remainingValue: true },
    });
    return {
      quantity: agg._sum.remainingQuantity ?? ZERO,
      value: agg._sum.remainingValue ?? ZERO,
    };
  }

  private async computeCurrentPool(
    tx: Prisma.TransactionClient,
    productId: string,
  ): Promise<{ quantity: Prisma.Decimal; value: Prisma.Decimal }> {
    const groups = await tx.inventoryValuation.groupBy({
      by: ['sourceType', 'eventType'],
      where: { productId },
      _sum: { quantity: true, totalCost: true },
    });

    let quantity = ZERO;
    let value = ZERO;
    for (const row of groups) {
      const sign = valuationEventSign(row.sourceType, row.eventType);
      quantity = quantity.plus((row._sum.quantity ?? ZERO).mul(sign));
      value = value.plus((row._sum.totalCost ?? ZERO).mul(sign));
    }
    // R7: costos adicionales capitalizados (importaciones) integran el valor de la reserva.
    const adjustments = await tx.inventoryCostAdjustment.aggregate({
      where: { productId },
      _sum: { amount: true },
    });
    value = value.plus(adjustments._sum.amount ?? ZERO);
    return { quantity, value };
  }
}
