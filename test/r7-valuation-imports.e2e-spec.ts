/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unnecessary-type-assertion, @typescript-eslint/no-explicit-any */
import { AccountingSystemKey, AccountType, Prisma } from '@prisma/client';
import request from 'supertest';
import { defaultSectionForType } from './helpers/accounting-history';
import { createR5Context, IdBody, R5Context } from './helpers/r5-fixtures';

interface Json {
  [key: string]: any;
}

/**
 * R7 — valorización (FIFO, ajustes con aprobación, saldos iniciales) y capitalización de costos de
 * importación. HTTP real y PostgreSQL real (base descartable).
 */
describe('R7 — valorización y capitalización de importaciones (e2e)', () => {
  let ctx: R5Context;
  let keyCounter = 0;
  const nextKey = (): string => `r7-${Date.now()}-${(keyCounter += 1)}`;
  let defaultLocationId: string;

  const admin = (
    method: 'get' | 'post' | 'patch' | 'put',
    path: string,
    body?: Json,
  ) => {
    const req = request(ctx.app.getHttpServer())
      [method](`/api/v1${path}`)
      .set('Cookie', ctx.adminCookie);
    return body === undefined ? req : req.send(body);
  };
  const as = (
    cookie: string,
    method: 'get' | 'post' | 'put',
    path: string,
    body?: Json,
  ) => {
    const req = request(ctx.app.getHttpServer())
      [method](`/api/v1${path}`)
      .set('Cookie', cookie);
    return body === undefined ? req : req.send(body);
  };

  async function mapNewAccount(
    key: AccountingSystemKey,
    type: AccountType,
  ): Promise<void> {
    const code = `R5R7V${key.slice(0, 6)}${Date.now() % 1000000}`.slice(0, 20);
    const res = await admin('post', '/chart-of-accounts', {
      statementSection: defaultSectionForType(String(type)),
      code,
      name: `Cuenta e2e R7 ${key}`,
      type,
      isPostable: true,
    });
    expect(res.status).toBe(201);
    const map = await admin('patch', `/chart-of-accounts/system-keys/${key}`, {
      reason: 'Fixture e2e R7',
      accountId: (res.body as IdBody).id,
    });
    expect(map.status).toBe(200);
  }

  async function entriesFor(
    sourceType: string,
    sourceId: string,
  ): Promise<Json[]> {
    const rows = await ctx.prisma.accountingEntry.findMany({
      where: { sourceType: sourceType as 'IMPORT_CAPITALIZATION', sourceId },
      include: { lines: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows as unknown as Json[];
  }

  beforeAll(async () => {
    ctx = await createR5Context('r7v');
    await ctx.prisma.importExpenseCategoryPolicy.deleteMany();
    await mapNewAccount(
      AccountingSystemKey.PURCHASE_IMPORT_COST_CLEARING,
      AccountType.ASSET,
    );
    await mapNewAccount(
      AccountingSystemKey.IMPORT_PERIOD_EXPENSE,
      AccountType.EXPENSE,
    );
    await mapNewAccount(
      AccountingSystemKey.COST_OF_GOODS_SOLD,
      AccountType.COST,
    );
    await mapNewAccount(
      AccountingSystemKey.INVENTORY_ADJUSTMENT_LOSS,
      AccountType.EXPENSE,
    );
    await mapNewAccount(
      AccountingSystemKey.INVENTORY_ADJUSTMENT_GAIN,
      AccountType.REVENUE,
    );
    const loc = await ctx.prisma.warehouseLocation.findFirstOrThrow({
      where: { code: 'DEFAULT', warehouse: { code: 'MAIN' } },
    });
    defaultLocationId = loc.id;
  }, 240000);

  afterAll(async () => {
    // Residuo R7 de los productos de esta suite (antes de que dispose() retire los productos).
    const products = await ctx.prisma.product.findMany({
      where: { sku: { startsWith: 'R5r7v' } },
      select: { id: true },
    });
    const ids = products.map((p) => p.id);
    await ctx.prisma.inventoryCostLayerConsumption.deleteMany({
      where: {
        OR: [
          { layer: { productId: { in: ids } } },
          { inventoryValuation: { productId: { in: ids } } },
        ],
      },
    });
    await ctx.prisma.inventoryCostAdjustment.deleteMany({
      where: { productId: { in: ids } },
    });
    await ctx.prisma.inventoryCostLayer.deleteMany({
      where: { productId: { in: ids } },
    });
    await ctx.prisma.inventoryValuation.deleteMany({
      where: {
        productId: { in: ids },
        sourceType: { in: ['ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'OPENING'] },
      },
    });
    await ctx.prisma.inventoryAdjustmentRequest.deleteMany({
      where: { productId: { in: ids } },
    });
    await ctx.prisma.inventoryValuationMethodChange.deleteMany({
      where: { productId: { in: ids } },
    });
    await ctx.prisma.importExpenseCategoryPolicy.deleteMany();
    await ctx.dispose();
  });

  async function receiveGoods(
    productId: string,
    quantity: string,
  ): Promise<{
    invoice: Json;
    receiptLineId: string;
    opId: string;
    shipmentLineId: string;
  }> {
    const supplierId = await ctx.newSupplier();
    let invoice = await ctx.createInvoice(
      supplierId,
      {},
      { productId, quantity },
    );
    const lineId = invoice.lines[0].id;
    invoice = await ctx.confirm(invoice.id);
    const op = await ctx.newOperation(invoice.id);
    const shipment = await ctx.createShipment(op.id, [
      { invoiceLineId: lineId, quantity },
    ]);
    await ctx.arriveShipment(shipment.id);
    const res = await as(
      ctx.purchasingCookie,
      'post',
      `/import-operations/${op.id}/shipments/${shipment.id}/receive`,
      { lines: [{ importShipmentLineId: shipment.lines[0].id, quantity }] },
    ).set('Idempotency-Key', nextKey());
    expect(res.status).toBe(201);
    const receiptLine = await ctx.prisma.purchaseReceiptLine.findFirstOrThrow({
      where: { purchaseInvoiceLineId: lineId },
    });
    return {
      invoice,
      receiptLineId: receiptLine.id,
      opId: op.id,
      shipmentLineId: shipment.lines[0].id,
    };
  }

  async function freightExpense(
    opId: string,
    shipmentLineId: string,
    amount: string,
  ): Promise<string> {
    const supplierId = await ctx.newSupplier();
    let inv = await ctx.createInvoice(
      supplierId,
      {},
      {
        productId: undefined,
        acquisitionKind: 'SERVICE',
        purchasePurpose: 'IMPORT_COST',
        description: 'Flete internacional',
        quantity: '1.000',
        unitCost: amount,
      },
    );
    const lineId = inv.lines[0].id;
    inv = await ctx.confirm(inv.id);
    const exp = await ctx.asP('post', `/import-operations/${opId}/expenses`, {
      category: 'FREIGHT',
      expenseDate: new Date().toISOString().slice(0, 10),
      currencyCode: 'PEN',
      amount,
      purchaseInvoiceLineId: lineId,
    });
    expect(exp.status).toBe(201);
    const expenseId = (exp.body as IdBody).id;
    expect(
      (await ctx.asP('post', `/import-expenses/${expenseId}/finalize`, {}))
        .status,
    ).toBe(200);
    const alloc = await ctx.asP(
      'post',
      `/import-expenses/${expenseId}/allocate`,
      {
        method: 'QUANTITY',
        amountToAllocate: amount,
        shipmentLineIds: [shipmentLineId],
      },
    );
    expect(alloc.status).toBe(201);
    return expenseId;
  }

  it('FIFO: consume capas en orden, ajusta con aprobación del contador y asienta', async () => {
    const productId = await ctx.newProduct(false);
    expect(
      (
        await admin('patch', `/valuation-admin/products/${productId}/method`, {
          method: 'FIFO',
        })
      ).status,
    ).toBe(200);
    const { receiptLineId } = await receiveGoods(productId, '10.000');
    const layer = await ctx.prisma.inventoryCostLayer.findFirstOrThrow({
      where: { purchaseReceiptLineId: receiptLineId },
    });
    expect(layer.remainingQuantity.toFixed(3)).toBe('10.000');
    expect(layer.remainingValue.toFixed(2)).toBe('1000.00');

    // Almacén solicita (WAREHOUSE) y el contador aprueba.
    const reqRes = await as(
      ctx.warehouseCookie,
      'post',
      '/valuation-admin/adjustments',
      {
        productId,
        locationId: defaultLocationId,
        isIncrease: false,
        quantity: '4.000',
        reason: 'Merma verificada en conteo físico',
      },
    );
    expect(reqRes.status).toBe(201);
    const adjId = (reqRes.body as IdBody).id;
    // WAREHOUSE no aprueba.
    expect(
      (
        await as(
          ctx.warehouseCookie,
          'post',
          `/valuation-admin/adjustments/${adjId}/approve`,
          {},
        )
      ).status,
    ).toBe(403);
    const approve = await as(
      ctx.accountantCookie,
      'post',
      `/valuation-admin/adjustments/${adjId}/approve`,
      {},
    );
    expect(approve.status).toBe(201);
    expect((approve.body as Json).valuedAmount).toBe('400.00');
    const after = await ctx.prisma.inventoryCostLayer.findUniqueOrThrow({
      where: { id: layer.id },
    });
    expect(after.remainingQuantity.toFixed(3)).toBe('6.000');
    expect(after.remainingValue.toFixed(2)).toBe('600.00');
    const entries = await entriesFor('INVENTORY_ADJUSTMENT', adjId);
    expect(entries).toHaveLength(1);
    const debit = entries[0].lines.reduce(
      (s: Prisma.Decimal, l: Json) => s.plus(l.debitAmount),
      new Prisma.Decimal(0),
    );
    const credit = entries[0].lines.reduce(
      (s: Prisma.Decimal, l: Json) => s.plus(l.creditAmount),
      new Prisma.Decimal(0),
    );
    expect(debit.toFixed(2)).toBe('400.00');
    expect(credit.toFixed(2)).toBe('400.00');
    // Una solicitud ya resuelta no se aprueba dos veces.
    expect(
      (await admin('post', `/valuation-admin/adjustments/${adjId}/approve`, {}))
        .status,
    ).toBe(409);
  }, 120000);

  it('el cambio de método con historial exige motivo y conciliación; sin historial es libre', async () => {
    const fresh = await ctx.newProduct(false);
    expect(
      (
        await admin('patch', `/valuation-admin/products/${fresh}/method`, {
          method: 'MOVING_WEIGHTED_AVERAGE',
        })
      ).status,
    ).toBe(200);
    const productId = await ctx.newProduct(true);
    await receiveGoods(productId, '5.000');
    const noReason = await admin(
      'patch',
      `/valuation-admin/products/${productId}/method`,
      { method: 'FIFO' },
    );
    expect(noReason.status).toBe(409);
    expect((noReason.body as Json).code).toBe(
      'VALUATION_CHANGE_REASON_REQUIRED',
    );
    expect(
      (
        await admin('patch', `/valuation-admin/products/${productId}/method`, {
          method: null,
          reason: 'Intento de quitar el método',
        })
      ).status,
    ).toBe(409);
    const cut = await admin(
      'patch',
      `/valuation-admin/products/${productId}/method`,
      { method: 'FIFO', reason: 'Cambio a PEPS autorizado por el contador' },
    );
    expect(cut.status).toBe(200);
    const layers = await ctx.prisma.inventoryCostLayer.findMany({
      where: { productId, remainingQuantity: { gt: 0 } },
    });
    expect(layers).toHaveLength(1);
    expect(layers[0].remainingValue.toFixed(2)).toBe('500.00');
    expect(
      await ctx.prisma.inventoryValuationMethodChange.count({
        where: { productId },
      }),
    ).toBe(1);
  }, 120000);

  it('capitaliza el flete: política obligatoria, idempotencia, regularización de lo ya consumido y reversión', async () => {
    const productId = await ctx.newProduct(true);
    const { opId, shipmentLineId, receiptLineId } = await receiveGoods(
      productId,
      '10.000',
    );
    const expenseId = await freightExpense(opId, shipmentLineId, '200.00');
    expect(expenseId).toBeTruthy();

    // Sin política: bloqueado.
    const pre = await as(
      ctx.purchasingCookie,
      'get',
      `/import-capitalization/operations/${opId}/preview`,
    );
    expect(pre.status).toBe(200);
    expect((pre.body as Json).rows[0].problems).toContain(
      'IMPORT_COST_POLICY_MISSING',
    );
    expect(
      (
        await as(
          ctx.purchasingCookie,
          'post',
          `/import-capitalization/operations/${opId}/capitalize`,
          {},
        )
      ).status,
    ).toBe(409);

    // PURCHASING no define políticas; el contador sí.
    expect(
      (
        await as(
          ctx.purchasingCookie,
          'put',
          '/import-capitalization/policies/FREIGHT',
          { treatment: 'CAPITALIZABLE' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await as(
          ctx.accountantCookie,
          'put',
          '/import-capitalization/policies/FREIGHT',
          { treatment: 'CAPITALIZABLE' },
        )
      ).status,
    ).toBe(200);

    const pre2 = await as(
      ctx.purchasingCookie,
      'get',
      `/import-capitalization/operations/${opId}/preview`,
    );
    expect((pre2.body as Json).totals.toInventory).toBe('200.00');

    const poolBefore = await ctx.prisma.inventoryValuation.aggregate({
      where: { productId },
      _sum: { totalCost: true },
    });
    const key = nextKey();
    const first = await as(
      ctx.purchasingCookie,
      'post',
      `/import-capitalization/operations/${opId}/capitalize`,
      {},
    ).set('Idempotency-Key', key);
    expect(first.status).toBe(201);
    const capId = (first.body as Json).id as string;
    const replay = await as(
      ctx.purchasingCookie,
      'post',
      `/import-capitalization/operations/${opId}/capitalize`,
      {},
    ).set('Idempotency-Key', key);
    expect((replay.body as Json).replay).toBe(true);
    // Sin clave y sin diferencial pendiente: nada que capitalizar.
    expect(
      (
        await as(
          ctx.purchasingCookie,
          'post',
          `/import-capitalization/operations/${opId}/capitalize`,
          {},
        )
      ).status,
    ).toBe(409);

    const adj = await ctx.prisma.inventoryCostAdjustment.aggregate({
      where: { productId },
      _sum: { amount: true },
    });
    expect(adj._sum.amount?.toFixed(2)).toBe('200.00');
    expect(poolBefore._sum.totalCost?.toFixed(2)).toBe('1000.00');
    const entries = await entriesFor('IMPORT_CAPITALIZATION', capId);
    expect(entries).toHaveLength(1);
    expect(entries[0].lines).toHaveLength(2);

    const summary = await as(
      ctx.purchasingCookie,
      'get',
      `/import-capitalization/operations/${opId}/cost-summary`,
    );
    const line = (summary.body as Json).lines.find(
      (l: Json) => l.receiptLineId === receiptLineId,
    );
    expect(line.capitalizedToInventory).toBe('200.00');
    expect(line.finalUnitCost).toBe('120.000000');

    // Consumo posterior (ajuste negativo de 4 u.) y gasto adicional: la parte ya consumida va a costo de ventas.
    const r = await as(
      ctx.warehouseCookie,
      'post',
      '/valuation-admin/adjustments',
      {
        productId,
        locationId: defaultLocationId,
        isIncrease: false,
        quantity: '4.000',
        reason: 'Salida por consumo para prueba de regularización',
      },
    );
    const ap = await as(
      ctx.accountantCookie,
      'post',
      `/valuation-admin/adjustments/${(r.body as IdBody).id}/approve`,
      {},
    );
    expect(ap.status).toBe(201);
    await freightExpense(opId, shipmentLineId, '100.00');
    const pre3 = await as(
      ctx.purchasingCookie,
      'get',
      `/import-capitalization/operations/${opId}/preview`,
    );
    const t3 = (pre3.body as Json).totals;
    expect(t3.toInventory).toBe('60.00');
    expect(t3.toCostOfSales).toBe('40.00');
    const second = await as(
      ctx.purchasingCookie,
      'post',
      `/import-capitalization/operations/${opId}/capitalize`,
      {},
    );
    expect(second.status).toBe(201);
    const cap2 = (second.body as Json).id as string;
    const e2 = await entriesFor('IMPORT_CAPITALIZATION', cap2);
    expect(e2[0].lines).toHaveLength(3);

    // Reversión de la primera: el contador; el asiento de reversión existe y el ajuste queda compensado.
    const rev = await admin('post', `/import-capitalization/${capId}/reverse`, {
      reason: 'Corrección de prueba e2e',
    });
    expect(rev.status).toBe(201);
    const e1 = await entriesFor('IMPORT_CAPITALIZATION', capId);
    expect(e1).toHaveLength(2);
    const adj2 = await ctx.prisma.inventoryCostAdjustment.aggregate({
      where: { productId },
      _sum: { amount: true },
    });
    expect(adj2._sum.amount?.toFixed(2)).toBe('60.00');
    expect(
      (
        await admin('post', `/import-capitalization/${capId}/reverse`, {
          reason: 'Doble reversión de prueba',
        })
      ).status,
    ).toBe(409);
  }, 240000);
});
