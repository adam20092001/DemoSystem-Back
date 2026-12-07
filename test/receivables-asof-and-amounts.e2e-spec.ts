/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */
import {
  AccountType,
  CustomerStage,
  CustomerStatus,
  CustomerType,
  Prisma,
} from '@prisma/client';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { defaultSectionForType } from './helpers/accounting-history';
import { createR5Context, IdBody, R5Context } from './helpers/r5-fixtures';
import { setProductStock } from './helpers/stock-fixtures';

interface Json {
  [key: string]: any;
}

/**
 * BUG-01 (antigüedad y estado de cuenta históricos) y BUG-02 (importes de
 * saldos iniciales y extractos). HTTP real y PostgreSQL real (base
 * descartable). Los instantes de venta/cobro/anulación los genera el backend:
 * el fixture los retrocede directamente en la base para fijar la historia.
 */
describe('Cuentas por cobrar a fecha de corte e importes importados (e2e)', () => {
  let ctx: R5Context;
  const created = {
    customers: [] as string[],
    sales: [] as string[],
    accounts: [] as string[],
    ledgerAccounts: [] as string[],
    batches: [] as string[],
  };
  let productId: string;
  let customerId: string;
  let bankId: string;
  const sales = {} as Record<'plain' | 'credits' | 'cancelled', string>;
  let advanceId: string;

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
  const ok = (res: request.Response, status: number): Json => {
    expect([res.status, res.body]).toEqual([status, expect.anything()]);
    return res.body as Json;
  };
  const at = (iso: string): Date => new Date(iso);

  async function ledgerAccount(
    type: AccountType,
    label: string,
  ): Promise<{ id: string; code: string }> {
    const code = `R5BUG${label}${Date.now() % 10000000}`.slice(0, 20);
    const body = ok(
      await admin('post', '/chart-of-accounts', {
        statementSection: defaultSectionForType(String(type)),
        code,
        name: `Cuenta e2e ${label}`,
        type,
        isPostable: true,
      }),
      201,
    );
    created.ledgerAccounts.push(body.id as string);
    return { id: body.id as string, code };
  }

  async function newSale(cookie: string, customer: string): Promise<string> {
    const body = ok(
      await call(cookie, 'post', '/sales', {
        customerId: customer,
        items: [{ productId, quantity: '1' }],
      }),
      201,
    );
    created.sales.push(body.id as string);
    return body.id as string;
  }

  async function pay(saleId: string, amount: string): Promise<string> {
    return ok(
      await admin('post', `/sales/${saleId}/payments`, {
        method: 'CASH',
        amount,
      }),
      201,
    ).payment.id as string;
  }

  const aging = async (asOf: string, cookie?: string): Promise<Json> =>
    ok(
      await call(
        cookie ?? ctx.adminCookie,
        'get',
        `/receivables/aging?customerId=${customerId}&asOf=${asOf}`,
      ),
      200,
    );
  const balanceAt = async (asOf: string, saleId: string): Promise<unknown> =>
    ((await aging(asOf)).rows as Json[]).find((r) => r.saleId === saleId)
      ?.balanceDue;
  const statement = async (query: string): Promise<Json> =>
    ok(
      await admin(
        'get',
        `/receivables/customers/${customerId}/statement?${query}`,
      ),
      200,
    );

  beforeAll(async () => {
    ctx = await createR5Context('bug');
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
    for (const [key, type] of [
      ['CUSTOMER_ADVANCES', AccountType.LIABILITY],
      ['SALES_RETURNS', AccountType.CONTRA_REVENUE],
    ] as const) {
      const { id } = await ledgerAccount(type, key.slice(0, 3));
      ok(
        await admin('patch', `/chart-of-accounts/system-keys/${key}`, {
          reason: 'Fixture e2e',
          accountId: id,
        }),
        200,
      );
    }
    ok(
      await call(ctx.accountantCookie, 'put', '/valuation-admin/settings', {
        advanceTaxMode: 'DEFER_TO_SALE',
      }),
      200,
    );
    productId = await ctx.newProduct(false);
    await ctx.prisma.product.update({
      where: { id: productId },
      data: { salePrice: new Prisma.Decimal('1000.00') },
    });
    await setProductStock(ctx.prisma, productId, 50);
    const customer = await ctx.prisma.customer.create({
      data: {
        customerType: CustomerType.PERSON,
        customerStage: CustomerStage.CUSTOMER,
        status: CustomerStatus.ACTIVE,
        creditEnabled: true,
        name: 'Cliente e2e corte histórico',
      },
    });
    customerId = customer.id;
    created.customers.push(customerId);

    // --- Venta "plain": 1000, cobros de 100 y 200, anulación posterior del de 100.
    sales.plain = await newSale(ctx.adminCookie, customerId);
    const first = await pay(sales.plain, '100.00');
    const second = await pay(sales.plain, '200.00');
    ok(
      await admin('post', `/sales/${sales.plain}/payments/${first}/cancel`, {
        reason: 'Cobro registrado por error',
      }),
      200,
    );
    // Confirmada a las 00:00 de Lima del 1 de marzo.
    await ctx.prisma.sale.update({
      where: { id: sales.plain },
      data: { confirmedAt: at('2025-03-01T05:00:00.000Z') },
    });
    // 23:59:59.999 de Lima del 10 de marzo.
    await ctx.prisma.payment.update({
      where: { id: first },
      data: {
        paidAt: at('2025-03-11T04:59:59.999Z'),
        cancelledAt: at('2025-05-10T15:00:00.000Z'),
      },
    });
    await ctx.prisma.payment.update({
      where: { id: second },
      data: { paidAt: at('2025-04-10T15:00:00.000Z') },
    });

    // --- Venta "credits": anticipo aplicado y ajuste comercial luego anulado.
    sales.credits = await newSale(ctx.adminCookie, customerId);
    // 21:00 de Lima del 1 de marzo (2 de marzo en UTC).
    await ctx.prisma.sale.update({
      where: { id: sales.credits },
      data: { confirmedAt: at('2025-03-02T02:00:00.000Z') },
    });
    advanceId = ok(
      await admin('post', '/receivables/advances', {
        customerId,
        amount: '500.00',
        paymentMethod: 'CASH',
      }),
      201,
    ).id as string;
    await ctx.prisma.customerAdvance.update({
      where: { id: advanceId },
      data: { receivedAt: at('2025-03-05T00:00:00.000Z') },
    });
    ok(
      await admin('post', `/receivables/advances/${advanceId}/apply`, {
        saleId: sales.credits,
        amount: '150.00',
      }),
      201,
    );
    await ctx.prisma.payment.updateMany({
      where: { customerAdvanceId: advanceId },
      data: { paidAt: at('2025-03-15T15:00:00.000Z') },
    });
    const item = await ctx.prisma.saleItem.findFirstOrThrow({
      where: { saleId: sales.credits },
    });
    const adjustmentId = ok(
      await admin('post', '/receivables/adjustments', {
        saleId: sales.credits,
        type: 'PRICE_ADJUSTMENT',
        reason: 'Descuento posterior acordado',
        lines: [{ saleItemId: item.id, amount: '100.00' }],
      }),
      201,
    ).id as string;
    ok(
      await admin(
        'post',
        `/receivables/adjustments/${adjustmentId}/confirm`,
        {},
      ),
      201,
    );
    ok(
      await admin('post', `/receivables/adjustments/${adjustmentId}/cancel`, {
        reason: 'Ajuste aplicado por error',
      }),
      201,
    );
    await ctx.prisma.payment.updateMany({
      where: { salesAdjustmentId: adjustmentId },
      data: {
        paidAt: at('2025-04-15T15:00:00.000Z'),
        cancelledAt: at('2025-05-15T15:00:00.000Z'),
      },
    });

    // --- Venta "cancelled": con un cobro; se anula el 20 de abril.
    sales.cancelled = await newSale(ctx.adminCookie, customerId);
    await pay(sales.cancelled, '400.00');
    ok(
      await admin('post', `/sales/${sales.cancelled}/cancel`, {
        reason: 'Venta anulada por prueba',
      }),
      200,
    );
    await ctx.prisma.sale.update({
      where: { id: sales.cancelled },
      data: {
        confirmedAt: at('2025-03-03T15:00:00.000Z'),
        cancelledAt: at('2025-04-20T15:00:00.000Z'),
      },
    });
    await ctx.prisma.payment.updateMany({
      where: { saleId: sales.cancelled },
      data: {
        paidAt: at('2025-03-04T15:00:00.000Z'),
        cancelledAt: at('2025-04-20T15:00:00.000Z'),
      },
    });
  }, 240000);

  afterAll(async () => {
    const { prisma } = ctx;
    const adjustments = await prisma.salesAdjustment.findMany({
      where: { saleId: { in: created.sales } },
      select: { id: true },
    });
    const payments = await prisma.payment.findMany({
      where: { saleId: { in: created.sales } },
      select: { id: true },
    });
    const advances = await prisma.customerAdvance.findMany({
      where: { customerId: { in: created.customers } },
      select: { id: true },
    });
    const adjIds = adjustments.map((a) => a.id);
    const sourceIds = [
      ...created.sales,
      ...adjIds,
      ...payments.map((p) => p.id),
      ...advances.map((a) => a.id),
    ];
    await prisma.accountingEntryLine.deleteMany({
      where: { entry: { sourceId: { in: sourceIds } } },
    });
    await prisma.accountingEntry.deleteMany({
      where: { sourceId: { in: sourceIds }, eventType: 'REVERSAL' },
    });
    await prisma.accountingEntry.deleteMany({
      where: { sourceId: { in: sourceIds } },
    });
    await prisma.payment.deleteMany({
      where: { saleId: { in: created.sales } },
    });
    await prisma.customerAdvance.deleteMany({
      where: { id: { in: advances.map((a) => a.id) } },
    });
    await prisma.salesAdjustmentLine.deleteMany({
      where: { adjustmentId: { in: adjIds } },
    });
    await prisma.salesAdjustment.deleteMany({ where: { id: { in: adjIds } } });
    await prisma.sale.deleteMany({ where: { id: { in: created.sales } } });
    await prisma.customer.deleteMany({
      where: { id: { in: created.customers } },
    });
    await prisma.bankStatement.deleteMany({
      where: { financialAccountId: { in: created.accounts } },
    });
    await prisma.financialAccount.deleteMany({
      where: { id: { in: created.accounts } },
    });
    await prisma.accountImportBatch.deleteMany({
      where: { id: { in: created.batches } },
    });
    await prisma.accountingSettings.updateMany({
      data: { advanceTaxMode: null },
    });
    await prisma.documentSequence.updateMany({
      where: { documentType: 'SALE' },
      data: { currentNumber: 0 },
    });
    await ctx.dispose();
  });

  describe('BUG-01 antigüedad a fecha de corte', () => {
    it('un corte anterior a la confirmación no muestra nada', async () => {
      const body = await aging('2025-02-28');
      expect(body.rows).toEqual([]);
      expect(body.total).toBe('0.00');
    });

    it('cobros y anulaciones afectan el saldo solo desde su fecha de Lima', async () => {
      expect(await balanceAt('2025-03-01', sales.plain)).toBe('1000.00');
      expect(await balanceAt('2025-03-09', sales.plain)).toBe('1000.00');
      // Corte inclusivo: el cobro de las 23:59:59.999 cuenta ese mismo día.
      expect(await balanceAt('2025-03-10', sales.plain)).toBe('900.00');
      expect(await balanceAt('2025-03-31', sales.plain)).toBe('900.00');
      expect(await balanceAt('2025-04-30', sales.plain)).toBe('700.00');
      expect(await balanceAt('2025-05-09', sales.plain)).toBe('700.00');
      expect(await balanceAt('2025-05-10', sales.plain)).toBe('800.00');
    });

    it('anticipo aplicado y ajuste (y su anulación) cuentan una sola vez', async () => {
      expect(await balanceAt('2025-03-14', sales.credits)).toBe('1000.00');
      expect(await balanceAt('2025-03-31', sales.credits)).toBe('850.00');
      expect(await balanceAt('2025-04-30', sales.credits)).toBe('750.00');
      expect(await balanceAt('2025-05-31', sales.credits)).toBe('850.00');
    });

    it('una venta anulada después del corte sigue con su saldo anterior', async () => {
      expect(await balanceAt('2025-03-03', sales.cancelled)).toBe('1000.00');
      expect(await balanceAt('2025-04-19', sales.cancelled)).toBe('600.00');
      expect(await balanceAt('2025-04-20', sales.cancelled)).toBeUndefined();
    });

    it('sin vencimiento va a NO_DUE_DATE; el plazo parte del día de Lima; totales cuadran', async () => {
      const due = ok(
        await admin('patch', `/receivables/sales/${sales.credits}/due-date`, {
          paymentTermsDays: 30,
        }),
        200,
      );
      expect(due.dueDate).toBe('2025-03-31');
      // El mismo día de la venta (en Lima) es un vencimiento válido.
      ok(
        await admin('patch', `/receivables/sales/${sales.credits}/due-date`, {
          dueDate: '2025-03-01',
        }),
        200,
      );
      ok(
        await admin('patch', `/receivables/sales/${sales.credits}/due-date`, {
          dueDate: '2025-03-31',
        }),
        200,
      );
      const body = await aging('2025-05-15');
      const rows = body.rows as Json[];
      expect(rows.find((r) => r.saleId === sales.plain)).toMatchObject({
        dueDate: null,
        daysPastDue: null,
        hasDefinedDueDate: false,
        bucket: 'NO_DUE_DATE',
        balanceDue: '800.00',
      });
      expect(rows.find((r) => r.saleId === sales.credits)).toMatchObject({
        dueDate: '2025-03-31',
        daysPastDue: 45,
        bucket: 'D31_60',
        balanceDue: '850.00',
      });
      expect(body.totals).toEqual({
        NOT_DUE: '0.00',
        D1_30: '0.00',
        D31_60: '850.00',
        D61_90: '0.00',
        D90_PLUS: '0.00',
        NO_DUE_DATE: '800.00',
      });
      expect(body.total).toBe('1650.00');
    });

    it('fecha inválida 400; vendedor solo ve sus ventas; WAREHOUSE 403', async () => {
      expect(
        (await admin('get', '/receivables/aging?asOf=2025-02-30')).status,
      ).toBe(400);
      expect((await aging('2025-05-15', ctx.sellerCookie)).rows).toEqual([]);
      const own = await newSale(ctx.sellerCookie, customerId);
      const mine = await aging('2099-01-01', ctx.sellerCookie);
      expect((mine.rows as Json[]).map((r) => r.saleId)).toEqual([own]);
      expect(mine.total).toBe('1000.00');
      const seller = ok(
        await call(
          ctx.sellerCookie,
          'get',
          `/receivables/customers/${customerId}/statement`,
        ),
        200,
      );
      expect(seller.closingBalance).toBe('1000.00');
      expect(seller.lines).toHaveLength(1);
      expect(seller.advanceBalance).toBe('0.00');
      expect(
        (await call(ctx.warehouseCookie, 'get', '/receivables/aging')).status,
      ).toBe(403);
      // La venta del vendedor (de hoy) no existe en cortes históricos.
      expect((await aging('2025-05-15')).total).toBe('1650.00');
    });

    it('estado de cuenta: saldo inicial + movimientos = saldo final a `to`', async () => {
      const body = await statement('from=2025-03-05&to=2025-04-30');
      // Antes del 5/3: plain 1000 + credits 1000 + cancelled 1000 - 400.
      expect(body.openingBalance).toBe('2600.00');
      const net = (body.lines as Json[]).reduce(
        (sum, l) => sum.plus(l.debit).minus(l.credit),
        new Prisma.Decimal(body.openingBalance as string),
      );
      expect(net.toFixed(2)).toBe(body.closingBalance);
      expect(body.closingBalance).toBe((await aging('2025-04-30')).total);
      const lines = body.lines as Json[];
      expect(lines[0].date).toBe('2025-03-10');
      expect(lines[lines.length - 1].balance).toBe(body.closingBalance);
      expect(body.advanceBalance).toBe('350.00');
      expect((await statement('to=2025-03-04')).advanceBalance).toBe('0.00');
      expect((await statement('to=2025-03-10')).advanceBalance).toBe('500.00');
      const empty = await statement('from=2025-02-01&to=2025-02-28');
      expect(empty).toMatchObject({
        openingBalance: '0.00',
        closingBalance: '0.00',
        lines: [],
      });
      expect(
        (
          await admin(
            'get',
            `/receivables/customers/${customerId}/statement?from=2025-04-01&to=2025-03-01`,
          )
        ).status,
      ).toBe(400);
    });
  });

  describe('BUG-05 permisos de los reportes por rol', () => {
    const reports = (): string[] => [
      `/receivables/aging?customerId=${customerId}&asOf=2025-05-15`,
      `/receivables/customers/${customerId}/statement?to=2025-04-30`,
    ];

    it('ACCOUNTANT y MANAGEMENT ven lo mismo que ADMIN', async () => {
      for (const path of reports()) {
        const expected = ok(await admin('get', path), 200);
        for (const cookie of [ctx.accountantCookie, ctx.managementCookie])
          expect(ok(await call(cookie, 'get', path), 200)).toEqual(expected);
      }
      const aged = ok(
        await call(ctx.accountantCookie, 'get', reports()[0]),
        200,
      );
      expect(aged.total).toBe('1650.00');
      expect(aged.rows).toHaveLength(2);
    });

    it('SELLER conserva su alcance; PURCHASING y WAREHOUSE reciben 403', async () => {
      const aged = ok(await call(ctx.sellerCookie, 'get', reports()[0]), 200);
      expect(aged.rows).toEqual([]);
      const own = ok(await call(ctx.sellerCookie, 'get', reports()[1]), 200);
      expect(own.lines).toEqual([]);
      expect(own.closingBalance).toBe('0.00');
      for (const cookie of [ctx.purchasingCookie, ctx.warehouseCookie])
        for (const path of reports())
          expect((await call(cookie, 'get', path)).status).toBe(403);
    });
  });

  describe('BUG-02 saldos iniciales', () => {
    let debit: { code: string };
    let credit: { code: string };
    beforeAll(async () => {
      debit = await ledgerAccount(AccountType.ASSET, 'OPD');
      credit = await ledgerAccount(AccountType.EQUITY, 'OPC');
    });

    async function preview(rows: unknown[][]): Promise<Json> {
      const wb = new ExcelJS.Workbook();
      const sheet = wb.addWorksheet('Saldos iniciales');
      sheet.addRow(['Código de cuenta', 'Debe', 'Haber']);
      rows.forEach((r) => sheet.addRow(r));
      // Formato visual con coma: no debe influir en el valor leído.
      sheet.getCell('B2').numFmt = '#.##0,00';
      const res = await request(ctx.app.getHttpServer())
        .post('/api/v1/accounting/opening-balances/preview')
        .set('Cookie', ctx.accountantCookie)
        .field('ledgerStartDate', '2000-01-01')
        .attach(
          'file',
          Buffer.from(await wb.xlsx.writeBuffer()),
          'saldos.xlsx',
        );
      const body = ok(res, 200);
      if (body.batchId) created.batches.push(body.batchId as string);
      return body;
    }

    it('numérica 1.5 y texto "1.50" se importan como 1.50', async () => {
      const body = await preview([
        [debit.code, 1.5, null],
        [credit.code, null, '1.50'],
      ]);
      expect(body.valid).toBe(true);
      expect(body.totalDebit).toBe('1.50');
      expect(body.totalCredit).toBe('1.50');
    });

    it.each([
      ['1,50', 'INVALID_AMOUNT'],
      ['1,500.00', 'INVALID_AMOUNT'],
      [1.005, 'INVALID_AMOUNT'],
      [1e12, 'AMOUNT_OUT_OF_RANGE'],
      [{ formula: '1+1', result: 2 }, 'FORMULA_NOT_ALLOWED'],
      [{ error: '#REF!' }, 'CELL_ERROR'],
      [new Date('2026-01-01T00:00:00Z'), 'INVALID_AMOUNT'],
      [true, 'INVALID_AMOUNT'],
    ])(
      'rechaza %p con fila, columna y celda, aunque el resto cuadre',
      async (bad, code) => {
        const body = await preview([
          [debit.code, 10, null],
          [credit.code, null, 10],
          [debit.code, bad, null],
        ]);
        expect(body.valid).toBe(false);
        expect(body.batchId).toBeNull();
        expect(body.totalDebit).toBe(body.totalCredit);
        expect(body.errors).toContainEqual(
          expect.objectContaining({
            row: 4,
            field: 'Debe',
            cell: 'B4',
            code,
            received: expect.any(String),
          }),
        );
      },
    );

    it('un lote del lector anterior no puede confirmarse', async () => {
      const body = await preview([
        [debit.code, 25, null],
        [credit.code, null, 25],
      ]);
      const batch = await ctx.prisma.accountImportBatch.findUniqueOrThrow({
        where: { id: body.batchId as string },
      });
      const summary = { ...(batch.summary as Json) };
      expect(summary.parserVersion).toBe(2);
      delete summary.parserVersion;
      await ctx.prisma.accountImportBatch.update({
        where: { id: batch.id },
        data: { summary },
      });
      const res = await call(
        ctx.accountantCookie,
        'post',
        '/accounting/opening-balances/confirm',
        { batchId: batch.id },
      );
      expect(res.status).toBe(409);
      expect((res.body as Json).code).toBe('IMPORT_BATCH_EXPIRED');
    });

    it('la plantilla explica el formato de los importes', async () => {
      const res = await request(ctx.app.getHttpServer())
        .get('/api/v1/accounting/opening-balances/template')
        .set('Cookie', ctx.accountantCookie)
        .buffer(true)
        .parse((r, done) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => done(null, Buffer.concat(chunks)));
        });
      expect(res.status).toBe(200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(res.body as ExcelJS.Buffer);
      const text = wb
        .getWorksheet('Instrucciones')!
        .getColumn(1)
        .values.map((v) => (typeof v === 'string' ? v : ''))
        .join(' ');
      expect(text).toContain('punto decimal');
      expect(wb.worksheets[0].getColumn(2).numFmt).toBe('0.00');
    });
  });

  describe('Extractos bancarios', () => {
    const upload = (path: string, content: string) =>
      request(ctx.app.getHttpServer())
        .post(`/api/v1/treasury/accounts/${bankId}/${path}`)
        .set('Cookie', ctx.accountantCookie)
        .attach('file', Buffer.from(content, 'utf8'), 'extracto.csv');

    beforeAll(async () => {
      const ledger = await ledgerAccount(AccountType.ASSET, 'BNK');
      bankId = (
        ok(
          await admin('post', '/treasury/accounts', {
            code: `BUGBNK${Date.now() % 10000000}`,
            name: 'Banco e2e extractos',
            type: 'BANK',
            currencyCode: 'PEN',
            accountId: ledger.id,
          }),
          201,
        ) as IdBody
      ).id;
      created.accounts.push(bankId);
    });

    it('importa abonos y cargos, detecta duplicados y rechaza comas', async () => {
      const head = 'fecha,descripcion,referencia,monto\n';
      const bad = await upload(
        'statements/preview',
        `${head}2025-03-01,Abono,A,"1,50"`,
      );
      expect(bad.status).toBe(400);
      expect((bad.body as Json).message).toContain('celda D2');
      const good = `${head}2025-03-01,Abono,A,1500.50\n2025-03-02,Cargo,B,-25.40`;
      const preview = ok(await upload('statements/preview', good), 201);
      expect(preview).toMatchObject({ rowCount: 2 });
      ok(await upload('statements', good), 201);
      const duplicate = await upload('statements', good);
      expect(duplicate.status).toBe(409);
      expect((duplicate.body as Json).code).toBe('BANK_STATEMENT_DUPLICATE');
    });
  });
});
