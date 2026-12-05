/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */
import {
  AccountType,
  AccountingSystemKey,
  CustomerStage,
  CustomerStatus,
  CustomerType,
  DocumentType,
} from '@prisma/client';
import { Workbook } from 'exceljs';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { defaultSectionForType } from './helpers/accounting-history';
import { createR5Context, IdBody, R5Context } from './helpers/r5-fixtures';
import { setProductStock } from './helpers/stock-fixtures';

interface Json {
  [key: string]: any;
}

/**
 * R7 (cierre) — devoluciones comerciales valorizadas (promedio y FIFO), devoluciones físicas a proveedores,
 * carga masiva de saldos iniciales y capitalización posterior a recepciones parciales.
 */
describe('R7 cierre — devoluciones, carga masiva y capitalización parcial (e2e)', () => {
  let ctx: R5Context;
  const customers: string[] = [];
  const sales: string[] = [];
  let nextKeyN = 0;
  const key = (): string => `r7c-${Date.now()}-${(nextKeyN += 1)}`;

  const call = (
    cookie: string,
    method: 'get' | 'post' | 'put' | 'patch',
    path: string,
    body?: Json,
  ) => {
    const req = request(ctx.app.getHttpServer())
      [method](`/api/v1${path}`)
      .set('Cookie', cookie);
    return body === undefined ? req : req.send(body);
  };
  const admin = (m: 'get' | 'post' | 'put' | 'patch', p: string, b?: Json) =>
    call(ctx.adminCookie, m, p, b);

  async function mapKey(
    k: AccountingSystemKey,
    type: AccountType,
  ): Promise<void> {
    const code = `R5R7R${k.slice(0, 5)}${Date.now() % 100000000}`.slice(0, 20);
    const acc = await admin('post', '/chart-of-accounts', {
      statementSection: defaultSectionForType(String(type)),
      code,
      name: `Cuenta e2e ${k}`,
      type,
      isPostable: true,
    });
    expect(acc.status).toBe(201);
    expect(
      (
        await admin('patch', `/chart-of-accounts/system-keys/${k}`, {
          reason: 'Fixture e2e R7',
          accountId: (acc.body as IdBody).id,
        })
      ).status,
    ).toBe(200);
  }

  async function receive(
    productId: string,
    qty: string,
    unitCost: string,
  ): Promise<{ invoice: Json; receiptLineId: string; receiptId: string }> {
    const supplierId = await ctx.newSupplier();
    let invoice = await ctx.createInvoice(
      supplierId,
      {},
      { productId, quantity: qty, unitCost },
    );
    const lineId = invoice.lines[0].id;
    invoice = await ctx.confirm(invoice.id);
    const rec = await ctx.asP(
      'post',
      `/purchase-invoices/${invoice.id}/receipts`,
      { lines: [{ purchaseInvoiceLineId: lineId, quantity: qty }] },
    );
    expect(rec.status).toBe(201);
    const line = await ctx.prisma.purchaseReceiptLine.findFirstOrThrow({
      where: { purchaseInvoiceLineId: lineId },
    });
    return {
      invoice,
      receiptLineId: line.id,
      receiptId: (rec.body as IdBody).id,
    };
  }

  async function sell(
    customerId: string,
    productId: string,
    qty: number,
  ): Promise<{ saleId: string; itemId: string }> {
    const res = await admin('post', '/sales', {
      customerId,
      items: [{ productId, quantity: String(qty) }],
      payment: { method: 'CASH', amount: (qty * 900).toFixed(2) },
    });
    expect([res.status, (res.body as Json).message]).toEqual([201, undefined]);
    sales.push((res.body as IdBody).id);
    const item = await ctx.prisma.saleItem.findFirstOrThrow({
      where: { saleId: (res.body as IdBody).id },
    });
    return { saleId: (res.body as IdBody).id, itemId: item.id };
  }

  async function newCustomer(): Promise<string> {
    const c = await ctx.prisma.customer.create({
      data: {
        customerType: CustomerType.PERSON,
        customerStage: CustomerStage.CUSTOMER,
        status: CustomerStatus.ACTIVE,
        creditEnabled: true,
        name: 'Cliente e2e R7 cierre',
      },
    });
    customers.push(c.id);
    return c.id;
  }

  async function valuationRows(productId: string): Promise<Json[]> {
    return await ctx.prisma.inventoryValuation.findMany({
      where: { productId },
      orderBy: { createdAt: 'asc' },
    });
  }

  beforeAll(async () => {
    ctx = await createR5Context('r7r');
    await ctx.prisma.documentSequence.upsert({
      where: { documentType: DocumentType.SALE },
      update: {},
      create: {
        documentType: DocumentType.SALE,
        prefix: 'NV-',
        currentNumber: 0,
        padding: 6,
      },
    });
    for (const [k, t] of [
      [AccountingSystemKey.COST_OF_GOODS_SOLD, AccountType.COST],
      [AccountingSystemKey.SALES_RETURNS, AccountType.CONTRA_REVENUE],
      [AccountingSystemKey.CUSTOMER_ADVANCES, AccountType.LIABILITY],
      [AccountingSystemKey.SUPPLIER_RETURNS_CLEARING, AccountType.ASSET],
      [AccountingSystemKey.PURCHASE_IMPORT_COST_CLEARING, AccountType.ASSET],
      [AccountingSystemKey.IMPORT_PERIOD_EXPENSE, AccountType.EXPENSE],
    ] as const)
      await mapKey(k, t);
    await ctx.prisma.importExpenseCategoryPolicy.deleteMany();
  }, 240000);

  afterAll(async () => {
    const adjustments = await ctx.prisma.salesAdjustment.findMany({
      where: { saleId: { in: sales } },
      select: { id: true, lines: { select: { id: true } } },
    });
    const adjIds = adjustments.map((a) => a.id);
    const adjLineIds = adjustments.flatMap((a) => a.lines.map((l) => l.id));
    const returns = await ctx.prisma.purchaseReturn.findMany({
      select: { id: true, lines: { select: { id: true } } },
    });
    const retLineIds = returns.flatMap((r) => r.lines.map((l) => l.id));
    const advIds = (
      await ctx.prisma.customerAdvance.findMany({
        where: { customerId: { in: customers } },
        select: { id: true },
      })
    ).map((a) => a.id);
    const payIds = (
      await ctx.prisma.payment.findMany({
        where: { saleId: { in: sales } },
        select: { id: true },
      })
    ).map((p) => p.id);
    const spIds = (
      await ctx.prisma.supplierPayment.findMany({ select: { id: true } })
    ).map((p) => p.id);
    await ctx.prisma.supplierPaymentAllocation.deleteMany();
    await ctx.prisma.supplierPayment.deleteMany();
    const ids = [
      ...sales,
      ...adjIds,
      ...returns.map((r) => r.id),
      ...advIds,
      ...payIds,
      ...spIds,
    ];
    const entryIds = (
      await ctx.prisma.accountingEntry.findMany({
        where: { sourceId: { in: ids } },
        select: { id: true },
      })
    ).map((e) => e.id);
    await ctx.prisma.accountingEntryLine.deleteMany({
      where: { entryId: { in: entryIds } },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { id: { in: entryIds }, eventType: 'REVERSAL' },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { id: { in: entryIds } },
    });
    await ctx.prisma.inventoryCostLayerReturn.deleteMany();
    await ctx.prisma.inventoryCostLayerConsumption.deleteMany();
    await ctx.prisma.inventoryValuation.deleteMany({
      where: {
        OR: [
          { salesAdjustmentLineId: { in: adjLineIds } },
          { purchaseReturnLineId: { in: retLineIds } },
          {
            sourceType: { in: ['SALE', 'OPENING'] },
            reversesValuationId: { not: null },
          },
        ],
      },
    });
    await ctx.prisma.inventoryValuation.deleteMany({
      where: { OR: [{ sourceType: 'SALE' }, { sourceType: 'OPENING' }] },
    });
    await ctx.prisma.inventoryCostLayer.deleteMany({
      where: { product: { sku: { startsWith: 'R5r7r' } } },
    });
    await ctx.prisma.purchaseReturnLine.deleteMany();
    await ctx.prisma.purchaseReturn.deleteMany();
    await ctx.prisma.payment.deleteMany({ where: { saleId: { in: sales } } });
    await ctx.prisma.customerAdvanceRefund.deleteMany({
      where: { advanceId: { in: advIds } },
    });
    await ctx.prisma.customerAdvance.deleteMany({
      where: { id: { in: advIds } },
    });
    await ctx.prisma.salesAdjustmentLine.deleteMany({
      where: { adjustmentId: { in: adjIds } },
    });
    await ctx.prisma.salesAdjustment.deleteMany({
      where: { id: { in: adjIds } },
    });
    await ctx.prisma.inventoryOpeningValuationLine.deleteMany();
    await ctx.prisma.inventoryOpeningValuation.deleteMany();
    await ctx.prisma.inventoryCostAdjustment.deleteMany();
    await ctx.prisma.importCostCapitalizationLine.deleteMany();
    await ctx.prisma.importCostCapitalization.deleteMany();
    await ctx.prisma.inventoryMovement.deleteMany({
      where: {
        OR: [
          { referenceType: { in: ['SalesAdjustment', 'PurchaseReturn'] } },
          { product: { sku: { startsWith: 'R5r7r' } }, origin: 'SALE' },
          {
            product: { sku: { startsWith: 'R5r7r' } },
            origin: 'SALE_CANCELLATION',
          },
        ],
      },
    });
    await ctx.prisma.saleItem.deleteMany({ where: { saleId: { in: sales } } });
    await ctx.prisma.sale.deleteMany({ where: { id: { in: sales } } });
    await ctx.prisma.customer.deleteMany({ where: { id: { in: customers } } });
    await ctx.prisma.documentSequence.updateMany({
      where: { documentType: DocumentType.SALE },
      data: { currentNumber: 0 },
    });
    await ctx.prisma.importExpenseCategoryPolicy.deleteMany();
    await ctx.dispose();
  });

  it('devolución de venta valorizada (promedio): reingresa al costo original, revierte el costo de ventas y soporta parciales y anulación', async () => {
    const productId = await ctx.newProduct(true);
    await receive(productId, '10.000', '100.00');
    const customerId = await newCustomer();
    const { saleId, itemId } = await sell(customerId, productId, 3);
    const stockAfterSale = (
      await ctx.prisma.product.findUniqueOrThrow({ where: { id: productId } })
    ).stockCurrent.toFixed(3);
    expect(stockAfterSale).toBe('7.000');
    const create = async (qty: string): Promise<string> => {
      const r = await admin('post', '/receivables/adjustments', {
        saleId,
        type: 'RETURN',
        reason: 'Devolución comercial de prueba e2e',
        lines: [{ saleItemId: itemId, quantity: qty, returnToStock: true }],
      });
      expect([r.status, (r.body as Json).message]).toEqual([201, undefined]);
      return (r.body as IdBody).id;
    };
    const a1 = await create('1');
    const c1 = await admin(
      'post',
      `/receivables/adjustments/${a1}/confirm`,
      {},
    );
    expect([c1.status, (c1.body as Json).message]).toEqual([201, undefined]);
    expect(
      (
        await ctx.prisma.product.findUniqueOrThrow({ where: { id: productId } })
      ).stockCurrent.toFixed(3),
    ).toBe('8.000');
    const ret1 = (await valuationRows(productId)).filter(
      (v) => v.sourceType === 'SALE_RETURN',
    );
    expect(ret1).toHaveLength(1);
    expect(ret1[0].totalCost.toFixed(2)).toBe('100.00');
    const entry = await ctx.prisma.accountingEntry.findFirstOrThrow({
      where: { sourceType: 'SALES_ADJUSTMENT', sourceId: a1 },
      include: { lines: true },
    });
    expect(entry.lines).toHaveLength(2);
    expect(entry.lines.reduce((s, l) => s + Number(l.debitAmount), 0)).toBe(
      100,
    );
    // Devolver el resto: el residuo exacto cierra el costo original (300 = 100 + 200).
    const a2 = await create('2');
    expect(
      (await admin('post', `/receivables/adjustments/${a2}/confirm`, {}))
        .status,
    ).toBe(201);
    const costs = (await valuationRows(productId))
      .filter((v) => v.sourceType === 'SALE_RETURN')
      .map((v) => v.totalCost.toFixed(2));
    expect(costs).toEqual(['100.00', '200.00']);
    // No se puede devolver más de lo vendido.
    expect(
      (
        await admin('post', '/receivables/adjustments', {
          saleId,
          type: 'RETURN',
          reason: 'Exceso de devolución e2e',
          lines: [{ saleItemId: itemId, quantity: '1', returnToStock: true }],
        })
      ).status,
    ).toBe(409);
    // Anular la primera devolución: stock −1, valoración REVERSAL, asiento revertido.
    const cancel = await admin(
      'post',
      `/receivables/adjustments/${a1}/cancel`,
      { reason: 'Anulación de devolución de prueba e2e' },
    );
    expect([cancel.status, (cancel.body as Json).message]).toEqual([
      201,
      undefined,
    ]);
    expect(
      (
        await ctx.prisma.product.findUniqueOrThrow({ where: { id: productId } })
      ).stockCurrent.toFixed(3),
    ).toBe('9.000');
    expect(
      await ctx.prisma.accountingEntry.count({
        where: { sourceType: 'SALES_ADJUSTMENT', sourceId: a1 },
      }),
    ).toBe(2);
    expect(
      (await valuationRows(productId)).filter(
        (v) => v.sourceType === 'SALE_RETURN' && v.eventType === 'REVERSAL',
      ),
    ).toHaveLength(1);
    // La venta con ajustes confirmados no puede anularse completa.
    expect(
      (
        await admin('post', `/sales/${saleId}/cancel`, {
          reason: 'Intento de anular con devolución vigente',
        })
      ).status,
    ).toBe(409);
  }, 240000);

  it('devolución de venta valorizada (FIFO): restituye las capas realmente consumidas', async () => {
    const productId = await ctx.newProduct(false);
    expect(
      (
        await admin('patch', `/valuation-admin/products/${productId}/method`, {
          method: 'FIFO',
        })
      ).status,
    ).toBe(200);
    const first = await receive(productId, '10.000', '100.00');
    const second = await receive(productId, '10.000', '120.00');
    const customerId = await newCustomer();
    const { saleId, itemId } = await sell(customerId, productId, 12); // 10 @100 + 2 @120 = 1240
    const l1 = await ctx.prisma.inventoryCostLayer.findFirstOrThrow({
      where: { purchaseReceiptLineId: first.receiptLineId },
    });
    const l2 = await ctx.prisma.inventoryCostLayer.findFirstOrThrow({
      where: { purchaseReceiptLineId: second.receiptLineId },
    });
    expect([
      l1.remainingQuantity.toFixed(3),
      l2.remainingQuantity.toFixed(3),
    ]).toEqual(['0.000', '8.000']);
    const adj = await admin('post', '/receivables/adjustments', {
      saleId,
      type: 'RETURN',
      reason: 'Devolución FIFO de prueba e2e',
      lines: [{ saleItemId: itemId, quantity: '3', returnToStock: true }],
    });
    expect(adj.status).toBe(201);
    const conf = await admin(
      'post',
      `/receivables/adjustments/${(adj.body as IdBody).id}/confirm`,
      {},
    );
    expect([conf.status, (conf.body as Json).message]).toEqual([
      201,
      undefined,
    ]);
    const a1 = await ctx.prisma.inventoryCostLayer.findUniqueOrThrow({
      where: { id: l1.id },
    });
    const a2 = await ctx.prisma.inventoryCostLayer.findUniqueOrThrow({
      where: { id: l2.id },
    });
    // Las últimas unidades consumidas vuelven primero: 2 @120 (capa 2) + 1 @100 (capa 1).
    expect([
      a1.remainingQuantity.toFixed(3),
      a1.remainingValue.toFixed(2),
      a2.remainingQuantity.toFixed(3),
      a2.remainingValue.toFixed(2),
    ]).toEqual(['1.000', '100.00', '10.000', '1200.00']);
    const ret = (await valuationRows(productId)).find(
      (v) => v.sourceType === 'SALE_RETURN',
    );
    expect(ret?.totalCost.toFixed(2)).toBe('340.00');
    // La anulación vuelve a consumir exactamente esas capas.
    expect(
      (
        await admin(
          'post',
          `/receivables/adjustments/${(adj.body as IdBody).id}/cancel`,
          { reason: 'Anulación de devolución FIFO e2e' },
        )
      ).status,
    ).toBe(201);
    const b1 = await ctx.prisma.inventoryCostLayer.findUniqueOrThrow({
      where: { id: l1.id },
    });
    const b2 = await ctx.prisma.inventoryCostLayer.findUniqueOrThrow({
      where: { id: l2.id },
    });
    expect([
      b1.remainingQuantity.toFixed(3),
      b2.remainingQuantity.toFixed(3),
      b2.remainingValue.toFixed(2),
    ]).toEqual(['0.000', '8.000', '960.00']);
  }, 240000);

  it('devolución a proveedor: referencia la recepción, no duplica, valoriza, asienta aparte y se regulariza en un paso financiero separado', async () => {
    const productId = await ctx.newProduct(true);
    const { invoice, receiptLineId, receiptId } = await receive(
      productId,
      '10.000',
      '100.00',
    );
    const pc = ctx.purchasingCookie;
    const k1 = key();
    const body = {
      purchaseReceiptId: receiptId,
      reason: 'Mercadería defectuosa devuelta',
      lines: [{ purchaseReceiptLineId: receiptLineId, quantity: '4.000' }],
    };
    const r1 = await call(pc, 'post', '/purchase-returns', body).set(
      'Idempotency-Key',
      k1,
    );
    expect([r1.status, (r1.body as Json).message]).toEqual([201, undefined]);
    const again = await call(pc, 'post', '/purchase-returns', body).set(
      'Idempotency-Key',
      k1,
    );
    expect((again.body as Json).replay).toBe(true);
    expect(
      (
        await ctx.prisma.product.findUniqueOrThrow({ where: { id: productId } })
      ).stockCurrent.toFixed(3),
    ).toBe('6.000');
    expect((r1.body as Json).totalCost).toBe('400.00');
    // Acumulado: no se puede devolver más de lo recibido (quedan 6 devolubles).
    expect(
      (
        await call(pc, 'post', '/purchase-returns', {
          ...body,
          lines: [{ purchaseReceiptLineId: receiptLineId, quantity: '7.000' }],
        })
      ).status,
    ).toBe(409);
    expect(
      (await call(ctx.warehouseCookie, 'post', '/purchase-returns', body))
        .status,
    ).toBe(403);
    const avail = (
      await call(pc, 'get', `/purchase-returns/receipts/${receiptId}/lines`)
    ).body as Json[];
    expect(avail[0].available).toBe('6.000');
    // El asiento físico no toca la deuda: la factura sigue con todo su saldo.
    const returnId = (r1.body as IdBody).id;
    const entry = await ctx.prisma.accountingEntry.findFirstOrThrow({
      where: { sourceType: 'PURCHASE_RETURN', sourceId: returnId },
      include: { lines: true },
    });
    expect(entry.lines.reduce((s, l) => s + Number(l.debitAmount), 0)).toBe(
      400,
    );
    // Regularización financiera separada (el importe lo decide el usuario; no se calcula IGV).
    const settle = await call(
      pc,
      'post',
      `/purchase-returns/${returnId}/settle`,
      { amount: '400.00' },
    );
    expect([settle.status, (settle.body as Json).message]).toEqual([
      201,
      undefined,
    ]);
    const paid = await ctx.prisma.supplierPaymentAllocation.aggregate({
      where: {
        purchaseInvoiceId: invoice.id,
        supplierPayment: { status: 'ACTIVE' },
      },
      _sum: { amount: true },
    });
    expect(paid._sum.amount?.toFixed(2)).toBe('400.00');
    // Con una regularización vigente no se anula la devolución; al anularla, sí.
    expect(
      (
        await call(pc, 'post', `/purchase-returns/${returnId}/cancel`, {
          reason: 'Intento de anular con regularización',
        })
      ).status,
    ).toBe(409);
    const payId = (settle.body as Json).paymentId as string;
    expect(
      (
        await call(
          pc,
          'post',
          `/purchase-returns/settlements/${payId}/cancel`,
          { reason: 'Se deshace la regularización' },
        )
      ).status,
    ).toBe(201);
    const cancel = await call(
      pc,
      'post',
      `/purchase-returns/${returnId}/cancel`,
      { reason: 'Anulación de la devolución de prueba' },
    );
    expect([cancel.status, (cancel.body as Json).message]).toEqual([
      201,
      undefined,
    ]);
    expect(
      (
        await ctx.prisma.product.findUniqueOrThrow({ where: { id: productId } })
      ).stockCurrent.toFixed(3),
    ).toBe('10.000');
    expect(
      (await valuationRows(productId)).filter(
        (v) => v.sourceType === 'SUPPLIER_RETURN',
      ),
    ).toHaveLength(2);
  }, 240000);

  it('devolución a proveedor FIFO: no devuelve mercadería de una capa ya vendida', async () => {
    const productId = await ctx.newProduct(false);
    expect(
      (
        await admin('patch', `/valuation-admin/products/${productId}/method`, {
          method: 'FIFO',
        })
      ).status,
    ).toBe(200);
    const { receiptLineId, receiptId } = await receive(
      productId,
      '5.000',
      '100.00',
    );
    const customerId = await newCustomer();
    await sell(customerId, productId, 4);
    const res = await call(ctx.purchasingCookie, 'post', '/purchase-returns', {
      purchaseReceiptId: receiptId,
      reason: 'Devolución imposible de prueba',
      lines: [{ purchaseReceiptLineId: receiptLineId, quantity: '3.000' }],
    });
    expect(res.status).toBe(409);
    expect(
      await ctx.prisma.purchaseReturn.count({
        where: { purchaseReceiptId: receiptId },
      }),
    ).toBe(0);
  }, 240000);

  it('carga masiva de saldos iniciales: plantilla, vista previa con errores, confirmación atómica y sin duplicidad', async () => {
    const tpl = await admin('get', '/valuation-admin/openings/template');
    expect(tpl.status).toBe(200);
    expect(String(tpl.headers['content-type'])).toContain('spreadsheetml');
    const sku = (
      await ctx.prisma.product.findUniqueOrThrow({
        where: { id: await ctx.newProduct(false) },
      })
    ).sku;
    const prodId = (
      await ctx.prisma.product.findFirstOrThrow({ where: { sku } })
    ).id;
    await setProductStock(ctx.prisma, prodId, 10);
    expect(
      (
        await admin('patch', `/valuation-admin/products/${prodId}/method`, {
          method: 'MOVING_WEIGHTED_AVERAGE',
        })
      ).status,
    ).toBe(200);
    const inventoryAccount = (
      await ctx.prisma.account.findFirstOrThrow({
        where: { systemKey: AccountingSystemKey.PURCHASE_RESALE_INVENTORY },
      })
    ).id;
    const counterpart = await admin('post', '/chart-of-accounts', {
      statementSection: defaultSectionForType('EQUITY'),
      code: `R5R7REQ${Date.now() % 100000000}`,
      name: 'Patrimonio e2e',
      type: 'EQUITY',
      isPostable: true,
    });
    const counterpartId = (counterpart.body as IdBody).id;
    const build = async (rows: (string | number)[][]): Promise<Buffer> => {
      const wb = new Workbook();
      const ws = wb.addWorksheet('Saldos');
      ws.addRow(['sku', 'ubicacion', 'cantidad', 'costo_unitario']);
      for (const r of rows) ws.addRow(r);
      return Buffer.from(await wb.xlsx.writeBuffer());
    };
    const upload = (path: string, buf: Buffer, fields: Json) => {
      let req = request(ctx.app.getHttpServer())
        .post(`/api/v1/valuation-admin/openings/${path}`)
        .set('Cookie', ctx.adminCookie)
        .attach('file', buf, 'saldos.xlsx');
      for (const [k, v] of Object.entries(fields))
        if (v !== undefined) req = req.field(k, String(v));
      return req;
    };
    const day = new Date().toISOString().slice(0, 10);
    const fields = {
      accountingDate: day,
      recognition: 'POST_NEW',
      inventoryAccountId: inventoryAccount,
      counterpartAccountId: counterpartId,
    };
    // Errores por fila: SKU inexistente y exceso sobre el stock sin valorizar.
    const bad = await upload(
      'import/preview',
      await build([
        ['NO-EXISTE', '', 1, 10],
        [sku, '', 99, 10],
      ]),
      fields,
    );
    expect(bad.status).toBe(201);
    expect((bad.body as Json).errorCount).toBe(2);
    expect((bad.body as Json).canConfirm).toBe(false);
    const good = await build([[sku, 'MAIN/DEFAULT', 10, '55.50']]);
    const prev = await upload('import/preview', good, fields);
    expect((prev.body as Json).canConfirm).toBe(true);
    expect((prev.body as Json).totalValue).toBe('555.00');
    // Una vista previa ajena (otros parámetros) no sirve para confirmar.
    expect(
      (await upload('import', good, { ...fields, previewHash: 'x'.repeat(64) }))
        .status,
    ).toBe(409);
    const ok = await upload('import', good, {
      ...fields,
      previewHash: (prev.body as Json).previewHash,
    });
    expect([ok.status, (ok.body as Json).message]).toEqual([201, undefined]);
    expect((ok.body as Json).totalValue).toBe('555.00');
    expect(
      (await valuationRows(prodId)).filter((v) => v.sourceType === 'OPENING'),
    ).toHaveLength(1);
    expect(
      await ctx.prisma.accountingEntry.count({
        where: { sourceType: 'INVENTORY_OPENING' },
      }),
    ).toBeGreaterThanOrEqual(1);
    // Mismo archivo: no se duplica ni el saldo ni el asiento.
    const before = await ctx.prisma.accountingEntry.count({
      where: { sourceType: 'INVENTORY_OPENING' },
    });
    const dupPrev = await upload('import/preview', good, fields);
    expect((dupPrev.body as Json).alreadyImportedAs).toBeTruthy();
    expect(
      (
        await upload('import', good, {
          ...fields,
          previewHash: (dupPrev.body as Json).previewHash,
        })
      ).status,
    ).toBe(409);
    expect(
      await ctx.prisma.accountingEntry.count({
        where: { sourceType: 'INVENTORY_OPENING' },
      }),
    ).toBe(before);
    // Saldo ya reconocido sin asiento de apertura respaldado: no se vincula ni se genera nada.
    const prod2 = await ctx.newProduct(false);
    await setProductStock(ctx.prisma, prod2, 5);
    expect(
      (
        await admin('patch', `/valuation-admin/products/${prod2}/method`, {
          method: 'FIFO',
        })
      ).status,
    ).toBe(200);
    const sku2 = (
      await ctx.prisma.product.findUniqueOrThrow({ where: { id: prod2 } })
    ).sku;
    const link = await upload('import', await build([[sku2, '', 5, 10]]), {
      accountingDate: day,
      recognition: 'LINK_EXISTING',
      inventoryAccountId: inventoryAccount,
      previewHash: (
        (
          await upload('import/preview', await build([[sku2, '', 5, 10]]), {
            accountingDate: day,
            recognition: 'LINK_EXISTING',
            inventoryAccountId: inventoryAccount,
          })
        ).body as Json
      ).previewHash,
    });
    expect(link.status).toBe(409);
    expect((link.body as Json).code).toBe('OPENING_ENTRY_NOT_FOUND');
    expect(
      await ctx.prisma.inventoryOpeningValuation.count({
        where: { lines: { some: { productId: prod2 } } },
      }),
    ).toBe(0);
    expect(
      (
        await call(
          ctx.sellerCookie,
          'get',
          '/valuation-admin/openings/template',
        )
      ).status,
    ).toBe(403);
  }, 240000);

  it('capitalización tras recepciones parciales: capitaliza solo el diferencial y nunca duplica', async () => {
    const productId = await ctx.newProduct(true);
    const supplierId = await ctx.newSupplier();
    let invoice = await ctx.createInvoice(
      supplierId,
      {},
      { productId, quantity: '10.000', unitCost: '100.00' },
    );
    const lineId = invoice.lines[0].id;
    invoice = await ctx.confirm(invoice.id);
    const op = await ctx.newOperation(invoice.id);
    const shipment = await ctx.createShipment(op.id, [
      { invoiceLineId: lineId, quantity: '10.000' },
    ]);
    await ctx.arriveShipment(shipment.id);
    const shipLine = shipment.lines[0].id;
    const recv = (qty: string) =>
      call(
        ctx.purchasingCookie,
        'post',
        `/import-operations/${op.id}/shipments/${shipment.id}/receive`,
        { lines: [{ importShipmentLineId: shipLine, quantity: qty }] },
      ).set('Idempotency-Key', key());
    expect((await recv('6.000')).status).toBe(201);
    // Gasto de 100 repartido sobre las 10 unidades embarcadas.
    const eSupplier = await ctx.newSupplier();
    let inv = await ctx.createInvoice(
      eSupplier,
      {},
      {
        productId: undefined,
        acquisitionKind: 'SERVICE',
        purchasePurpose: 'IMPORT_COST',
        description: 'Flete',
        quantity: '1.000',
        unitCost: '100.00',
      },
    );
    const expLine = inv.lines[0].id;
    inv = await ctx.confirm(inv.id);
    const exp = await ctx.asP('post', `/import-operations/${op.id}/expenses`, {
      category: 'FREIGHT',
      expenseDate: new Date().toISOString().slice(0, 10),
      currencyCode: 'PEN',
      amount: '100.00',
      purchaseInvoiceLineId: expLine,
    });
    const expenseId = (exp.body as IdBody).id;
    await ctx.asP('post', `/import-expenses/${expenseId}/finalize`, {});
    expect(
      (
        await ctx.asP('post', `/import-expenses/${expenseId}/allocate`, {
          method: 'QUANTITY',
          amountToAllocate: '100.00',
          shipmentLineIds: [shipLine],
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call(
          ctx.accountantCookie,
          'put',
          '/import-capitalization/policies/FREIGHT',
          { treatment: 'CAPITALIZABLE' },
        )
      ).status,
    ).toBe(200);
    const cap1 = await call(
      ctx.purchasingCookie,
      'post',
      `/import-capitalization/operations/${op.id}/capitalize`,
      {},
    );
    expect([cap1.status, (cap1.body as Json).message]).toEqual([
      201,
      undefined,
    ]);
    expect((cap1.body as Json).totals.toInventory).toBe('60.00'); // 6 de 10 unidades recibidas
    expect(
      (
        await call(
          ctx.purchasingCookie,
          'post',
          `/import-capitalization/operations/${op.id}/capitalize`,
          {},
        )
      ).status,
    ).toBe(409); // nada nuevo
    expect((await recv('4.000')).status).toBe(201);
    const cap2 = await call(
      ctx.purchasingCookie,
      'post',
      `/import-capitalization/operations/${op.id}/capitalize`,
      {},
    );
    expect([cap2.status, (cap2.body as Json).message]).toEqual([
      201,
      undefined,
    ]);
    expect((cap2.body as Json).totals.toInventory).toBe('40.00'); // solo el diferencial
    const adj = await ctx.prisma.inventoryCostAdjustment.aggregate({
      where: { productId },
      _sum: { amount: true },
    });
    expect(adj._sum.amount?.toFixed(2)).toBe('100.00');
    // Reversión de la segunda capitalización deja solo lo primero.
    expect(
      (
        await admin(
          'post',
          `/import-capitalization/${(cap2.body as IdBody).id}/reverse`,
          { reason: 'Reversión del diferencial de prueba' },
        )
      ).status,
    ).toBe(201);
    const adj2 = await ctx.prisma.inventoryCostAdjustment.aggregate({
      where: { productId },
      _sum: { amount: true },
    });
    expect(adj2._sum.amount?.toFixed(2)).toBe('60.00');
  }, 240000);
  it('saldo ya reconocido en la apertura de R6: se vincula sin generar otro asiento y no excede lo reconocido', async () => {
    const inv = await ctx.prisma.account.findFirstOrThrow({
      where: { systemKey: AccountingSystemKey.PURCHASE_RESALE_INVENTORY },
    });
    // Asiento de apertura reconocido (sellado) creado directamente: evita alterar ejercicios y libro de otras suites.
    const eqAcc = await admin('post', '/chart-of-accounts', {
      statementSection: defaultSectionForType('EQUITY'),
      code: `R5R7ROP${Date.now() % 100000000}`,
      name: 'Capital e2e apertura',
      type: 'EQUITY',
      isPostable: true,
    });
    const now = new Date();
    const period = await ctx.prisma.accountingPeriod.upsert({
      where: {
        year_month: {
          year: now.getUTCFullYear(),
          month: now.getUTCMonth() + 1,
        },
      },
      update: {},
      create: {
        year: now.getUTCFullYear(),
        month: now.getUTCMonth() + 1,
        status: 'OPEN',
      },
    });
    const journal = await ctx.prisma.accountingPeriod.update({
      where: { id: period.id },
      data: { lastJournalNumber: { increment: 1 } },
    });
    const openingSourceId = randomUUID();
    await ctx.prisma.accountingEntry.create({
      data: {
        sourceType: 'OPENING',
        sourceId: openingSourceId,
        entryKind: 'OPENING',
        eventType: 'ORIGINAL',
        description: 'Apertura e2e R7',
        postedAt: now,
        accountingDate: new Date(
          `${now.toISOString().slice(0, 10)}T00:00:00.000Z`,
        ),
        periodId: period.id,
        journalNumber: journal.lastJournalNumber,
        createdByUserId: (
          await ctx.prisma.user.findFirstOrThrow({
            where: { username: 'e2e_admin' },
          })
        ).id,
        lineCount: 2,
        lines: {
          create: [
            { accountId: inv.id, debitAmount: 1000, creditAmount: 0 },
            {
              accountId: (eqAcc.body as IdBody).id,
              debitAmount: 0,
              creditAmount: 1000,
            },
          ],
        },
      },
    });
    try {
      const mk = async (
        qty: number,
        cost: number,
      ): Promise<{ sku: string; id: string }> => {
        const id = await ctx.newProduct(false);
        await setProductStock(ctx.prisma, id, qty);
        expect(
          (
            await admin('patch', `/valuation-admin/products/${id}/method`, {
              method: 'MOVING_WEIGHTED_AVERAGE',
            })
          ).status,
        ).toBe(200);
        void cost;
        return {
          sku: (await ctx.prisma.product.findUniqueOrThrow({ where: { id } }))
            .sku,
          id,
        };
      };
      const a = await mk(10, 55.5);
      const b = await mk(10, 60);
      const build = async (rows: (string | number)[][]): Promise<Buffer> => {
        const wb = new Workbook();
        const ws = wb.addWorksheet('Saldos');
        ws.addRow(['sku', 'ubicacion', 'cantidad', 'costo_unitario']);
        rows.forEach((r) => ws.addRow(r));
        return Buffer.from(await wb.xlsx.writeBuffer());
      };
      const up = (path: string, buf: Buffer, extra: Json) => {
        let req = request(ctx.app.getHttpServer())
          .post(`/api/v1/valuation-admin/openings/${path}`)
          .set('Cookie', ctx.adminCookie)
          .attach('file', buf, 'saldos.xlsx');
        for (const [k, v] of Object.entries(extra))
          req = req.field(k, String(v));
        return req;
      };
      const day = new Date().toISOString().slice(0, 10);
      const fields = {
        accountingDate: day,
        recognition: 'LINK_EXISTING',
        inventoryAccountId: inv.id,
      };
      const before = await ctx.prisma.accountingEntry.count({
        where: { sourceType: 'INVENTORY_OPENING' },
      });
      const fa = await build([[a.sku, '', 10, 55.5]]);
      const p1 = await up('import/preview', fa, fields);
      expect(
        (p1.body as Json).reconciliationWithOpening.withinRecognizedBalance,
      ).toBe(true);
      expect(
        (
          await up('import', fa, {
            ...fields,
            previewHash: (p1.body as Json).previewHash,
          })
        ).status,
      ).toBe(201);
      // 555 ya vinculados de 1000 reconocidos: otros 600 exceden.
      const fb = await build([[b.sku, '', 10, 60]]);
      const p2 = await up('import/preview', fb, fields);
      expect(
        (p2.body as Json).reconciliationWithOpening.withinRecognizedBalance,
      ).toBe(false);
      expect((p2.body as Json).canConfirm).toBe(false);
      const over = await up('import', fb, {
        ...fields,
        previewHash: (p2.body as Json).previewHash,
      });
      expect(over.status).toBe(409);
      expect((over.body as Json).code).toBe(
        'OPENING_EXCEEDS_RECOGNIZED_BALANCE',
      );
      expect(
        await ctx.prisma.accountingEntry.count({
          where: { sourceType: 'INVENTORY_OPENING' },
        }),
      ).toBe(before);
    } finally {
      await ctx.prisma.inventoryValuation.deleteMany({
        where: { sourceType: 'OPENING' },
      });
      await ctx.prisma.inventoryOpeningValuationLine.deleteMany();
      await ctx.prisma.inventoryOpeningValuation.deleteMany();
      await ctx.prisma.accountingEntryLine.deleteMany({
        where: { entry: { sourceId: openingSourceId } },
      });
      await ctx.prisma.accountingEntry.deleteMany({
        where: { sourceId: openingSourceId },
      });
    }
  }, 240000);
});
