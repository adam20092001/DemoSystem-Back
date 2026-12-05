/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import {
  AccountType,
  AccountingSystemKey,
  CustomerStage,
  CustomerStatus,
  CustomerType,
  DocumentType,
} from '@prisma/client';
import { Workbook } from 'exceljs';
import request from 'supertest';
import { defaultSectionForType } from '../helpers/accounting-history';
import { createR5Context, IdBody } from '../helpers/r5-fixtures';
import { setProductStock } from '../helpers/stock-fixtures';

/**
 * PROCEDIMIENTO MANUAL (no forma parte de la suite E2E): genera, con los flujos reales de R1–R6, una base con
 * historia representativa (productos con stock y valorizados, ventas y cobros, compras, recepciones, pagos a
 * proveedor, importaciones con gastos, asientos sellados, apertura, ejercicio y periodos) SIN limpiarla al terminar.
 * Se usa con una base descartable dedicada para validar la ruta de migración 43 → última (ver docs/r7-accounting-integrated-plan.md).
 */
describe('R7 — historia sintética R1–R6 (manual)', () => {
  it('genera la historia', async () => {
    const ctx = await createR5Context('hist');
    const admin = (
      m: 'get' | 'post' | 'put' | 'patch',
      p: string,
      b?: Record<string, unknown>,
    ) => {
      const r = request(ctx.app.getHttpServer())
        [m](`/api/v1${p}`)
        .set('Cookie', ctx.adminCookie);
      return b === undefined ? r : r.send(b);
    };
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
    const acc = async (code: string, type: AccountType): Promise<string> =>
      (
        await admin('post', '/chart-of-accounts', {
          statementSection: defaultSectionForType(String(type)),
          code,
          name: `Hist ${code}`,
          type,
          isPostable: true,
        })
      ).body.id as string;
    const cogs = await acc(`HC${Date.now() % 1e8}`, AccountType.COST);
    expect(
      (
        await admin(
          'patch',
          `/chart-of-accounts/system-keys/${AccountingSystemKey.COST_OF_GOODS_SOLD}`,
          { reason: 'Historia', accountId: cogs },
        )
      ).status,
    ).toBe(200);

    const opex = await acc(`HO${Date.now() % 1e8}`, AccountType.EXPENSE);
    expect(
      (
        await admin(
          'patch',
          `/chart-of-accounts/system-keys/${AccountingSystemKey.PURCHASE_OPERATING_EXPENSE}`,
          { reason: 'Historia', accountId: opex },
        )
      ).status,
    ).toBe(200);
    // Compras + recepción + producto valorizado (promedio).
    const valued = await ctx.newProduct(true);
    const supplier = await ctx.newSupplier();
    let invoice = await ctx.createInvoice(
      supplier,
      {},
      { productId: valued, quantity: '10.000', unitCost: '100.00' },
    );
    const lineId = invoice.lines[0].id;
    invoice = await ctx.confirm(invoice.id);
    expect(
      (
        await ctx.asP('post', `/purchase-invoices/${invoice.id}/receipts`, {
          lines: [{ purchaseInvoiceLineId: lineId, quantity: '10.000' }],
        })
      ).status,
    ).toBe(201);
    // Pago parcial a proveedor.
    const pay = await ctx.asP('post', '/supplier-payments', {
      supplierId: supplier,
      amount: '300.00',
      method: 'CASH',
      allocations: [{ purchaseInvoiceId: invoice.id, amount: '300.00' }],
    });
    expect(pay.status).toBe(201);
    // Factura confirmada sin pagos (segunda deuda).
    const inv2 = await ctx.confirm(
      (
        await ctx.createInvoice(
          await ctx.newSupplier(),
          {},
          {
            productId: await ctx.newProduct(false),
            quantity: '2.000',
            unitCost: '50.00',
          },
        )
      ).id,
    );
    expect(inv2.id).toBeTruthy();

    // Ventas: contado (con costo de ventas) y a crédito con cobro parcial.
    const customer = await ctx.prisma.customer.create({
      data: {
        customerType: CustomerType.PERSON,
        customerStage: CustomerStage.CUSTOMER,
        status: CustomerStatus.ACTIVE,
        creditEnabled: true,
        name: 'Cliente historia',
      },
    });
    const cash = await admin('post', '/sales', {
      customerId: customer.id,
      items: [{ productId: valued, quantity: '3' }],
      payment: { method: 'CASH', amount: '2700.00' },
    });
    expect(cash.status).toBe(201);
    const credit = await admin('post', '/sales', {
      customerId: customer.id,
      items: [{ productId: valued, quantity: '1' }],
    });
    expect(credit.status).toBe(201);
    expect(
      (
        await admin('post', `/sales/${credit.body.id}/payments`, {
          method: 'CASH',
          amount: '400.00',
        })
      ).status,
    ).toBe(201);

    // Producto sin valorización con stock físico (histórico sin costo).
    const unvalued = await ctx.newProduct(false);
    await setProductStock(ctx.prisma, unvalued, 25);

    // Importación con embarque, recepción y gasto repartido (sin capitalización: no existía en R6).
    const supplier3 = await ctx.newSupplier();
    let invoice3 = await ctx.createInvoice(
      supplier3,
      {},
      {
        productId: await ctx.newProduct(true),
        quantity: '5.000',
        unitCost: '80.00',
      },
    );
    const line3 = invoice3.lines[0].id;
    invoice3 = await ctx.confirm(invoice3.id);
    const op = await ctx.newOperation(invoice3.id);
    const shipment = await ctx.createShipment(op.id, [
      { invoiceLineId: line3, quantity: '5.000' },
    ]);
    await ctx.arriveShipment(shipment.id);
    const recv = await request(ctx.app.getHttpServer())
      .post(
        `/api/v1/import-operations/${op.id}/shipments/${shipment.id}/receive`,
      )
      .set('Cookie', ctx.purchasingCookie)
      .set('Idempotency-Key', `hist-${Date.now()}`)
      .send({
        lines: [
          { importShipmentLineId: shipment.lines[0].id, quantity: '5.000' },
        ],
      });
    expect(recv.status).toBe(201);
    const expInvoice = await ctx.createInvoice(
      await ctx.newSupplier(),
      {},
      {
        productId: undefined,
        acquisitionKind: 'SERVICE',
        purchasePurpose: 'OPERATING_EXPENSE',
        description: 'Flete histórico',
        quantity: '1.000',
        unitCost: '90.00',
      },
    );
    const expLine = expInvoice.lines[0].id;
    await ctx.confirm(expInvoice.id);
    const exp = await ctx.asP('post', `/import-operations/${op.id}/expenses`, {
      category: 'FREIGHT',
      expenseDate: new Date().toISOString().slice(0, 10),
      currencyCode: 'PEN',
      amount: '90.00',
      purchaseInvoiceLineId: expLine,
    });
    expect(exp.status).toBe(201);
    await ctx.asP(
      'post',
      `/import-expenses/${(exp.body as IdBody).id}/finalize`,
      {},
    );
    expect(
      (
        await ctx.asP(
          'post',
          `/import-expenses/${(exp.body as IdBody).id}/allocate`,
          {
            method: 'QUANTITY',
            amountToAllocate: '90.00',
            shipmentLineIds: [shipment.lines[0].id],
          },
        )
      ).status,
    ).toBe(201);

    // Ejercicio contable y saldos iniciales (asiento de apertura sellado).
    const year = new Date().getUTCFullYear();
    await admin('post', '/accounting/fiscal-years', { year });
    const capital = await acc(`HK${Date.now() % 1e8}`, AccountType.EQUITY);
    const bank = await acc(`HB${Date.now() % 1e8}`, AccountType.ASSET);
    const codes = await ctx.prisma.account.findMany({
      where: { id: { in: [capital, bank] } },
      select: { id: true, code: true },
    });
    const wb = new Workbook();
    const ws = wb.addWorksheet('Saldos iniciales');
    ws.addRow(['Código de cuenta', 'Debe', 'Haber']);
    ws.addRow([codes.find((c) => c.id === bank)?.code, 5000, 0]);
    ws.addRow([codes.find((c) => c.id === capital)?.code, 0, 5000]);
    const pv = await request(ctx.app.getHttpServer())
      .post('/api/v1/accounting/opening-balances/preview')
      .set('Cookie', ctx.accountantCookie)
      .field('ledgerStartDate', `${year}-01-01`)
      .attach(
        'file',
        Buffer.from(await wb.xlsx.writeBuffer()),
        'apertura.xlsx',
      );
    if (pv.body.batchId)
      await request(ctx.app.getHttpServer())
        .post('/api/v1/accounting/opening-balances/confirm')
        .set('Cookie', ctx.accountantCookie)
        .send({ batchId: pv.body.batchId });
    // Intencionalmente NO se limpia: la base queda con la historia.
  }, 300000);
});
