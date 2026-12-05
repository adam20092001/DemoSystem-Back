import { Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountingSourceType,
  AccountingSystemKey,
  ImportCostTreatment,
  ImportExpenseCategory,
  InventoryValuationMethod,
  Prisma,
  PurchaseReceiptStatus,
  RoleName,
} from '@prisma/client';
import { AccountingEngine } from '../accounting/accounting.engine';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../database/prisma.service';
import { computeCostAttributionSplit } from '../import-operations/import-receipt-cost-attribution';
import { resolveHistoricalInventoryAccountForProduct } from '../inventory-valuation/cogs-account-resolver';
import { splitByAvailability } from '../inventory-valuation/fifo';
import { InventoryValuationEngine } from '../inventory-valuation/inventory-valuation.engine';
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
import type { Actor } from './valuation-admin.service';

export interface CapitalizationRow {
  expenseId: string;
  allocationId: string;
  receiptLineId: string;
  productId: string | null;
  category: ImportExpenseCategory;
  treatment: ImportCostTreatment | null;
  attributable: string;
  alreadyCapitalized: string;
  delta: string;
  toInventory: string;
  toCostOfSales: string;
  toPeriodExpense: string;
  problems: string[];
}

interface Computed {
  row: CapitalizationRow;
  inventoryAccountId: string | null;
  ready: boolean;
}

/**
 * R7 (D, D-03): capitalización efectiva de los costos de importación. Reutiliza el reparto B2 y la
 * atribución por recepción B3 (función pura) y NO crea deuda: la obligación nace de la factura de
 * gastos (propósito IMPORT_COST, clave de cuenta puente). Idempotente por (asignación, línea de
 * recepción) acumulando solo el diferencial; la parte ya vendida se regulariza contra costo de
 * ventas; los gastos del periodo / impuestos recuperables no entran al inventario.
 */
@Injectable()
export class ImportCapitalizationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly accounting: AccountingEngine,
    private readonly valuation: InventoryValuationEngine,
    private readonly audit: AuditService,
  ) {}

  // -------------------------------------------------------------- políticas (D-03)
  async listPolicies(role: RoleName): Promise<Record<string, unknown>[]> {
    assertRole(
      role,
      R7_PURCHASING_READ,
      'consultar las políticas de importación',
    );
    const rows = await this.prisma.importExpenseCategoryPolicy.findMany();
    const byCat = new Map(rows.map((r) => [r.category, r.treatment]));
    return Object.values(ImportExpenseCategory).map((c) => ({
      category: c,
      treatment: byCat.get(c) ?? null,
    }));
  }

  async setPolicy(
    category: ImportExpenseCategory,
    treatment: ImportCostTreatment,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'definir políticas de capitalización',
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.importExpenseCategoryPolicy.upsert({
        where: { category },
        update: { treatment, updatedByUserId: actor.id },
        create: { category, treatment, updatedByUserId: actor.id },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'IMPORTS',
        action: AuditAction.IMPORT_POLICY_CHANGED,
        entityType: 'ImportExpenseCategoryPolicy',
        entityId: null,
        description: `Política de capitalización de ${category} definida`,
        metadata: { kind: category, status: treatment },
        ipAddress: actor.ip,
        client: tx,
      });
    });
    return { category, treatment };
  }

  // -------------------------------------------------------------- cálculo
  private async compute(
    tx: Prisma.TransactionClient,
    operationId: string,
  ): Promise<Computed[]> {
    const policies = new Map(
      (await tx.importExpenseCategoryPolicy.findMany()).map((p) => [
        p.category,
        p.treatment,
      ]),
    );
    const expenses = await tx.importExpense.findMany({
      where: { importOperationId: operationId, status: 'FINALIZED' },
      include: {
        purchaseInvoiceLine: {
          select: {
            purchaseInvoice: {
              select: {
                status: true,
                currencyCode: true,
                baseCurrencyCode: true,
                exchangeRate: true,
              },
            },
          },
        },
      },
    });
    if (expenses.length === 0) return [];
    const allocations = await tx.importExpenseAllocation.findMany({
      where: { batch: { importExpenseId: { in: expenses.map((e) => e.id) } } },
      include: {
        batch: { select: { importExpenseId: true } },
        importShipmentLine: { select: { id: true, plannedQuantity: true } },
      },
      orderBy: { id: 'asc' },
    });
    const lineIds = Array.from(
      new Set(allocations.map((a) => a.importShipmentLineId)),
    );
    const links = await tx.importReceiptLink.findMany({
      where: { importShipmentLineId: { in: lineIds }, status: 'ACTIVE' },
      include: {
        purchaseReceiptLine: {
          select: {
            id: true,
            quantity: true,
            purchaseReceipt: { select: { status: true } },
            purchaseInvoiceLine: { select: { productId: true } },
          },
        },
      },
    });
    const done = await tx.importCostCapitalizationLine.groupBy({
      by: ['allocationId', 'purchaseReceiptLineId'],
      where: { capitalization: { status: 'CONFIRMED' } },
      _sum: { attributableAmount: true },
    });
    const doneMap = new Map(
      done.map((d) => [
        `${d.allocationId}|${d.purchaseReceiptLineId}`,
        d._sum.attributableAmount ?? ZERO,
      ]),
    );
    const out: Computed[] = [];
    const expenseById = new Map(expenses.map((e) => [e.id, e]));
    for (const alloc of allocations) {
      const expense = expenseById.get(alloc.batch.importExpenseId);
      if (expense === undefined) continue;
      const globalProblems: string[] = [];
      const treatment = policies.get(expense.category) ?? null;
      if (treatment === null) globalProblems.push('IMPORT_COST_POLICY_MISSING');
      const inv = expense.purchaseInvoiceLine?.purchaseInvoice;
      let functional = alloc.amount;
      if (inv === undefined) {
        globalProblems.push('IMPORT_EXPENSE_WITHOUT_INVOICE');
      } else if (inv.status !== 'CONFIRMED') {
        globalProblems.push('IMPORT_EXPENSE_INVOICE_NOT_CONFIRMED');
      } else if (inv.currencyCode !== expense.currencyCode) {
        globalProblems.push('IMPORT_EXPENSE_CURRENCY_MISMATCH');
      } else if (inv.currencyCode !== inv.baseCurrencyCode) {
        functional = round2(alloc.amount.mul(inv.exchangeRate));
      }
      const myLinks = links.filter(
        (l) =>
          l.importShipmentLineId === alloc.importShipmentLineId &&
          l.purchaseReceiptLine.purchaseReceipt.status ===
            PurchaseReceiptStatus.ACTIVE,
      );
      const weights = new Map<string, Prisma.Decimal>();
      for (const l of myLinks)
        weights.set(
          l.purchaseReceiptLineId,
          (weights.get(l.purchaseReceiptLineId) ?? ZERO).plus(l.linkedQuantity),
        );
      const split = computeCostAttributionSplit(
        Array.from(weights.entries()).map(([key, weight]) => ({ key, weight })),
        alloc.importShipmentLine.plannedQuantity,
        functional,
      );
      for (const [receiptLineId, attributable] of split.perKey.entries()) {
        const rl = myLinks.find(
          (l) => l.purchaseReceiptLineId === receiptLineId,
        )!.purchaseReceiptLine;
        const already = doneMap.get(`${alloc.id}|${receiptLineId}`) ?? ZERO;
        const delta = attributable.minus(already);
        const problems = [...globalProblems];
        if (delta.isNegative()) problems.push('NEGATIVE_DELTA_REVERSE_FIRST');
        const row: CapitalizationRow = {
          expenseId: expense.id,
          allocationId: alloc.id,
          receiptLineId,
          productId: rl.purchaseInvoiceLine.productId,
          category: expense.category,
          treatment,
          attributable: attributable.toFixed(2),
          alreadyCapitalized: already.toFixed(2),
          delta: delta.toFixed(2),
          toInventory: '0.00',
          toCostOfSales: '0.00',
          toPeriodExpense: '0.00',
          problems,
        };
        let inventoryAccountId: string | null = null;
        if (problems.length === 0 && delta.greaterThan(0)) {
          if (treatment === ImportCostTreatment.CAPITALIZABLE) {
            const r = await this.splitInventory(
              tx,
              rl.purchaseInvoiceLine.productId,
              receiptLineId,
              rl.quantity,
              delta,
            );
            if ('problem' in r) problems.push(r.problem);
            else {
              row.toInventory = r.toInventory.toFixed(2);
              row.toCostOfSales = r.toCostOfSales.toFixed(2);
              inventoryAccountId = r.accountId;
            }
          } else {
            row.toPeriodExpense = delta.toFixed(2);
          }
        }
        out.push({
          row,
          inventoryAccountId,
          ready: problems.length === 0 && delta.greaterThan(0),
        });
      }
    }
    return out;
  }

  private async splitInventory(
    tx: Prisma.TransactionClient,
    productId: string | null,
    receiptLineId: string,
    receivedQuantity: Prisma.Decimal,
    delta: Prisma.Decimal,
  ): Promise<
    | {
        toInventory: Prisma.Decimal;
        toCostOfSales: Prisma.Decimal;
        accountId: string;
      }
    | { problem: string }
  > {
    if (productId === null) return { problem: 'RECEIPT_LINE_WITHOUT_PRODUCT' };
    const product = await tx.product.findUniqueOrThrow({
      where: { id: productId },
      select: {
        valuationMethod: true,
        category: { select: { inventoryAccountId: true } },
      },
    });
    if (product.valuationMethod === null)
      return { problem: 'PRODUCT_NOT_VALUED' };
    const original = await tx.inventoryValuation.findFirst({
      where: {
        purchaseReceiptLineId: receiptLineId,
        eventType: 'ORIGINAL',
        reversedByValuation: null,
      },
      select: { id: true },
    });
    if (original === null) return { problem: 'RECEIPT_NOT_VALUED' };
    let available: Prisma.Decimal;
    if (product.valuationMethod === InventoryValuationMethod.FIFO) {
      const layer = await tx.inventoryCostLayer.findFirst({
        where: { purchaseReceiptLineId: receiptLineId },
      });
      if (layer === null) return { problem: 'FIFO_LAYER_MISSING' };
      available = layer.remainingQuantity;
    } else {
      const pool = await this.valuation.currentPool(tx, productId);
      available = pool.quantity;
    }
    const accountId =
      product.category.inventoryAccountId ??
      (await resolveHistoricalInventoryAccountForProduct(tx, productId))
        ?.accountId ??
      null;
    if (accountId === null) return { problem: 'INVENTORY_ACCOUNT_UNRESOLVED' };
    const s = splitByAvailability(delta, receivedQuantity, available);
    return { ...s, accountId };
  }

  async preview(
    operationId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(
      role,
      R7_PURCHASING_READ,
      'consultar la capitalización de importaciones',
    );
    const op = await this.prisma.importOperation.findUnique({
      where: { id: operationId },
      select: { id: true, reference: true, status: true },
    });
    if (op === null)
      throw new NotFoundException('Operación de importación no encontrada');
    const rows = await this.prisma.$transaction((tx) =>
      this.compute(tx, operationId),
    );
    const sum = (f: (r: CapitalizationRow) => string): string =>
      rows
        .filter((r) => r.ready)
        .reduce((s, r) => s.plus(f(r.row)), ZERO)
        .toFixed(2);
    return {
      operation: op,
      rows: rows.map((r) => ({ ...r.row, ready: r.ready })),
      totals: {
        toInventory: sum((r) => r.toInventory),
        toCostOfSales: sum((r) => r.toCostOfSales),
        toPeriodExpense: sum((r) => r.toPeriodExpense),
      },
      readyCount: rows.filter((r) => r.ready).length,
      blockedCount: rows.filter((r) => r.row.problems.length > 0).length,
    };
  }

  // -------------------------------------------------------------- ejecución
  async capitalize(
    operationId: string,
    input: { accountingDate?: string; idempotencyKey?: string },
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_PURCHASING_WRITE,
      'capitalizar costos de importación',
    );
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${'r7cap:' + operationId}))`,
      );
      if (input.idempotencyKey !== undefined) {
        const prior = await tx.importCostCapitalization.findFirst({
          where: {
            importOperationId: operationId,
            idempotencyKey: input.idempotencyKey,
          },
        });
        if (prior !== null)
          return {
            id: prior.id,
            number: prior.number,
            replay: true,
            skipped: [],
          };
      }
      const computed = await this.compute(tx, operationId);
      const ready = computed.filter((c) => c.ready);
      if (ready.length === 0)
        throw businessConflict(
          'No hay costos por capitalizar o todos tienen condiciones pendientes (política, factura, valorización)',
          'IMPORT_NOTHING_TO_CAPITALIZE',
        );
      // Productos en orden ascendente (orden global de bloqueos).
      const productIds = Array.from(
        new Set(
          ready
            .map((r) => r.row.productId)
            .filter((p): p is string => p !== null),
        ),
      ).sort();
      for (const pid of productIds)
        await tx.$queryRaw(
          Prisma.sql`SELECT id FROM products WHERE id = ${pid}::uuid FOR UPDATE`,
        );
      // Recalcular ya bajo bloqueo de productos (disponibilidad vigente).
      const locked = (await this.compute(tx, operationId)).filter(
        (c) => c.ready,
      );
      const number = await nextDocumentNumber(
        tx,
        'IMPORT_CAPITALIZATION',
        'CIM',
      );
      const accountingDate = input.accountingDate ?? todayLima();
      const totals = { inv: ZERO, cogs: ZERO, period: ZERO, tax: ZERO };
      const byAccount = new Map<string, Prisma.Decimal>();
      const header = await tx.importCostCapitalization.create({
        data: {
          number,
          importOperationId: operationId,
          accountingDate: new Date(`${accountingDate}T00:00:00.000Z`),
          capitalizedTotal: ZERO,
          regularizedTotal: ZERO,
          periodExpenseTotal: ZERO,
          idempotencyKey: input.idempotencyKey ?? null,
          createdByUserId: actor.id,
        },
        select: { id: true },
      });
      for (const c of locked) {
        const r = c.row;
        const toInv = dec(r.toInventory);
        const toCogs = dec(r.toCostOfSales);
        const toPeriod = dec(r.toPeriodExpense);
        const line = await tx.importCostCapitalizationLine.create({
          data: {
            capitalizationId: header.id,
            allocationId: r.allocationId,
            purchaseReceiptLineId: r.receiptLineId,
            treatment: r.treatment as ImportCostTreatment,
            attributableAmount: dec(r.delta),
            toInventory: toInv,
            toCostOfSales: toCogs,
            toPeriodExpense: toPeriod,
          },
          select: { id: true },
        });
        if (toInv.greaterThan(0) && r.productId !== null) {
          await tx.inventoryCostAdjustment.create({
            data: {
              productId: r.productId,
              importCostCapitalizationLineId: line.id,
              amount: toInv,
            },
          });
          const layer = await tx.inventoryCostLayer.findFirst({
            where: { purchaseReceiptLineId: r.receiptLineId },
          });
          if (layer !== null)
            await tx.inventoryCostLayer.update({
              where: { id: layer.id },
              data: {
                remainingValue: { increment: toInv },
                originalValue: { increment: toInv },
              },
            });
          const acc = c.inventoryAccountId as string;
          byAccount.set(acc, (byAccount.get(acc) ?? ZERO).plus(toInv));
        }
        totals.inv = totals.inv.plus(toInv);
        totals.cogs = totals.cogs.plus(toCogs);
        if (r.treatment === ImportCostTreatment.RECOVERABLE_TAX)
          totals.tax = totals.tax.plus(toPeriod);
        else totals.period = totals.period.plus(toPeriod);
      }
      const total = totals.inv
        .plus(totals.cogs)
        .plus(totals.period)
        .plus(totals.tax);
      const lines: Parameters<AccountingEngine['postGeneric']>[1]['lines'] = [];
      for (const [accountId, amount] of byAccount.entries())
        lines.push({ accountId, debitAmount: amount, creditAmount: ZERO });
      if (totals.cogs.greaterThan(0))
        lines.push({
          systemKey: AccountingSystemKey.COST_OF_GOODS_SOLD,
          debitAmount: totals.cogs,
          creditAmount: ZERO,
        });
      if (totals.period.greaterThan(0))
        lines.push({
          systemKey: AccountingSystemKey.IMPORT_PERIOD_EXPENSE,
          debitAmount: totals.period,
          creditAmount: ZERO,
        });
      if (totals.tax.greaterThan(0))
        lines.push({
          systemKey: AccountingSystemKey.VAT_RECEIVABLE,
          debitAmount: totals.tax,
          creditAmount: ZERO,
        });
      lines.push({
        systemKey: AccountingSystemKey.PURCHASE_IMPORT_COST_CLEARING,
        debitAmount: ZERO,
        creditAmount: total,
      });
      await this.accounting.postGeneric(tx, {
        sourceType: AccountingSourceType.IMPORT_CAPITALIZATION,
        sourceId: header.id,
        description: `Capitalización de costos de importación ${number}`,
        accountingDateOnly: accountingDate,
        actorUserId: actor.id,
        ipAddress: actor.ip,
        lines,
      });
      await tx.importCostCapitalization.update({
        where: { id: header.id },
        data: {
          capitalizedTotal: totals.inv,
          regularizedTotal: totals.cogs,
          periodExpenseTotal: totals.period.plus(totals.tax),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'IMPORTS',
        action: AuditAction.IMPORT_COST_CAPITALIZED,
        entityType: 'ImportCostCapitalization',
        entityId: header.id,
        description: `Costos de importación capitalizados ${number}`,
        metadata: { documentId: header.id, number, count: locked.length },
        ipAddress: actor.ip,
        client: tx,
      });
      const skipped = computed
        .filter((c) => !c.ready && c.row.problems.length > 0)
        .map((c) => c.row);
      return {
        id: header.id,
        number,
        replay: false,
        totals: {
          toInventory: totals.inv.toFixed(2),
          toCostOfSales: totals.cogs.toFixed(2),
          toPeriodExpense: totals.period.plus(totals.tax).toFixed(2),
        },
        skipped,
      };
    });
  }

  async reverse(
    capitalizationId: string,
    reason: string,
    actor: Actor,
  ): Promise<Record<string, unknown>> {
    assertRole(
      actor.role,
      R7_ACCOUNTING_WRITE,
      'revertir capitalizaciones de importación',
    );
    if (reason.trim().length < 10)
      throw businessConflict(
        'Indique el motivo (mínimo 10 caracteres)',
        'REVERSAL_REASON_REQUIRED',
      );
    return this.prisma.$transaction(async (tx) => {
      const head = await tx.importCostCapitalization.findUnique({
        where: { id: capitalizationId },
        include: { lines: { include: { costAdjustment: true } } },
      });
      if (head === null)
        throw new NotFoundException('Capitalización no encontrada');
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${'r7cap:' + head.importOperationId}))`,
      );
      const fresh = await tx.importCostCapitalization.findUniqueOrThrow({
        where: { id: capitalizationId },
        select: { status: true },
      });
      if (fresh.status !== 'CONFIRMED')
        throw businessConflict(
          'La capitalización ya fue revertida',
          'CAPITALIZATION_ALREADY_REVERSED',
        );
      const productIds = Array.from(
        new Set(
          head.lines
            .map((l) => l.costAdjustment?.productId)
            .filter((p): p is string => !!p),
        ),
      ).sort();
      for (const pid of productIds)
        await tx.$queryRaw(
          Prisma.sql`SELECT id FROM products WHERE id = ${pid}::uuid FOR UPDATE`,
        );
      for (const l of head.lines) {
        if (l.costAdjustment === null) continue;
        const layer = await tx.inventoryCostLayer.findFirst({
          where: { purchaseReceiptLineId: l.purchaseReceiptLineId },
        });
        if (layer !== null) {
          if (layer.remainingValue.lessThan(l.toInventory))
            throw businessConflict(
              'No se puede revertir: parte del costo capitalizado ya fue consumida por ventas posteriores',
              'CAPITALIZATION_CONSUMED',
            );
          await tx.inventoryCostLayer.update({
            where: { id: layer.id },
            data: {
              remainingValue: { decrement: l.toInventory },
              originalValue: { decrement: l.toInventory },
            },
          });
        }
        await tx.inventoryCostAdjustment.create({
          data: {
            productId: l.costAdjustment.productId,
            amount: l.toInventory.neg(),
          },
        });
      }
      await this.accounting.reverseOriginalForSource(tx, {
        sourceType: AccountingSourceType.IMPORT_CAPITALIZATION,
        sourceId: capitalizationId,
        sourceNumber: head.number,
        postedAt: new Date(),
        actorUserId: actor.id,
        ipAddress: actor.ip,
      });
      await tx.importCostCapitalization.update({
        where: { id: capitalizationId },
        data: {
          status: 'CANCELLED',
          reversedAt: new Date(),
          reversalReason: reason.trim().slice(0, 200),
        },
      });
      await this.audit.record({
        userId: actor.id,
        module: 'IMPORTS',
        action: AuditAction.IMPORT_COST_CAPITALIZATION_REVERSED,
        entityType: 'ImportCostCapitalization',
        entityId: capitalizationId,
        description: `Capitalización ${head.number} revertida`,
        metadata: { documentId: capitalizationId, number: head.number, reason },
        ipAddress: actor.ip,
        client: tx,
      });
      return { id: capitalizationId, status: 'CANCELLED' };
    });
  }

  async list(
    operationId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>[]> {
    assertRole(role, R7_PURCHASING_READ, 'consultar capitalizaciones');
    const rows = await this.prisma.importCostCapitalization.findMany({
      where: { importOperationId: operationId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      status: r.status,
      accountingDate: r.accountingDate.toISOString().slice(0, 10),
      capitalizedTotal: r.capitalizedTotal.toFixed(2),
      regularizedTotal: r.regularizedTotal.toFixed(2),
      periodExpenseTotal: r.periodExpenseTotal.toFixed(2),
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /** Resumen de costo y trazabilidad por línea de recepción de una importación. */
  async costSummary(
    operationId: string,
    role: RoleName,
  ): Promise<Record<string, unknown>> {
    assertRole(role, R7_PURCHASING_READ, 'consultar el costo de importación');
    const op = await this.prisma.importOperation.findUnique({
      where: { id: operationId },
      select: { id: true, reference: true, status: true },
    });
    if (op === null)
      throw new NotFoundException('Operación de importación no encontrada');
    const preview = await this.prisma.$transaction((tx) =>
      this.compute(tx, operationId),
    );
    const links = await this.prisma.importReceiptLink.findMany({
      where: {
        status: 'ACTIVE',
        importShipmentLine: {
          importShipment: { importOperationId: operationId },
        },
      },
      include: {
        purchaseReceiptLine: {
          include: {
            purchaseReceipt: {
              select: { id: true, status: true, reclassificationEntryId: true },
            },
            purchaseInvoiceLine: {
              select: {
                productId: true,
                descriptionSnapshot: true,
                purchaseInvoiceId: true,
              },
            },
          },
        },
      },
    });
    const receiptLineIds = Array.from(
      new Set(links.map((l) => l.purchaseReceiptLineId)),
    );
    const valuations = await this.prisma.inventoryValuation.findMany({
      where: {
        purchaseReceiptLineId: { in: receiptLineIds },
        eventType: 'ORIGINAL',
      },
      select: {
        id: true,
        purchaseReceiptLineId: true,
        totalCost: true,
        quantity: true,
      },
    });
    const caps = await this.prisma.importCostCapitalizationLine.findMany({
      where: {
        purchaseReceiptLineId: { in: receiptLineIds },
        capitalization: { status: 'CONFIRMED' },
      },
      select: {
        purchaseReceiptLineId: true,
        toInventory: true,
        toCostOfSales: true,
        toPeriodExpense: true,
        capitalizationId: true,
      },
    });
    const lines = receiptLineIds.map((rid) => {
      const link = links.find((l) => l.purchaseReceiptLineId === rid)!;
      const val = valuations.find((v) => v.purchaseReceiptLineId === rid);
      const mine = caps.filter((c) => c.purchaseReceiptLineId === rid);
      const inv = mine.reduce((s, c) => s.plus(c.toInventory), ZERO);
      const cogs = mine.reduce((s, c) => s.plus(c.toCostOfSales), ZERO);
      const per = mine.reduce((s, c) => s.plus(c.toPeriodExpense), ZERO);
      const merch = val?.totalCost ?? ZERO;
      const qty = link.purchaseReceiptLine.quantity;
      const pending = preview
        .filter(
          (p) => p.row.receiptLineId === rid && p.row.problems.length === 0,
        )
        .reduce((s, p) => s.plus(p.row.delta), ZERO);
      return {
        receiptLineId: rid,
        receiptId: link.purchaseReceiptLine.purchaseReceipt.id,
        invoiceId:
          link.purchaseReceiptLine.purchaseInvoiceLine.purchaseInvoiceId,
        productId: link.purchaseReceiptLine.purchaseInvoiceLine.productId,
        description:
          link.purchaseReceiptLine.purchaseInvoiceLine.descriptionSnapshot,
        receivedQuantity: qty.toFixed(3),
        valuationId: val?.id ?? null,
        merchandiseCost: merch.toFixed(2),
        capitalizedToInventory: inv.toFixed(2),
        regularizedToCostOfSales: cogs.toFixed(2),
        periodExpense: per.toFixed(2),
        pendingToCapitalize: pending.toFixed(2),
        finalUnitCost: qty.greaterThan(0)
          ? merch.plus(inv).dividedBy(qty).toDecimalPlaces(6).toFixed(6)
          : '0.000000',
        capitalizationIds: Array.from(
          new Set(mine.map((c) => c.capitalizationId)),
        ),
      };
    });
    return { operation: op, lines };
  }
}
