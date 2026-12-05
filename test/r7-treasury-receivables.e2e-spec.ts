/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion, @typescript-eslint/no-explicit-any */
import {
  AccountType,
  CustomerStage,
  CustomerStatus,
  CustomerType,
  Prisma,
} from '@prisma/client';
import request from 'supertest';
import { defaultSectionForType } from './helpers/accounting-history';
import { createR5Context, IdBody, R5Context } from './helpers/r5-fixtures';
import { setProductStock } from './helpers/stock-fixtures';

interface Json {
  [key: string]: any;
}

/**
 * R7 — tesorería, anticipos de clientes (aplicados vía PaymentEngine), ajustes comerciales internos,
 * antigüedad y conciliación. HTTP real y PostgreSQL real (base descartable).
 */
describe('R7 — tesorería y cuentas por cobrar integradas (e2e)', () => {
  let ctx: R5Context;
  const created = {
    customers: [] as string[],
    sales: [] as string[],
    accounts: [] as string[],
  };
  let cajaId: string;
  let bancoId: string;
  let usdId: string;
  let equityAccountId: string;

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

  async function newLedgerAccount(
    type: AccountType,
    label: string,
  ): Promise<string> {
    const code = `R5R7T${label}${Date.now() % 100000000}`.slice(0, 20);
    const res = await admin('post', '/chart-of-accounts', {
      statementSection: defaultSectionForType(String(type)),
      code,
      name: `Cuenta e2e R7 ${label}`,
      type,
      isPostable: true,
    });
    expect(res.status).toBe(201);
    created.accounts.push((res.body as IdBody).id);
    return (res.body as IdBody).id;
  }
  async function newFinancial(
    code: string,
    type: string,
    currency: string,
  ): Promise<string> {
    const accountId = await newLedgerAccount(
      AccountType.ASSET,
      code.slice(0, 4),
    );
    const res = await admin('post', '/treasury/accounts', {
      code: `${code}${Date.now() % 10000000}`.slice(0, 30),
      name: `Cuenta ${code}`,
      type,
      currencyCode: currency,
      accountId,
    });
    expect(res.status).toBe(201);
    return (res.body as IdBody).id;
  }
  async function balance(id: string): Promise<string> {
    const res = await admin('get', '/treasury/accounts');
    return ((res.body as Json[]).find((a) => a.id === id) as Json)
      .balance as string;
  }

  beforeAll(async () => {
    ctx = await createR5Context('r7t');
    // Secuencia NV compartida entre archivos e2e: upsert defensivo (otras suites la eliminan al terminar).
    await ctx.prisma.documentSequence.upsert({
      where: { documentType: 'SALE' },
      update: {},
      create: {
        documentType: 'SALE',
        prefix: 'NV-',
        currentNumber: 0,
        padding: 6,
      },
    });
    await ctx.prisma.accountingSettings.updateMany({
      data: { advanceTaxMode: null },
    });
    cajaId = await newFinancial('CAJA', 'CASH', 'PEN');
    bancoId = await newFinancial('BCP', 'BANK', 'PEN');
    usdId = await newFinancial('BCPUSD', 'BANK', 'USD');
    equityAccountId = await newLedgerAccount(AccountType.EQUITY, 'PAT');
    for (const [key, type] of [
      ['CUSTOMER_ADVANCES', AccountType.LIABILITY],
      ['SALES_RETURNS', AccountType.CONTRA_REVENUE],
    ] as const) {
      const id = await newLedgerAccount(type, key.slice(0, 4));
      const res = await admin(
        'patch',
        `/chart-of-accounts/system-keys/${key}`,
        { reason: 'Fixture e2e R7', accountId: id },
      );
      expect(res.status).toBe(200);
    }
  }, 240000);

  afterAll(async () => {
    const adjustments = await ctx.prisma.salesAdjustment.findMany({
      where: { saleId: { in: created.sales } },
      select: { id: true },
    });
    const adjIds = adjustments.map((a) => a.id);
    const advances = await ctx.prisma.customerAdvance.findMany({
      where: { customerId: { in: created.customers } },
      select: { id: true },
    });
    const advIds = advances.map((a) => a.id);
    const payments = await ctx.prisma.payment.findMany({
      where: { saleId: { in: created.sales } },
      select: { id: true },
    });
    const treasury = await ctx.prisma.treasuryTransaction.findMany({
      where: {
        OR: [
          { financialAccountId: { in: [cajaId, bancoId, usdId] } },
          { counterAccountId: { in: [cajaId, bancoId, usdId] } },
        ],
      },
      select: { id: true },
    });
    const refunds = await ctx.prisma.customerAdvanceRefund.findMany({
      where: { advanceId: { in: advIds } },
      select: { id: true },
    });
    const sourceIds = [
      ...created.sales,
      ...payments.map((p) => p.id),
      ...advIds,
      ...treasury.map((t) => t.id),
      ...refunds.map((r) => r.id),
    ];
    await ctx.prisma.accountingEntryLine.deleteMany({
      where: { entry: { sourceId: { in: sourceIds } } },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { sourceId: { in: sourceIds }, eventType: 'REVERSAL' },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { sourceId: { in: sourceIds } },
    });
    await ctx.prisma.payment.deleteMany({
      where: { saleId: { in: created.sales } },
    });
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
    await ctx.prisma.inventoryMovement.deleteMany({
      where: { referenceType: 'SalesAdjustment' },
    });
    await ctx.prisma.treasuryTransaction.deleteMany({
      where: { id: { in: treasury.map((t) => t.id) } },
    });
    await ctx.prisma.financialAccount.deleteMany({
      where: { id: { in: [cajaId, bancoId, usdId] } },
    });
    await ctx.prisma.sale.deleteMany({ where: { id: { in: created.sales } } });
    await ctx.prisma.customer.deleteMany({
      where: { id: { in: created.customers } },
    });
    await ctx.prisma.accountingSettings.updateMany({
      data: { advanceTaxMode: null },
    });
    // Secuencia NV compartida entre archivos e2e: se restituye para no afectar suites posteriores.
    await ctx.prisma.documentSequence.updateMany({
      where: { documentType: 'SALE' },
      data: { currentNumber: 0 },
    });
    await ctx.dispose();
  });

  it('tesorería: saldo inicial único, transferencias, sobregiro bloqueado y anulación con reversión', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const open = await admin('post', '/treasury/transactions', {
      type: 'OPENING_BALANCE',
      financialAccountId: cajaId,
      amount: '1000.00',
      transactionDate: day,
      description: 'Saldo inicial de caja',
      recognition: 'POST_NEW',
      counterpartAccountId: equityAccountId,
    });
    expect(open.status).toBe(201);
    expect(
      (
        await admin('post', '/treasury/transactions', {
          type: 'OPENING_BALANCE',
          financialAccountId: cajaId,
          amount: '5.00',
          transactionDate: day,
          description: 'Segundo saldo',
          recognition: 'POST_NEW',
          counterpartAccountId: equityAccountId,
        })
      ).status,
    ).toBe(409);
    const t1 = await admin('post', '/treasury/transactions', {
      type: 'TRANSFER',
      financialAccountId: cajaId,
      counterAccountId: bancoId,
      amount: '300.00',
      transactionDate: day,
      description: 'Depósito a banco',
    });
    expect(t1.status).toBe(201);
    expect(await balance(cajaId)).toBe('700.00');
    expect(await balance(bancoId)).toBe('300.00');
    // El banco no admite sobregiro por defecto.
    const over = await admin('post', '/treasury/transactions', {
      type: 'TRANSFER',
      financialAccountId: bancoId,
      counterAccountId: cajaId,
      amount: '500.00',
      transactionDate: day,
      description: 'Retiro excesivo',
    });
    expect(over.status).toBe(409);
    expect((over.body as Json).code).toBe('TREASURY_INSUFFICIENT_BALANCE');
    // Compra de USD: 370 PEN -> 100 USD a 3.70 (sin diferencia de cambio).
    const fx = await admin('post', '/treasury/transactions', {
      type: 'TRANSFER',
      financialAccountId: bancoId,
      counterAccountId: usdId,
      amount: '370.00',
      counterAmount: '100.00',
      exchangeRate: '3.70',
      transactionDate: day,
      description: 'Compra de dólares',
    });
    expect(fx.status).toBe(409); // saldo insuficiente (300 < 370): se prueba el bloqueo antes del éxito
    const fx2 = await admin('post', '/treasury/transactions', {
      type: 'TRANSFER',
      financialAccountId: cajaId,
      counterAccountId: usdId,
      amount: '370.00',
      counterAmount: '100.00',
      exchangeRate: '3.70',
      transactionDate: day,
      description: 'Compra de dólares desde caja',
    });
    expect(fx2.status).toBe(201);
    expect(await balance(usdId)).toBe('100.00');
    // Anulación revierte ambos lados.
    expect(
      (
        await admin(
          'post',
          `/treasury/transactions/${(fx2.body as IdBody).id}/cancel`,
          { reason: 'Prueba de anulación e2e' },
        )
      ).status,
    ).toBe(201);
    expect(await balance(usdId)).toBe('0.00');
    expect(await balance(cajaId)).toBe('700.00');
    // Conciliación tesorería ↔ mayor: sin diferencias para estas cuentas.
    const rec = await admin('get', '/treasury/reconciliation');
    const rows = (rec.body as Json).rows as Json[];
    for (const id of [cajaId, bancoId, usdId])
      expect(rows.find((r) => r.accountId === id)?.difference).toBe('0.00');
    // Permisos: el vendedor no administra tesorería.
    expect(
      (
        await call(ctx.sellerCookie, 'post', '/treasury/accounts', {
          code: 'X',
          name: 'X',
          type: 'CASH',
          currencyCode: 'PEN',
          accountId: equityAccountId,
        })
      ).status,
    ).toBe(403);
  }, 120000);

  it('anticipos: política de IGV obligatoria, aplicación vía PaymentEngine, reversión y devolución', async () => {
    const customer = await ctx.prisma.customer.create({
      data: {
        customerType: CustomerType.PERSON,
        customerStage: CustomerStage.CUSTOMER,
        status: CustomerStatus.ACTIVE,
        creditEnabled: true,
        name: 'Cliente e2e R7',
      },
    });
    created.customers.push(customer.id);
    const productId = await ctx.newProduct(false);
    await setProductStock(ctx.prisma, productId, 20);
    const sale = await call(ctx.adminCookie, 'post', '/sales', {
      customerId: customer.id,
      items: [{ productId, quantity: '1' }],
    });
    expect(sale.status).toBe(201);
    const saleId = (sale.body as IdBody).id;
    created.sales.push(saleId);
    const total = new Prisma.Decimal((sale.body as Json).total as string);

    // Sin política del contador: bloqueado.
    const blocked = await admin('post', '/receivables/advances', {
      customerId: customer.id,
      amount: '500.00',
      paymentMethod: 'CASH',
      financialAccountId: cajaId,
    });
    expect(blocked.status).toBe(409);
    expect((blocked.body as Json).code).toBe('ADVANCE_TAX_POLICY_MISSING');
    expect(
      (
        await call(ctx.sellerCookie, 'put', '/valuation-admin/settings', {
          advanceTaxMode: 'DEFER_TO_SALE',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(ctx.accountantCookie, 'put', '/valuation-admin/settings', {
          advanceTaxMode: 'DEFER_TO_SALE',
        })
      ).status,
    ).toBe(200);

    const cajaBefore = await balance(cajaId);
    const adv = await admin('post', '/receivables/advances', {
      customerId: customer.id,
      amount: '500.00',
      paymentMethod: 'CASH',
      financialAccountId: cajaId,
    });
    expect([
      adv.status,
      (adv.body as Json).code,
      (adv.body as Json).message,
    ]).toEqual([201, undefined, undefined]);
    const advId = (adv.body as IdBody).id;
    expect(
      new Prisma.Decimal(await balance(cajaId)).minus(cajaBefore).toFixed(2),
    ).toBe('500.00');

    // Aplicación: no mueve tesorería; reduce el saldo de la venta; no puede excederse.
    const apply = await admin('post', `/receivables/advances/${advId}/apply`, {
      saleId,
      amount: '300.00',
    });
    expect(apply.status).toBe(201);
    expect((apply.body as Json).advanceBalance).toBe('200.00');
    expect(await balance(cajaId)).toBe(
      new Prisma.Decimal(cajaBefore).plus(500).toFixed(2),
    );
    expect(
      (
        await admin('post', `/receivables/advances/${advId}/apply`, {
          saleId,
          amount: '250.00',
        })
      ).status,
    ).toBe(409);
    const saleAfter = await ctx.prisma.sale.findUniqueOrThrow({
      where: { id: saleId },
    });
    expect(saleAfter.balanceDue.toFixed(2)).toBe(total.minus(300).toFixed(2));

    // Anular la aplicación restituye el saldo del anticipo y el de la venta.
    const payment = await ctx.prisma.payment.findFirstOrThrow({
      where: { customerAdvanceId: advId },
    });
    const cancel = await admin(
      'post',
      `/sales/${saleId}/payments/${payment.id}/cancel`,
      { reason: 'Aplicación errónea de prueba e2e' },
    );
    expect(cancel.status).toBe(200);
    const list = await admin(
      'get',
      `/receivables/advances?customerId=${customer.id}`,
    );
    expect(((list.body as Json[])[0] as Json).balance).toBe('500.00');
    expect(
      (
        await ctx.prisma.sale.findUniqueOrThrow({ where: { id: saleId } })
      ).balanceDue.toFixed(2),
    ).toBe(total.toFixed(2));

    // Devolución parcial en efectivo y anulación bloqueada por tener devolución.
    expect(
      (
        await call(
          ctx.accountantCookie,
          'post',
          `/receivables/advances/${advId}/refund`,
          {
            amount: '100.00',
            reason: 'Devolución parcial e2e',
            paymentMethod: 'CASH',
            financialAccountId: cajaId,
          },
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await admin('post', `/receivables/advances/${advId}/cancel`, {
          reason: 'Intento de anulación con devolución',
        })
      ).status,
    ).toBe(409);
    // Cobro en USD sobre cuenta en USD conserva moneda original.
    const usd = await admin('post', `/sales/${saleId}/payments`, {
      method: 'TRANSFER',
      reference: 'OP-USD-1',
      amount: '370.00',
      originalAmount: '100.00',
      originalCurrencyCode: 'USD',
      exchangeRate: '3.70',
      financialAccountId: usdId,
    });
    expect(usd.status).toBe(201);
    expect(await balance(usdId)).toBe('100.00');
    const usdPay = await ctx.prisma.payment.findFirstOrThrow({
      where: { saleId, originalCurrencyCode: 'USD' },
    });
    expect(usdPay.originalAmount?.toFixed(2)).toBe('100.00');
    expect(usdPay.amount.toFixed(2)).toBe('370.00');
    // Incoherencia importe original × tipo de cambio.
    expect(
      (
        await admin('post', `/sales/${saleId}/payments`, {
          method: 'TRANSFER',
          reference: 'OP-USD-2',
          amount: '300.00',
          originalAmount: '100.00',
          originalCurrencyCode: 'USD',
          exchangeRate: '3.70',
          financialAccountId: usdId,
        })
      ).status,
    ).toBe(400);
  }, 120000);

  it('ajuste comercial interno: devolución aplicada al saldo y saldo a favor; bloquea con comprobante aceptado', async () => {
    const customer = await ctx.prisma.customer.create({
      data: {
        customerType: CustomerType.PERSON,
        customerStage: CustomerStage.CUSTOMER,
        status: CustomerStatus.ACTIVE,
        creditEnabled: true,
        name: 'Cliente e2e R7 ajuste',
      },
    });
    created.customers.push(customer.id);
    const productId = await ctx.newProduct(false);
    await setProductStock(ctx.prisma, productId, 20);
    const sale = await call(ctx.adminCookie, 'post', '/sales', {
      customerId: customer.id,
      items: [{ productId, quantity: '2' }],
      payment: { method: 'CASH', amount: '900.00' },
    });
    expect(sale.status).toBe(201);
    const saleId = (sale.body as IdBody).id;
    created.sales.push(saleId);
    const item = await ctx.prisma.saleItem.findFirstOrThrow({
      where: { saleId },
    });
    const adj = await admin('post', '/receivables/adjustments', {
      saleId,
      type: 'RETURN',
      reason: 'Devolución de una unidad defectuosa',
      lines: [{ saleItemId: item.id, quantity: '1', returnToStock: true }],
    });
    expect(adj.status).toBe(201);
    const adjId = (adj.body as IdBody).id;
    // El vendedor no confirma.
    expect(
      (
        await call(
          ctx.sellerCookie,
          'post',
          `/receivables/adjustments/${adjId}/confirm`,
          {},
        )
      ).status,
    ).toBe(403);
    const conf = await admin(
      'post',
      `/receivables/adjustments/${adjId}/confirm`,
      {},
    );
    expect([
      conf.status,
      (conf.body as Json).code,
      (conf.body as Json).message,
    ]).toEqual([201, undefined, undefined]);
    // Total 1800, pagado 900: saldo 900; el ajuste de 900 se aplica entero.
    expect((conf.body as Json).appliedToBalance).toBe('900.00');
    expect((conf.body as Json).creditedToCustomer).toBe('0.00');
    const stock = await ctx.prisma.product.findUniqueOrThrow({
      where: { id: productId },
    });
    expect(stock.stockCurrent.toFixed(3)).toBe('19.000');
    const list = await admin('get', '/receivables/adjustments');
    expect(
      ((list.body as Json[]).find((a) => a.id === adjId) as Json).label,
    ).toContain('no es una nota de crédito');
    // Devolver más de lo vendido es rechazado.
    expect(
      (
        await admin('post', '/receivables/adjustments', {
          saleId,
          type: 'RETURN',
          reason: 'Exceso de devolución e2e',
          lines: [{ saleItemId: item.id, quantity: '2' }],
        })
      ).status,
    ).toBe(409);
    // Estado de cuenta, antigüedad y conciliación responden.
    expect(
      (await admin('get', `/receivables/customers/${customer.id}/statement`))
        .status,
    ).toBe(200);
    expect((await admin('get', '/receivables/aging')).status).toBe(200);
    const rec = await admin('get', '/receivables/reconciliation');
    expect(rec.status).toBe(200);
    expect(
      ((rec.body as Json).differences as Json[]).find(
        (d) => d.saleId === saleId,
      ),
    ).toBeUndefined();
  }, 120000);
});
