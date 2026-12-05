import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AdvanceTaxMode,
  InventoryMovementOrigin,
  InventoryMovementType,
  InventoryValuationMethod,
  OpeningRecognition,
  Prisma,
  RoleName,
} from '@prisma/client';
import { AccountingEngine } from '../accounting/accounting.engine';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { isValidDateOnly } from '../common/date/business-date';
import { PrismaService } from '../database/prisma.service';
import { createHash } from 'node:crypto';
import {
  buildOpeningTemplate,
  OpeningImportRow,
  parseOpeningFile,
} from './opening-import.parser';
import { StockMovementEngine } from '../inventory/stock-movement.engine';
import { InventoryValuationEngine } from '../inventory-valuation/inventory-valuation.engine';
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
import { AccountingSystemKey, AccountingSourceType } from '@prisma/client';

export interface Actor {
  id: string;
  role: RoleName;
  ip: string | null;
}

const ADJUST_REQUEST_ROLES: readonly RoleName[] = [
  RoleName.ADMIN,
  RoleName.ACCOUNTANT,
  RoleName.WAREHOUSE,
];

/**
 * R7 (C, D-04/D-05/D-08/D-14): administración de la valorización — parámetros contables, método
 * por producto con candado y corte, saldos iniciales valorizados (con o sin asiento), solicitudes
 * de ajuste de inventario con aprobación, kardex valorizado y productos sin valorizar.
 */
@Injectable()
export class ValuationAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly accounting: AccountingEngine,
    private readonly stock: StockMovementEngine,
    private readonly valuation: InventoryValuationEngine,
  ) {}

  // ------------------------------------------------------------------ parámetros
  async getSettings(role: RoleName): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar los parámetros contables');
    const row = await this.prisma.accountingSettings.findUnique({
      where: { id: 'singleton' },
    });
    return {
      advanceTaxMode: row?.advanceTaxMode ?? null,
      defaultValuationMethod: row?.defaultValuationMethod ?? null,
      materialityAmount: (row?.materialityAmount ?? ZERO).toFixed(2),
    };
  }

  async updateSettings(
    input: {
      advanceTaxMode?: AdvanceTaxMode | null;
      defaultValuationMethod?: InventoryValuationMethod | null;
      materialityAmount?: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'modificar parámetros contables',
    );
    const data: Prisma.AccountingSettingsUncheckedUpdateInput = {
      updatedByUserId: actor.id,
    };
    if (input.advanceTaxMode !== undefined)
      data.advanceTaxMode = input.advanceTaxMode;
    if (input.defaultValuationMethod !== undefined)
      data.defaultValuationMethod = input.defaultValuationMethod;
    if (input.materialityAmount !== undefined) {
      const m = dec(input.materialityAmount);
      if (m.isNegative())
        throw new BadRequestException('La materialidad no puede ser negativa');
      data.materialityAmount = m;
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.accountingSettings.upsert({
        where: { id: 'singleton' },
        update: data,
        create: { id: 'singleton', ...(data as object) },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'ACCOUNTING',
        action: AuditAction.R7_SETTINGS_CHANGED,
        entityType: 'AccountingSettings',
        entityId: null,
        description: 'Parámetros contables de R7 modificados',
        metadata: { changedFields: Object.keys(input) },
        ipAddress: actor.ip,
        client: tx,
      });
    });
    return this.getSettings(actor.role);
  }

  // ------------------------------------------------------------------ método de valorización
  /**
   * D-14: asigna o cambia el método de valorización de un producto.
   * - Sin historial valorizado: libre (queda registrado).
   * - Con historial: exige motivo, fecha de corte no futura y conciliación previa (stock físico =
   *   cantidad valorizada). Nunca recalcula costos históricos: al pasar a FIFO se abre UNA capa con el
   *   valor vigente; al pasar a promedio las capas se retiran sin afectar el valor.
   * - No se puede quitar el método a un producto con historial.
   */
  async setMethod(
    productId: string,
    input: {
      method: InventoryValuationMethod | null;
      effectiveDate?: string;
      reason?: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'cambiar el método de valorización',
    );
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        {
          id: string;
          method: InventoryValuationMethod | null;
          stock: Prisma.Decimal;
          tracked: boolean;
        }[]
      >(Prisma.sql`
        SELECT id, valuation_method AS method, stock_current AS stock, is_inventory_tracked AS tracked
        FROM products WHERE id = ${productId}::uuid FOR UPDATE
      `);
      const p = rows[0];
      if (p === undefined)
        throw new NotFoundException('Producto no encontrado');
      if (!p.tracked)
        throw new BadRequestException('El producto no controla inventario');
      if (p.method === input.method)
        throw businessConflict(
          'El producto ya tiene ese método',
          'VALUATION_METHOD_UNCHANGED',
        );

      const pool = await this.valuation.currentPool(tx, productId);
      const events = await tx.inventoryValuation.count({
        where: { productId },
      });
      const hasHistory = events > 0;
      const effective = input.effectiveDate ?? todayLima();
      if (!isValidDateOnly(effective))
        throw new BadRequestException('Fecha de corte inválida');
      if (hasHistory) {
        if (input.method === null)
          throw businessConflict(
            'No se puede quitar el método a un producto con historial valorizado',
            'VALUATION_METHOD_LOCKED',
          );
        if (input.reason === undefined || input.reason.trim().length < 10)
          throw businessConflict(
            'Indique el motivo del cambio (mínimo 10 caracteres)',
            'VALUATION_CHANGE_REASON_REQUIRED',
          );
        if (effective > todayLima())
          throw businessConflict(
            'La fecha de corte no puede ser futura',
            'VALUATION_CUT_DATE_FUTURE',
          );
        if (!dec(p.stock).equals(pool.quantity))
          throw businessConflict(
            `Conciliación previa requerida: el stock físico (${dec(p.stock).toFixed(3)}) no coincide con la cantidad valorizada (${pool.quantity.toFixed(3)})`,
            'VALUATION_PHYSICAL_MISMATCH',
          );
      }

      await tx.product.update({
        where: { id: productId },
        data: { valuationMethod: input.method },
      });

      if (hasHistory) {
        // Capas coherentes con el nuevo método, sin alterar el valor valorizado.
        await tx.inventoryCostLayer.updateMany({
          where: { productId },
          data: { remainingQuantity: ZERO, remainingValue: ZERO },
        });
        if (
          input.method === InventoryValuationMethod.FIFO &&
          pool.quantity.greaterThan(0)
        ) {
          await tx.inventoryCostLayer.create({
            data: {
              productId,
              source: 'ADJUSTMENT',
              originalQuantity: pool.quantity,
              remainingQuantity: pool.quantity,
              originalValue: pool.value,
              remainingValue: pool.value,
            },
          });
        }
      }
      await tx.inventoryValuationMethodChange.create({
        data: {
          productId,
          fromMethod: p.method,
          toMethod: input.method,
          effectiveDate: new Date(`${effective}T00:00:00.000Z`),
          reason: (input.reason ?? 'Configuración inicial')
            .trim()
            .slice(0, 300),
          quantityAtCut: pool.quantity,
          valueAtCut: pool.value,
          authorizedByUserId: actor.id,
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'INVENTORY_VALUATION',
        action: AuditAction.VALUATION_METHOD_CHANGED,
        entityType: 'Product',
        entityId: productId,
        description: 'Método de valorización modificado',
        metadata: {
          productId,
          fromMethod: p.method ?? 'NONE',
          toMethod: input.method ?? 'NONE',
          reason: input.reason ?? null,
        },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        productId,
        method: input.method,
        quantityAtCut: pool.quantity.toFixed(3),
        valueAtCut: pool.value.toFixed(2),
        requiresOpeningValuation: dec(p.stock).greaterThan(pool.quantity),
      };
    });
  }

  /** Productos inventariables con stock sin valorizar (o sin método). */
  async listUnvalued(role: RoleName): Promise<Record<string, unknown>[]> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar la valorización');
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        sku: string;
        name: string;
        method: string | null;
        stock: Prisma.Decimal;
        valued: Prisma.Decimal;
      }[]
    >(Prisma.sql`
      SELECT p.id, p.sku AS sku, p.name, p.valuation_method::text AS method, p.stock_current AS stock,
        COALESCE((SELECT SUM(CASE
            WHEN v.source_type IN ('PURCHASE_RECEIPT','OPENING','ADJUSTMENT_IN','SALE_RETURN') AND v.event_type = 'ORIGINAL' THEN v.quantity
            WHEN v.source_type IN ('SALE','ADJUSTMENT_OUT','SUPPLIER_RETURN') AND v.event_type = 'REVERSAL' THEN v.quantity
            ELSE -v.quantity END)
          FROM inventory_valuations v WHERE v.product_id = p.id), 0) AS valued
      FROM products p
      WHERE p.is_inventory_tracked = true AND p.stock_current > 0
      ORDER BY p.sku
    `);
    return rows
      .filter((r) => dec(r.stock).greaterThan(dec(r.valued)))
      .map((r) => ({
        productId: r.id,
        code: r.sku,
        name: r.name,
        method: r.method,
        stock: dec(r.stock).toFixed(3),
        valuedQuantity: dec(r.valued).toFixed(3),
        unvaluedQuantity: dec(r.stock).minus(dec(r.valued)).toFixed(3),
      }));
  }

  /** Kardex valorizado de un producto en un rango de fechas. */
  async kardex(
    productId: string,
    query: { from?: string; to?: string },
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(role, R7_ACCOUNTING_READ, 'consultar el kardex valorizado');
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      select: { id: true, sku: true, name: true, valuationMethod: true },
    });
    if (product === null) throw new NotFoundException('Producto no encontrado');
    const events = await this.prisma.inventoryValuation.findMany({
      where: { productId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const adjustments = await this.prisma.inventoryCostAdjustment.findMany({
      where: { productId },
      orderBy: { createdAt: 'asc' },
    });
    type Row = {
      at: Date;
      kind: string;
      quantity: Prisma.Decimal;
      unitCost: Prisma.Decimal;
      value: Prisma.Decimal;
      sign: 1 | -1 | 0;
      ref: string | null;
    };
    const timeline: Row[] = [
      ...events.map((e): Row => {
        const entrySource = [
          'PURCHASE_RECEIPT',
          'OPENING',
          'ADJUSTMENT_IN',
        ].includes(e.sourceType);
        const sign: 1 | -1 = (
          entrySource ? e.eventType === 'ORIGINAL' : e.eventType === 'REVERSAL'
        )
          ? 1
          : -1;
        return {
          at: e.createdAt,
          kind: `${e.sourceType}_${e.eventType}`,
          quantity: e.quantity,
          unitCost: e.unitCost,
          value: e.totalCost,
          sign,
          ref: e.inventoryMovementId,
        };
      }),
      ...adjustments.map((a): Row => ({
        at: a.createdAt,
        kind: 'IMPORT_COST_ADJUSTMENT',
        quantity: ZERO,
        unitCost: ZERO,
        value: a.amount,
        sign: 0,
        ref: a.importCostCapitalizationLineId,
      })),
    ].sort((a, b) => a.at.getTime() - b.at.getTime());
    let qty = ZERO;
    let val = ZERO;
    const from =
      query.from !== undefined ? new Date(`${query.from}T00:00:00.000Z`) : null;
    const to =
      query.to !== undefined ? new Date(`${query.to}T23:59:59.999Z`) : null;
    let opening = { quantity: ZERO, value: ZERO };
    const lines: Record<string, unknown>[] = [];
    for (const r of timeline) {
      const before = from !== null && r.at < from;
      if (r.sign === 0) val = val.plus(r.value);
      else {
        qty = qty.plus(r.quantity.mul(r.sign));
        val = val.plus(r.value.mul(r.sign));
      }
      if (before) {
        opening = { quantity: qty, value: val };
        continue;
      }
      if (to !== null && r.at > to) continue;
      lines.push({
        date: r.at.toISOString(),
        kind: r.kind,
        quantity: r.quantity.mul(r.sign === 0 ? 0 : r.sign).toFixed(3),
        unitCost: r.unitCost.toFixed(6),
        value: r.value.mul(r.sign === 0 ? 1 : r.sign).toFixed(2),
        balanceQuantity: qty.toFixed(3),
        balanceValue: val.toFixed(2),
        balanceUnitCost: qty.greaterThan(0)
          ? val.dividedBy(qty).toDecimalPlaces(6).toFixed(6)
          : '0.000000',
        movementId: r.ref,
      });
    }
    return {
      product: {
        id: product.id,
        code: product.sku,
        name: product.name,
        method: product.valuationMethod,
      },
      opening: {
        quantity: opening.quantity.toFixed(3),
        value: opening.value.toFixed(2),
      },
      lines,
      closing: { quantity: qty.toFixed(3), value: val.toFixed(2) },
    };
  }

  // ------------------------------------------------------------------ saldo inicial valorizado (D-08)
  async createOpening(
    input: {
      accountingDate: string;
      recognition: OpeningRecognition;
      inventoryAccountId: string;
      counterpartAccountId?: string;
      notes?: string;
      lines: { productId: string; quantity: string; unitCost: string }[];
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'registrar saldos iniciales valorizados',
    );
    if (!isValidDateOnly(input.accountingDate))
      throw new BadRequestException('Fecha contable inválida');
    if (input.lines.length === 0)
      throw new BadRequestException('Indique al menos una línea');
    if (
      input.recognition === OpeningRecognition.POST_NEW &&
      !input.counterpartAccountId
    )
      throw businessConflict(
        'La contrapartida autorizada por el contador es obligatoria cuando el saldo aún no fue reconocido',
        'OPENING_COUNTERPART_REQUIRED',
      );
    if (
      new Set(input.lines.map((l) => l.productId)).size !== input.lines.length
    )
      throw new BadRequestException(
        'Un producto no puede repetirse en el documento',
      );
    return this.prisma.$transaction(async (tx) => {
      const number = await nextDocumentNumber(tx, 'INVENTORY_OPENING', 'SIV');
      const doc = await tx.inventoryOpeningValuation.create({
        data: {
          number,
          accountingDate: new Date(`${input.accountingDate}T00:00:00.000Z`),
          recognition: input.recognition,
          inventoryAccountId: input.inventoryAccountId,
          counterpartAccountId: input.counterpartAccountId ?? null,
          notes: input.notes ?? null,
          createdByUserId: actor.id,
          lines: {
            create: input.lines.map((l) => {
              const q = dec(l.quantity);
              const u = dec(l.unitCost);
              if (q.lessThanOrEqualTo(0) || u.isNegative())
                throw new BadRequestException(
                  'Cantidad y costo unitario deben ser válidos',
                );
              return {
                productId: l.productId,
                quantity: q,
                unitCost: u,
                totalValue: round2(q.mul(u)),
              };
            }),
          },
        },
        select: { id: true, number: true },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'INVENTORY_VALUATION',
        action: AuditAction.INVENTORY_OPENING_CONFIRMED,
        entityType: 'InventoryOpeningValuation',
        entityId: doc.id,
        description: `Saldo inicial valorizado ${doc.number} registrado (borrador)`,
        metadata: { documentId: doc.id, number: doc.number, status: 'DRAFT' },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: doc.id, number: doc.number, status: 'DRAFT' };
    });
  }

  async confirmOpening(
    id: string,
    actor: Actor,
    existingTx?: Prisma.TransactionClient,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'confirmar saldos iniciales valorizados',
    );
    const run = <T>(
      fn: (tx: Prisma.TransactionClient) => Promise<T>,
    ): Promise<T> =>
      existingTx !== undefined ? fn(existingTx) : this.prisma.$transaction(fn);
    return run(async (tx) => {
      const locked = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`
        SELECT status::text FROM inventory_opening_valuations WHERE id = ${id}::uuid FOR UPDATE`);
      if (locked[0] === undefined)
        throw new NotFoundException('Documento no encontrado');
      if (locked[0].status !== 'DRAFT')
        throw businessConflict(
          'El documento ya fue confirmado',
          'OPENING_ALREADY_CONFIRMED',
        );
      const doc = await tx.inventoryOpeningValuation.findUniqueOrThrow({
        where: { id },
        include: { lines: true },
      });
      let total = ZERO;
      for (const line of doc.lines) {
        const prod = await tx.$queryRaw<
          { stock: Prisma.Decimal; method: InventoryValuationMethod | null }[]
        >(Prisma.sql`SELECT stock_current AS stock, valuation_method AS method FROM products
          WHERE id = ${line.productId}::uuid FOR UPDATE`);
        if (prod[0] === undefined)
          throw new NotFoundException('Producto no encontrado');
        let method = prod[0].method;
        if (method === null) {
          const s = await tx.accountingSettings.findUnique({
            where: { id: 'singleton' },
          });
          method = s?.defaultValuationMethod ?? null;
          if (method === null)
            throw businessConflict(
              'El producto no tiene método de valorización ni existe un método por defecto configurado',
              'VALUATION_METHOD_REQUIRED',
            );
          await tx.product.update({
            where: { id: line.productId },
            data: { valuationMethod: method },
          });
        }
        const pool = await this.valuation.currentPool(tx, line.productId);
        const unvalued = dec(prod[0].stock).minus(pool.quantity);
        if (line.quantity.greaterThan(unvalued))
          throw businessConflict(
            'El saldo inicial no puede crear cantidad: excede el stock físico aún sin valorizar',
            'OPENING_EXCEEDS_UNVALUED_STOCK',
          );
        await this.valuation.recordIncrease(tx, {
          productId: line.productId,
          quantity: line.quantity,
          unitCost: line.unitCost,
          totalCost: line.totalValue,
          source: 'OPENING',
          inventoryMovementId: null,
          openingLineId: line.id,
          actorUserId: actor.id,
        });
        total = total.plus(line.totalValue);
      }
      const accountingDateOnly = doc.accountingDate.toISOString().slice(0, 10);
      if (doc.recognition === OpeningRecognition.POST_NEW) {
        await this.accounting.postGeneric(tx, {
          sourceType: AccountingSourceType.INVENTORY_OPENING,
          sourceId: doc.id,
          description: `Saldo inicial de inventario ${doc.number}`,
          accountingDateOnly,
          actorUserId: actor.id,
          ipAddress: actor.ip,
          lines: [
            {
              accountId: doc.inventoryAccountId as string,
              debitAmount: total,
              creditAmount: ZERO,
            },
            {
              accountId: doc.counterpartAccountId as string,
              debitAmount: ZERO,
              creditAmount: total,
            },
          ],
        });
      } else {
        // LINK_EXISTING: el saldo ya está en un asiento de apertura; solo se vincula y concilia.
        const existing = await tx.accountingEntryLine.findFirst({
          where: {
            accountId: doc.inventoryAccountId as string,
            debitAmount: { gt: 0 },
            entry: {
              sourceType: AccountingSourceType.OPENING,
              eventType: 'ORIGINAL',
            },
          },
          select: { id: true },
        });
        if (existing === null)
          throw businessConflict(
            'No existe un asiento de apertura con débito en la cuenta de inventario indicada; no se vincula sin respaldo contable',
            'OPENING_ENTRY_NOT_FOUND',
          );
        // Conciliación con R6: lo vinculado en conjunto no puede exceder lo reconocido en la apertura.
        const recognized = await tx.accountingEntryLine.aggregate({
          where: {
            accountId: doc.inventoryAccountId as string,
            entry: { sourceType: AccountingSourceType.OPENING },
          },
          _sum: { debitAmount: true, creditAmount: true },
        });
        const recognizedNet = dec(recognized._sum.debitAmount ?? 0).minus(
          dec(recognized._sum.creditAmount ?? 0),
        );
        const linkedBefore = await tx.inventoryOpeningValuationLine.aggregate({
          where: {
            opening: {
              status: 'CONFIRMED',
              recognition: OpeningRecognition.LINK_EXISTING,
              inventoryAccountId: doc.inventoryAccountId,
              id: { not: id },
            },
          },
          _sum: { totalValue: true },
        });
        const linked = dec(linkedBefore._sum.totalValue ?? 0).plus(total);
        if (linked.greaterThan(recognizedNet))
          throw businessConflict(
            `Los saldos vinculados (${linked.toFixed(2)}) exceden lo reconocido en el asiento de apertura (${recognizedNet.toFixed(2)})`,
            'OPENING_EXCEEDS_RECOGNIZED_BALANCE',
          );
      }
      await tx.inventoryOpeningValuation.update({
        where: { id },
        data: { status: 'CONFIRMED', confirmedAt: new Date() },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'INVENTORY_VALUATION',
        action: AuditAction.INVENTORY_OPENING_CONFIRMED,
        entityType: 'InventoryOpeningValuation',
        entityId: id,
        description: `Saldo inicial valorizado ${doc.number} confirmado`,
        metadata: {
          documentId: id,
          number: doc.number,
          status: 'CONFIRMED',
          kind: doc.recognition,
        },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        id,
        number: doc.number,
        status: 'CONFIRMED',
        totalValue: total.toFixed(2),
        recognition: doc.recognition,
      };
    });
  }

  // ------------------------------------------------------------------ carga masiva (Excel)
  async openingTemplate(role: RoleName): Promise<Buffer> {
    assertRole(
      role,
      R7_ACCOUNTING_WRITE,
      'descargar la plantilla de saldos iniciales',
    );
    return buildOpeningTemplate();
  }

  private async evaluateImport(
    tx: Prisma.TransactionClient | PrismaService,
    rows: OpeningImportRow[],
    options: { recognition: OpeningRecognition; inventoryAccountId: string },
  ): Promise<{
    rows: Record<string, unknown>[];
    errorCount: number;
    totalValue: Prisma.Decimal;
    r6: Record<string, unknown> | null;
  }> {
    const seen = new Set<string>();
    const out: Record<string, unknown>[] = [];
    let total = ZERO;
    let errorCount = 0;
    const settings = await tx.accountingSettings.findUnique({
      where: { id: 'singleton' },
    });
    for (const r of rows) {
      const errors: string[] = [];
      const sku = r.sku.trim();
      let productId: string | null = null;
      let value = ZERO;
      if (sku === '') errors.push('SKU obligatorio');
      else if (seen.has(sku.toUpperCase()))
        errors.push('SKU repetido en el archivo');
      seen.add(sku.toUpperCase());
      const q = /^\d+(\.\d{1,3})?$/.test(r.quantity) ? dec(r.quantity) : null;
      const u = /^\d+(\.\d{1,6})?$/.test(r.unitCost) ? dec(r.unitCost) : null;
      if (q === null || q.lessThanOrEqualTo(0))
        errors.push('Cantidad inválida (mayor que cero, hasta 3 decimales)');
      if (u === null)
        errors.push('Costo unitario inválido (≥ 0, hasta 6 decimales)');
      if (sku !== '') {
        const p = await tx.product.findFirst({
          where: { sku: { equals: sku, mode: 'insensitive' } },
          select: {
            id: true,
            isInventoryTracked: true,
            status: true,
            stockCurrent: true,
            valuationMethod: true,
          },
        });
        if (p === null) errors.push('Producto inexistente');
        else {
          productId = p.id;
          if (!p.isInventoryTracked)
            errors.push('El producto no controla inventario');
          if (
            p.valuationMethod === null &&
            settings?.defaultValuationMethod == null
          )
            errors.push(
              'Sin método de valorización (asigne uno al producto o un método por defecto)',
            );
          const pool = await this.valuation.currentPool(tx, p.id);
          const unvalued = dec(p.stockCurrent).minus(pool.quantity);
          if (q !== null && q.greaterThan(unvalued))
            errors.push(
              `Excede el stock físico sin valorizar (${unvalued.toFixed(3)})`,
            );
          if (r.location !== null) {
            const [wh, loc] = r.location.split('/');
            const location =
              loc === undefined
                ? null
                : await tx.warehouseLocation.findFirst({
                    where: {
                      code: { equals: loc.trim(), mode: 'insensitive' },
                      warehouse: {
                        code: { equals: wh.trim(), mode: 'insensitive' },
                      },
                    },
                    select: { id: true, status: true },
                  });
            if (location === null)
              errors.push('Ubicación inexistente (use ALMACEN/UBICACION)');
            else if (location.status !== 'ACTIVE')
              errors.push('Ubicación inactiva');
            else {
              const bal = await tx.stockBalance.findUnique({
                where: {
                  productId_locationId: {
                    productId: p.id,
                    locationId: location.id,
                  },
                },
              });
              if (q !== null && (bal === null || bal.quantity.lessThan(q)))
                errors.push(
                  'La ubicación no tiene stock suficiente del producto',
                );
            }
          }
        }
      }
      if (q !== null && u !== null) value = round2(q.mul(u));
      if (errors.length > 0) errorCount += 1;
      else total = total.plus(value);
      out.push({
        rowNumber: r.rowNumber,
        sku,
        productId,
        location: r.location,
        quantity: r.quantity,
        unitCost: r.unitCost,
        totalValue: value.toFixed(2),
        errors,
        valid: errors.length === 0,
      });
    }
    let r6: Record<string, unknown> | null = null;
    if (options.recognition === OpeningRecognition.LINK_EXISTING) {
      const recognized = await tx.accountingEntryLine.aggregate({
        where: {
          accountId: options.inventoryAccountId,
          entry: { sourceType: AccountingSourceType.OPENING },
        },
        _sum: { debitAmount: true, creditAmount: true },
      });
      const recognizedNet = dec(recognized._sum.debitAmount ?? 0).minus(
        dec(recognized._sum.creditAmount ?? 0),
      );
      const linked = await tx.inventoryOpeningValuationLine.aggregate({
        where: {
          opening: {
            status: 'CONFIRMED',
            recognition: OpeningRecognition.LINK_EXISTING,
            inventoryAccountId: options.inventoryAccountId,
          },
        },
        _sum: { totalValue: true },
      });
      const linkedBefore = dec(linked._sum.totalValue ?? 0);
      r6 = {
        recognizedInOpeningEntry: recognizedNet.toFixed(2),
        alreadyLinked: linkedBefore.toFixed(2),
        thisLoad: total.toFixed(2),
        remainingAfter: recognizedNet
          .minus(linkedBefore)
          .minus(total)
          .toFixed(2),
        withinRecognizedBalance: recognizedNet
          .minus(linkedBefore)
          .minus(total)
          .greaterThanOrEqualTo(0),
      };
    }
    return { rows: out, errorCount, totalValue: total, r6 };
  }

  async previewOpeningImport(
    file: { buffer: Buffer; name: string },
    options: {
      accountingDate: string;
      recognition: OpeningRecognition;
      inventoryAccountId: string;
      counterpartAccountId?: string;
    },
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(
      role,
      R7_ACCOUNTING_WRITE,
      'importar saldos iniciales valorizados',
    );
    const rows = await parseOpeningFile(file.buffer, file.name);
    const fileHash = createHash('sha256').update(file.buffer).digest('hex');
    const result = await this.prisma.$transaction(
      (tx) => this.evaluateImport(tx, rows, options),
      { isolationLevel: 'RepeatableRead' },
    );
    const duplicate = await this.prisma.inventoryOpeningValuation.findUnique({
      where: { sourceFileHash: fileHash },
      select: { number: true },
    });
    const previewHash = createHash('sha256')
      .update(JSON.stringify({ fileHash, options }))
      .digest('hex');
    return {
      fileName: file.name,
      fileHash,
      previewHash,
      rowCount: rows.length,
      errorCount: result.errorCount,
      validCount: rows.length - result.errorCount,
      totalValue: result.totalValue.toFixed(2),
      alreadyImportedAs: duplicate?.number ?? null,
      reconciliationWithOpening: result.r6,
      rows: result.rows,
      canConfirm:
        result.errorCount === 0 &&
        duplicate === null &&
        (result.r6 === null || result.r6['withinRecognizedBalance'] === true) &&
        (options.recognition === OpeningRecognition.LINK_EXISTING ||
          !!options.counterpartAccountId),
    };
  }

  /** Crea y confirma el saldo inicial en UNA transacción (todo o nada). Idempotente por hash del archivo. */
  async confirmOpeningImport(
    file: { buffer: Buffer; name: string },
    options: {
      accountingDate: string;
      recognition: OpeningRecognition;
      inventoryAccountId: string;
      counterpartAccountId?: string;
      notes?: string;
      previewHash: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'importar saldos iniciales valorizados',
    );
    if (!isValidDateOnly(options.accountingDate))
      throw new BadRequestException('Fecha contable inválida');
    if (
      options.recognition === OpeningRecognition.POST_NEW &&
      !options.counterpartAccountId
    )
      throw businessConflict(
        'La contrapartida autorizada por el contador es obligatoria cuando el saldo aún no fue reconocido',
        'OPENING_COUNTERPART_REQUIRED',
      );
    const rows = await parseOpeningFile(file.buffer, file.name);
    const fileHash = createHash('sha256').update(file.buffer).digest('hex');
    const { previewHash, ...opts } = options;
    const expected = createHash('sha256')
      .update(
        JSON.stringify({
          fileHash,
          options: {
            accountingDate: opts.accountingDate,
            recognition: opts.recognition,
            inventoryAccountId: opts.inventoryAccountId,
            counterpartAccountId: opts.counterpartAccountId,
          },
        }),
      )
      .digest('hex');
    if (expected !== previewHash)
      throw businessConflict(
        'La vista previa no corresponde a este archivo y parámetros; genérela de nuevo',
        'OPENING_PREVIEW_STALE',
      );
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('r7openimp'))`,
      );
      const dup = await tx.inventoryOpeningValuation.findUnique({
        where: { sourceFileHash: fileHash },
        select: { number: true },
      });
      if (dup !== null)
        throw businessConflict(
          `Este archivo ya fue importado como ${dup.number}`,
          'OPENING_FILE_ALREADY_IMPORTED',
        );
      const evaluated = await this.evaluateImport(tx, rows, opts);
      if (evaluated.errorCount > 0)
        throw businessConflict(
          `${evaluated.errorCount} fila(s) con errores; corrija el archivo`,
          'OPENING_IMPORT_HAS_ERRORS',
        );
      const number = await nextDocumentNumber(tx, 'INVENTORY_OPENING', 'SIV');
      const doc = await tx.inventoryOpeningValuation.create({
        data: {
          number,
          accountingDate: new Date(`${opts.accountingDate}T00:00:00.000Z`),
          recognition: opts.recognition,
          inventoryAccountId: opts.inventoryAccountId,
          counterpartAccountId: opts.counterpartAccountId ?? null,
          notes: (opts.notes ?? `Carga masiva ${file.name}`).slice(0, 300),
          sourceFileHash: fileHash,
          createdByUserId: actor.id,
          lines: {
            create: evaluated.rows.map((r) => {
              const q = dec(r['quantity'] as string);
              const u = dec(r['unitCost'] as string);
              return {
                productId: r['productId'] as string,
                quantity: q,
                unitCost: u,
                totalValue: round2(q.mul(u)),
              };
            }),
          },
        },
        select: { id: true },
      });
      const confirmed = await this.confirmOpening(doc.id, actor, tx);
      await this.audit.record({
        userId: actor.id,
        module: 'INVENTORY_VALUATION',
        action: AuditAction.INVENTORY_OPENING_IMPORTED,
        entityType: 'InventoryOpeningValuation',
        entityId: doc.id,
        description: `Saldo inicial ${number} importado desde Excel`,
        metadata: { documentId: doc.id, number, count: evaluated.rows.length },
        ipAddress: actor.ip,
        client: tx,
      });
      return { ...confirmed, rows: evaluated.rows.length, fileHash };
    });
  }

  async listOpenings(role: RoleName): Promise<Record<string, unknown>[]> {
    assertRole(
      role,
      R7_ACCOUNTING_READ,
      'consultar saldos iniciales valorizados',
    );
    const rows = await this.prisma.inventoryOpeningValuation.findMany({
      orderBy: { createdAt: 'desc' },
      include: { lines: true },
      take: 100,
    });
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      status: r.status,
      recognition: r.recognition,
      accountingDate: r.accountingDate.toISOString().slice(0, 10),
      lines: r.lines.length,
      totalValue: r.lines
        .reduce((s, l) => s.plus(l.totalValue), ZERO)
        .toFixed(2),
    }));
  }

  // ------------------------------------------------------------------ ajustes de inventario (D-05)
  async requestAdjustment(
    input: {
      productId: string;
      locationId: string;
      isIncrease: boolean;
      quantity: string;
      declaredUnitCost?: string;
      reason: string;
    },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      ADJUST_REQUEST_ROLES,
      'solicitar ajustes de inventario',
    );
    if (input.reason.trim().length < 10)
      throw new BadRequestException('Indique el motivo (mínimo 10 caracteres)');
    const q = dec(input.quantity);
    if (q.lessThanOrEqualTo(0))
      throw new BadRequestException('Cantidad inválida');
    return this.prisma.$transaction(async (tx) => {
      const product = await tx.product.findUnique({
        where: { id: input.productId },
        select: { isInventoryTracked: true },
      });
      if (product === null)
        throw new NotFoundException('Producto no encontrado');
      if (!product.isInventoryTracked)
        throw new BadRequestException('El producto no controla inventario');
      const number = await nextDocumentNumber(
        tx,
        'INVENTORY_ADJUSTMENT',
        'AJI',
      );
      const row = await tx.inventoryAdjustmentRequest.create({
        data: {
          number,
          productId: input.productId,
          locationId: input.locationId,
          isIncrease: input.isIncrease,
          quantity: q,
          declaredUnitCost:
            input.declaredUnitCost !== undefined
              ? dec(input.declaredUnitCost)
              : null,
          reason: input.reason.trim(),
          requestedByUserId: actor.id,
        },
        select: { id: true, number: true },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'INVENTORY',
        action: AuditAction.INVENTORY_ADJUSTMENT_REQUESTED,
        entityType: 'InventoryAdjustmentRequest',
        entityId: row.id,
        description: `Ajuste de inventario ${row.number} solicitado`,
        metadata: {
          documentId: row.id,
          number: row.number,
          productId: input.productId,
          reason: input.reason,
        },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: row.id, number: row.number, status: 'REQUESTED' };
    });
  }

  async listAdjustments(
    role: RoleName,
    status?: string,
  ): Promise<Record<string, unknown>[]> {
    assertRole(role, ADJUST_REQUEST_ROLES, 'consultar ajustes de inventario');
    const rows = await this.prisma.inventoryAdjustmentRequest.findMany({
      where: status ? { status: status as 'REQUESTED' } : {},
      orderBy: { requestedAt: 'desc' },
      take: 200,
      include: { product: { select: { sku: true, name: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      status: r.status,
      productId: r.productId,
      productCode: r.product.sku,
      productName: r.product.name,
      isIncrease: r.isIncrease,
      quantity: r.quantity.toFixed(3),
      declaredUnitCost: r.declaredUnitCost?.toFixed(6) ?? null,
      reason: r.reason,
      requestedAt: r.requestedAt.toISOString(),
      resolutionNote: r.resolutionNote,
    }));
  }

  async rejectAdjustment(
    id: string,
    note: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'rechazar ajustes de inventario',
    );
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`
        SELECT status::text FROM inventory_adjustment_requests WHERE id = ${id}::uuid FOR UPDATE`);
      if (rows[0] === undefined)
        throw new NotFoundException('Solicitud no encontrada');
      if (rows[0].status !== 'REQUESTED')
        throw businessConflict(
          'La solicitud ya fue resuelta',
          'ADJUSTMENT_ALREADY_RESOLVED',
        );
      await tx.inventoryAdjustmentRequest.update({
        where: { id },
        data: {
          status: 'REJECTED',
          resolvedByUserId: actor.id,
          resolvedAt: new Date(),
          resolutionNote: note.slice(0, 300),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'INVENTORY',
        action: AuditAction.INVENTORY_ADJUSTMENT_REJECTED,
        entityType: 'InventoryAdjustmentRequest',
        entityId: id,
        description: 'Ajuste de inventario rechazado',
        metadata: { documentId: id, reason: note },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id, status: 'REJECTED' };
    });
  }

  /**
   * Aprobación: mueve el stock con StockMovementEngine, valoriza (si el producto tiene método) y
   * postea el asiento: pérdida (Dr INVENTORY_ADJUSTMENT_LOSS / Cr inventario) o ganancia (Dr
   * inventario / Cr INVENTORY_ADJUSTMENT_GAIN). Un producto sin método solo mueve el stock físico.
   */
  async approveAdjustment(
    id: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'aprobar ajustes de inventario',
    );
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ status: string }[]>(Prisma.sql`
        SELECT status::text FROM inventory_adjustment_requests WHERE id = ${id}::uuid FOR UPDATE`);
      if (rows[0] === undefined)
        throw new NotFoundException('Solicitud no encontrada');
      if (rows[0].status !== 'REQUESTED')
        throw businessConflict(
          'La solicitud ya fue resuelta',
          'ADJUSTMENT_ALREADY_RESOLVED',
        );
      const req = await tx.inventoryAdjustmentRequest.findUniqueOrThrow({
        where: { id },
      });
      const movement = await this.stock.apply(tx, {
        productId: req.productId,
        quantity: req.quantity,
        movementType: req.isIncrease
          ? InventoryMovementType.ADJUSTMENT_IN
          : InventoryMovementType.ADJUSTMENT_OUT,
        origin: InventoryMovementOrigin.MANUAL,
        reason: `Ajuste ${req.number}: ${req.reason}`.slice(0, 200),
        notes: null,
        actorUserId: actor.id,
        ipAddress: actor.ip,
        referenceType: 'InventoryAdjustmentRequest',
        referenceId: req.id,
        locationId: req.locationId,
      });
      let valuedAmount: Prisma.Decimal | null = null;
      const product = await tx.product.findUniqueOrThrow({
        where: { id: req.productId },
        select: {
          valuationMethod: true,
          category: { select: { inventoryAccountId: true } },
        },
      });
      if (product.valuationMethod !== null) {
        let accountId = product.category.inventoryAccountId;
        if (accountId === null) {
          const key = await tx.account.findFirst({
            where: {
              systemKey: AccountingSystemKey.PURCHASE_RESALE_INVENTORY,
              status: 'ACTIVE',
            },
            select: { id: true },
          });
          accountId = key?.id ?? null;
        }
        if (accountId === null)
          throw businessConflict(
            'Configure la cuenta de existencias de la categoría o la clave PURCHASE_RESALE_INVENTORY para contabilizar ajustes',
            'INVENTORY_ACCOUNT_REQUIRED',
          );
        if (req.isIncrease) {
          const pool = await this.valuation.currentPool(tx, req.productId);
          let unit = req.declaredUnitCost;
          if (unit === null) {
            if (pool.quantity.lessThanOrEqualTo(0))
              throw businessConflict(
                'Indique el costo unitario: el producto no tiene existencias valorizadas de referencia',
                'ADJUSTMENT_COST_REQUIRED',
              );
            unit = pool.value.dividedBy(pool.quantity).toDecimalPlaces(6);
          }
          const total = round2(req.quantity.mul(unit));
          await this.valuation.recordIncrease(tx, {
            productId: req.productId,
            quantity: req.quantity,
            unitCost: unit,
            totalCost: total,
            source: 'ADJUSTMENT',
            inventoryMovementId: movement.id,
            adjustmentRequestId: req.id,
            actorUserId: actor.id,
          });
          valuedAmount = total;
          if (total.greaterThan(0))
            await this.accounting.postGeneric(tx, {
              sourceType: AccountingSourceType.INVENTORY_ADJUSTMENT,
              sourceId: req.id,
              description: `Ajuste de inventario ${req.number} (sobrante)`,
              actorUserId: actor.id,
              ipAddress: actor.ip,
              lines: [
                { accountId, debitAmount: total, creditAmount: ZERO },
                {
                  systemKey: AccountingSystemKey.INVENTORY_ADJUSTMENT_GAIN,
                  debitAmount: ZERO,
                  creditAmount: total,
                },
              ],
            });
        } else {
          const consumed = await this.valuation.consumeForAdjustment(tx, {
            productId: req.productId,
            quantity: req.quantity,
            inventoryMovementId: movement.id,
            adjustmentRequestId: req.id,
            actorUserId: actor.id,
          });
          valuedAmount = consumed?.totalCost ?? ZERO;
          if (valuedAmount.greaterThan(0))
            await this.accounting.postGeneric(tx, {
              sourceType: AccountingSourceType.INVENTORY_ADJUSTMENT,
              sourceId: req.id,
              description: `Ajuste de inventario ${req.number} (faltante)`,
              actorUserId: actor.id,
              ipAddress: actor.ip,
              lines: [
                {
                  systemKey: AccountingSystemKey.INVENTORY_ADJUSTMENT_LOSS,
                  debitAmount: valuedAmount,
                  creditAmount: ZERO,
                },
                { accountId, debitAmount: ZERO, creditAmount: valuedAmount },
              ],
            });
        }
      }
      await tx.inventoryAdjustmentRequest.update({
        where: { id },
        data: {
          status: 'APPROVED',
          resolvedByUserId: actor.id,
          resolvedAt: new Date(),
          inventoryMovementId: movement.id,
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'INVENTORY',
        action: AuditAction.INVENTORY_ADJUSTMENT_APPROVED,
        entityType: 'InventoryAdjustmentRequest',
        entityId: id,
        description: `Ajuste de inventario ${req.number} aprobado`,
        metadata: {
          documentId: id,
          number: req.number,
          productId: req.productId,
        },
        ipAddress: actor.ip,
        client: tx,
      });
      return {
        id,
        status: 'APPROVED',
        movementId: movement.id,
        valuedAmount: valuedAmount?.toFixed(2) ?? null,
        accounted: valuedAmount !== null && valuedAmount.greaterThan(0),
      };
    });
  }
}
