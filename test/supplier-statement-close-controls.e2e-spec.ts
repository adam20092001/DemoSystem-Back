/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import {
  AccountType,
  CustomerStage,
  CustomerStatus,
  CustomerType,
  Prisma,
} from '@prisma/client';
import request from 'supertest';
import { businessToday } from '../src/common/date/business-date';
import { defaultSectionForType } from './helpers/accounting-history';
import { createR5Context, R5Context } from './helpers/r5-fixtures';
import { setProductStock } from './helpers/stock-fixtures';

interface Json {
  [key: string]: any;
}

/**
 * BUG-03 (estado de cuenta del proveedor), BUG-04 (conciliaciones al corte) y
 * BUG-06 (permisos del contador). HTTP real y PostgreSQL real (base
 * descartable). La historia se crea con las fechas contables que la API permite
 * elegir; las anulaciones y demás operaciones posteriores quedan con fecha de
 * hoy. Las comprobaciones de conciliación son por VARIACIÓN, para no depender
 * de datos de otras suites.
 */
describe('Estado de cuenta, conciliaciones al corte y permisos (e2e)', () => {
  let ctx: R5Context;

  const monthStart = (offset: number): string => {
    const [y, m] = businessToday().split('-').map(Number);
    return new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 10);
  };
  const monthEnd = (offset: number): string => {
    const [y, m] = businessToday().split('-').map(Number);
    return new Date(Date.UTC(y, m + offset, 0)).toISOString().slice(0, 10);
  };
  const day = (offset: number, d: number): string =>
    `${monthStart(offset).slice(0, 8)}${String(d).padStart(2, '0')}`;

  /** M3 = hace tres meses; CUT = último día de hace dos meses. */
  const END_M3 = monthEnd(-3);
  const CUT = monthEnd(-2);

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
  const ok = (res: request.Response, status: number): any => {
    expect([res.status, res.body?.message]).toEqual([
      status,
      status < 400 ? undefined : res.body?.message,
    ]);
    return res.body;
  };

  const ledger: Record<string, string> = {};
  async function account(type: AccountType, label: string): Promise<string> {
    const code = `R5S3${label}${Date.now() % 10000000}`.slice(0, 20);
    return ok(
      await admin('post', '/chart-of-accounts', {
        statementSection: defaultSectionForType(String(type)),
        code,
        name: `Cuenta e2e ${label}`,
        type,
        isPostable: true,
      }),
      201,
    ).id;
  }
  async function mapKey(key: string, type: AccountType, label: string) {
    const id = await account(type, label);
    ok(
      await admin('patch', `/chart-of-accounts/system-keys/${key}`, {
        reason: 'Fixture e2e',
        accountId: id,
      }),
      200,
    );
    ledger[key] = id;
  }

  const controls = async (asOf: string): Promise<Record<string, Json>> => {
    const body = ok(
      await admin('get', `/accounting-controls/summary?asOf=${asOf}`),
      200,
    );
    expect(body.asOf).toBe(asOf);
    return Object.fromEntries(
      (body.controls as Json[]).map(({ exceptions, ...c }) => {
        void exceptions;
        return [c.control, c];
      }),
    );
  };
  const delta = (a: Json, b: Json, field: string): string =>
    new Prisma.Decimal(a[field] ?? 0)
      .minus(new Prisma.Decimal(b[field] ?? 0))
      .toFixed(2);

  let supplierId: string;
  let customerId: string;
  let categoryId: string;
  let saleProductId: string;
  let baseCut: Record<string, Json>;
  let atCut: Record<string, Json>;
  let baseToday: Record<string, Json>;
  const ids = {} as Record<
    'pen' | 'usd' | 'voided' | 'payment' | 'bank' | 'bankUsd' | 'asset',
    string
  >;

  async function invoice(
    date: string,
    amount: string,
    over: Json = {},
    line: Json = {},
  ): Promise<string> {
    const created = await ctx.createInvoice(
      supplierId,
      { issueDate: date, accountingDate: date, ...over },
      { quantity: '1.000', unitCost: amount, ...line },
    );
    return (await ctx.confirm(created.id)).id;
  }
  const statement = async (query: string): Promise<Json> =>
    ok(
      await call(
        ctx.accountantCookie,
        'get',
        `/payables/suppliers/${supplierId}/statement?${query}`,
      ),
      200,
    );

  beforeAll(async () => {
    ctx = await createR5Context('s3');
    for (const [key, type, label] of [
      ['SUPPLIER_ADVANCES', AccountType.ASSET, 'SAD'],
      ['FIXED_ASSET_DISPOSAL_GAIN', AccountType.REVENUE, 'DGN'],
      ['FIXED_ASSET_DISPOSAL_LOSS', AccountType.EXPENSE, 'DLS'],
      ['PURCHASE_RETURNS_AND_DISCOUNTS', AccountType.REVENUE, 'DSC'],
      ['FX_UNREALIZED_GAIN', AccountType.REVENUE, 'UFG'],
      ['FX_UNREALIZED_LOSS', AccountType.EXPENSE, 'UFL'],
      ['FX_GAIN_REALIZED', AccountType.REVENUE, 'RFG'],
      ['FX_LOSS_REALIZED', AccountType.EXPENSE, 'RFL'],
      ['PURCHASE_FIXED_ASSET', AccountType.ASSET, 'FAS'],
      ['PURCHASE_IMPORT_COST_CLEARING', AccountType.ASSET, 'IMP'],
      ['CUSTOMER_ADVANCES', AccountType.LIABILITY, 'CAD'],
      ['SALES_RETURNS', AccountType.CONTRA_REVENUE, 'SRT'],
    ] as const)
      await mapKey(key, type, label);
    for (const offset of [-3, -2, -1, 0, 1]) {
      const [year, month] = monthStart(offset).split('-').map(Number);
      await ctx.prisma.accountingPeriod.upsert({
        where: { year_month: { year, month } },
        update: {},
        create: { year, month, status: 'OPEN' },
      });
    }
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

    const financial = async (code: string, currencyCode: string) =>
      ok(
        await admin('post', '/treasury/accounts', {
          code: `${code}${Date.now() % 10000000}`,
          name: `Banco e2e ${code}`,
          type: 'BANK',
          currencyCode,
          accountId: await account(AccountType.ASSET, code),
        }),
        201,
      ).id;
    ids.bank = await financial('S3PEN', 'PEN');
    ids.bankUsd = await financial('S3USD', 'USD');
    categoryId = ok(
      await admin('put', '/fixed-assets/categories', {
        code: `S3C${Date.now() % 100000}`,
        name: 'Equipos e2e',
        assetAccountId: ledger.PURCHASE_FIXED_ASSET,
        accumulatedAccountId: await account(AccountType.ASSET, 'ACU'),
        expenseAccountId: await account(AccountType.EXPENSE, 'DEP'),
      }),
      200,
    ).id;
    const equity = await account(AccountType.EQUITY, 'EQT');

    baseCut = await controls(CUT);
    baseToday = await controls(businessToday());

    // ------------------------------------------------ historia hasta el corte
    supplierId = await ctx.newSupplier();
    ids.pen = await invoice(day(-3, 5), '1000.00');
    ids.voided = await invoice(day(-3, 6), '500.00');
    ids.usd = await invoice(day(-3, 7), '100.00', {
      currencyCode: 'USD',
      exchangeRate: '3.70',
      exchangeRateDate: day(-3, 7),
    });
    // Tesorería: saldo inicial en PEN y en USD.
    for (const [financialAccountId, extra] of [
      [ids.bank, {}],
      [ids.bankUsd, { exchangeRate: '3.70' }],
    ] as const)
      ok(
        await admin('post', '/treasury/transactions', {
          type: 'OPENING_BALANCE',
          financialAccountId,
          amount: '2000.00',
          transactionDate: day(-3, 2),
          description: 'Saldo inicial e2e',
          recognition: 'POST_NEW',
          counterpartAccountId: equity,
          ...extra,
        }),
        201,
      );
    // Revaluación de fin de M-3 (se revierte el día 1 de M-2).
    const [y3, m3] = END_M3.split('-').map(Number);
    const period = await ctx.prisma.accountingPeriod.findUniqueOrThrow({
      where: { year_month: { year: y3, month: m3 } },
    });
    ok(
      await admin('put', '/fx/rates', {
        rateDate: END_M3,
        currencyCode: 'USD',
        rate: '3.80',
      }),
      200,
    );
    const run = ok(
      await admin('post', '/fx/revaluations', { periodId: period.id }),
      201,
    ).id;
    ok(await admin('post', `/fx/revaluations/${run}/reverse`, {}), 201);
    // Pagos de M-2: parcial en PEN y total en USD a un tipo de cambio distinto.
    ids.payment = ok(
      await admin('post', '/supplier-payments', {
        supplierId,
        paymentDate: day(-2, 10),
        amount: '400.00',
        method: 'CASH',
        allocations: [{ purchaseInvoiceId: ids.pen, amount: '400.00' }],
      }),
      201,
    ).id;
    ok(
      await admin('post', '/supplier-payments', {
        supplierId,
        paymentDate: day(-2, 11),
        amount: '100.00',
        method: 'CASH',
        currencyCode: 'USD',
        exchangeRate: '3.90',
        exchangeRateDate: day(-2, 11),
        allocations: [{ purchaseInvoiceId: ids.usd, amount: '100.00' }],
      }),
      201,
    );
    // Existencias: recepción de mercadería valorizada dentro del corte.
    const goods = await ctx.createInvoice(
      supplierId,
      { issueDate: day(-2, 12), accountingDate: day(-2, 12) },
      {
        productId: ctx.valuedProductId,
        quantity: '5.000',
        unitCost: '20.00',
      },
    );
    await ctx.confirm(goods.id);
    ok(
      await admin('post', `/purchase-invoices/${goods.id}/receipts`, {
        receivedDate: day(-2, 13),
        lines: [
          { purchaseInvoiceLineId: goods.lines[0].id, quantity: '5.000' },
        ],
      }),
      201,
    );
    // Costo de importación facturado.
    await invoice(
      day(-2, 14),
      '70.00',
      {},
      {
        productId: undefined,
        description: 'Flete e2e',
        acquisitionKind: 'SERVICE',
        purchasePurpose: 'IMPORT_COST',
      },
    );
    // Activo fijo comprado y depreciado en M-2.
    const assetInvoice = await ctx.createInvoice(
      supplierId,
      { issueDate: day(-2, 3), accountingDate: day(-2, 3) },
      {
        productId: undefined,
        description: 'Equipo e2e',
        purchasePurpose: 'FIXED_ASSET',
        quantity: '1.000',
        unitCost: '1200.00',
      },
    );
    await ctx.confirm(assetInvoice.id);
    ids.asset = ok(
      await admin('post', '/fixed-assets', {
        code: `S3A${Date.now() % 100000}`,
        name: 'Equipo e2e',
        categoryId,
        purchaseInvoiceLineId: assetInvoice.lines[0].id,
        acquisitionDate: day(-2, 3),
        inServiceDate: day(-2, 3),
        acquisitionCost: '1200.00',
        residualValue: '0.00',
        usefulLifeMonths: 12,
        method: 'STRAIGHT_LINE',
      }),
      201,
    ).id;
    ok(await admin('post', `/fixed-assets/${ids.asset}/activate`, {}), 201);
    const [y2, m2] = CUT.split('-').map(Number);
    const cutPeriod = await ctx.prisma.accountingPeriod.findUniqueOrThrow({
      where: { year_month: { year: y2, month: m2 } },
    });
    ok(
      await admin('post', '/fixed-assets/depreciation', {
        periodId: cutPeriod.id,
      }),
      201,
    );

    customerId = (
      await ctx.prisma.customer.create({
        data: {
          customerType: CustomerType.PERSON,
          customerStage: CustomerStage.CUSTOMER,
          status: CustomerStatus.ACTIVE,
          creditEnabled: true,
          name: 'Cliente e2e permisos',
        },
      })
    ).id;
    const productId = await ctx.newProduct(false);
    await setProductStock(ctx.prisma, productId, 10);
    saleProductId = productId;

    atCut = await controls(CUT);

    // ------------------------------------------------ operaciones POSTERIORES (hoy)
    ok(
      await admin('post', '/sales', {
        customerId,
        items: [{ productId: saleProductId, quantity: '1' }],
        payment: { method: 'CASH', amount: '300.00' },
      }),
      201,
    );
    ok(
      await admin('post', `/purchase-invoices/${ids.voided}/cancel`, {
        reason: 'Anulación posterior al corte',
      }),
      200,
    );
    ok(
      await admin('post', `/supplier-payments/${ids.payment}/cancel`, {
        reason: 'Anulación posterior al corte',
      }),
      200,
    );
    const advance = ok(
      await admin('post', '/payables/advances', {
        supplierId,
        amount: '300.00',
        paidAt: day(-2, 20),
        paymentMethod: 'CASH',
      }),
      201,
    ).id;
    ok(
      await admin('post', `/payables/advances/${advance}/apply`, {
        purchaseInvoiceId: ids.pen,
        amount: '100.00',
      }),
      201,
    );
    ok(
      await admin('post', '/payables/adjustments', {
        purchaseInvoiceId: ids.pen,
        amount: '50.00',
        reason: 'Descuento posterior al corte',
      }),
      201,
    );
    ok(
      await admin('post', '/treasury/transactions', {
        type: 'OTHER_INCOME',
        counterpartAccountId: await account(AccountType.REVENUE, 'OIN'),
        financialAccountId: ids.bank,
        amount: '15.00',
        transactionDate: businessToday(),
        description: 'Interés posterior al corte',
      }),
      201,
    );
    ok(
      await admin('post', `/fixed-assets/${ids.asset}/dispose`, {
        disposalDate: businessToday(),
        reason: 'Baja posterior al corte',
      }),
      201,
    );
  }, 300000);

  /** Retira lo creado aquí: la base de pruebas es compartida entre suites. */
  afterAll(async () => {
    const { prisma } = ctx;
    const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id);
    const mine = { supplierId };
    const sales = idsOf(
      await prisma.sale.findMany({ where: { customerId: customerId ?? '' } }),
    );
    const salesAdjustments = idsOf(
      await prisma.salesAdjustment.findMany({
        where: { saleId: { in: sales } },
      }),
    );
    const payments = idsOf(
      await prisma.payment.findMany({ where: { saleId: { in: sales } } }),
    );
    const customerAdvances = idsOf(
      await prisma.customerAdvance.findMany({
        where: { customerId: customerId ?? '' },
      }),
    );
    const supplierPayments = idsOf(
      await prisma.supplierPayment.findMany({ where: mine }),
    );
    const supplierAdvances = idsOf(
      await prisma.supplierAdvance.findMany({ where: mine }),
    );
    const assets = idsOf(
      await prisma.fixedAsset.findMany({ where: { id: ids.asset } }),
    );
    const runs = (
      await prisma.depreciationLine.findMany({
        where: { assetId: { in: assets } },
      })
    ).map((l) => l.runId);
    const revaluations = idsOf(
      await prisma.fxRevaluationRun.findMany({
        where: { valuationDate: new Date(`${END_M3}T00:00:00.000Z`) },
      }),
    );
    const accounts = [ids.bank, ids.bankUsd].filter(Boolean);
    const treasury = idsOf(
      await prisma.treasuryTransaction.findMany({
        where: { financialAccountId: { in: accounts } },
      }),
    );
    const sourceIds = [
      ...sales,
      ...salesAdjustments,
      ...payments,
      ...customerAdvances,
      ...supplierPayments,
      ...supplierAdvances,
      ...assets,
      ...runs,
      ...revaluations,
      ...treasury,
    ];

    await prisma.payment.deleteMany({ where: { id: { in: payments } } });
    await prisma.customerAdvance.deleteMany({
      where: { id: { in: customerAdvances } },
    });
    await prisma.salesAdjustmentLine.deleteMany({
      where: { adjustmentId: { in: salesAdjustments } },
    });
    await prisma.salesAdjustment.deleteMany({
      where: { id: { in: salesAdjustments } },
    });
    await prisma.sale.deleteMany({ where: { id: { in: sales } } });
    if (customerId)
      await prisma.customer.deleteMany({ where: { id: customerId } });

    await prisma.supplierPaymentAllocation.deleteMany({
      where: { supplierPaymentId: { in: supplierPayments } },
    });
    await prisma.supplierPayment.deleteMany({
      where: { id: { in: supplierPayments } },
    });
    await prisma.supplierAdvance.deleteMany({
      where: { id: { in: supplierAdvances } },
    });
    await prisma.purchaseAdjustment.deleteMany({
      where: { purchaseInvoice: mine },
    });

    await prisma.depreciationLine.deleteMany({
      where: { runId: { in: runs } },
    });
    await prisma.depreciationRun.deleteMany({ where: { id: { in: runs } } });
    await prisma.fixedAssetDisposal.deleteMany({
      where: { assetId: { in: assets } },
    });
    await prisma.fixedAsset.deleteMany({ where: { id: { in: assets } } });
    if (categoryId)
      await prisma.fixedAssetCategory.deleteMany({
        where: { id: categoryId },
      });
    await prisma.fxRevaluationLine.deleteMany({
      where: { runId: { in: revaluations } },
    });
    await prisma.fxRevaluationRun.deleteMany({
      where: { id: { in: revaluations } },
    });
    await prisma.exchangeRate.deleteMany({
      where: { rateDate: new Date(`${END_M3}T00:00:00.000Z`) },
    });

    const entries = idsOf(
      await prisma.accountingEntry.findMany({
        where: { sourceId: { in: sourceIds } },
      }),
    );
    await prisma.accountingEntryLine.deleteMany({
      where: { entryId: { in: entries } },
    });
    await prisma.accountingEntry.deleteMany({
      where: { id: { in: entries }, eventType: 'REVERSAL' },
    });
    await prisma.accountingEntry.deleteMany({
      where: { id: { in: entries } },
    });
    await prisma.treasuryTransaction.deleteMany({
      where: { id: { in: treasury } },
    });
    await prisma.financialAccount.deleteMany({
      where: { id: { in: accounts } },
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

  describe('BUG-04 conciliaciones al corte', () => {
    it('la historia del corte mueve auxiliar y mayor por igual en los seis controles', () => {
      for (const control of [
        'RECEIVABLES',
        'PAYABLES',
        'INVENTORY',
        'TREASURY',
        'FIXED_ASSETS',
        'IMPORT_COSTS',
      ]) {
        expect([control, atCut[control].status]).not.toEqual([
          control,
          'NOT_CONFIGURED',
        ]);
        // Existencias: las facturas de mercadería 1000 + 500 + 370 no se han
        // recibido; el mayor las tiene y la valorización no. Es diferencia real.
        expect([
          control,
          delta(atCut[control], baseCut[control], 'difference'),
        ]).toEqual([control, control === 'INVENTORY' ? '1870.00' : '0.00']);
      }
      expect(delta(atCut.FIXED_ASSETS, baseCut.FIXED_ASSETS, 'auxiliary')).toBe(
        '1100.00',
      );
      expect(delta(atCut.IMPORT_COSTS, baseCut.IMPORT_COSTS, 'auxiliary')).toBe(
        '70.00',
      );
      expect(delta(atCut.INVENTORY, baseCut.INVENTORY, 'auxiliary')).toBe(
        '100.00',
      );
      // 2000 PEN + 2000 USD x 3.70, menos los pagos a proveedor (sin cuenta financiera).
      expect(delta(atCut.TREASURY, baseCut.TREASURY, 'auxiliary')).toBe(
        '9400.00',
      );
    });

    it('lo registrado después del corte no altera la conciliación histórica', async () => {
      expect(await controls(CUT)).toEqual(atCut);
    });

    it('a hoy los controles incluyen lo posterior y siguen sin diferencias nuevas', async () => {
      const today = await controls(businessToday());
      // Existencias: tras anular la factura de 500 quedan 1370 sin recibir.
      for (const [control, expected] of [
        ['RECEIVABLES', '0.00'],
        ['PAYABLES', '0.00'],
        ['INVENTORY', '1370.00'],
        ['FIXED_ASSETS', '0.00'],
        ['IMPORT_COSTS', '0.00'],
        ['TREASURY', '0.00'],
      ])
        expect([
          control,
          delta(today[control], baseToday[control], 'difference'),
        ]).toEqual([control, expected]);
      expect(
        delta(today.FIXED_ASSETS, baseToday.FIXED_ASSETS, 'auxiliary'),
      ).toBe('0.00');
      expect(today.PAYABLES.auxiliary).not.toBe(atCut.PAYABLES.auxiliary);
      // Venta de 900 con cobro de 300, ambos posteriores al corte.
      expect(delta(today.RECEIVABLES, baseToday.RECEIVABLES, 'auxiliary')).toBe(
        '600.00',
      );
    });

    it('el libro de tesorería fecha cada movimiento por el día de Lima', async () => {
      const row = await ctx.prisma.treasuryTransaction.findFirstOrThrow({
        where: { financialAccountId: ids.bank, type: 'OTHER_INCOME' },
      });
      // Anulado a las 15:00 de Lima (20:00 UTC) del día 10: sigue siendo día 10.
      ok(
        await admin('post', `/treasury/transactions/${row.id}/cancel`, {
          reason: 'Anulación para verificar el día de Lima',
        }),
        201,
      );
      await ctx.prisma.treasuryTransaction.update({
        where: { id: row.id },
        data: { cancelledAt: new Date(`${day(-2, 10)}T20:00:00.000Z`) },
      });
      const [at9, at10] = [
        await controls(day(-2, 9)),
        await controls(day(-2, 10)),
      ];
      expect(delta(at10.TREASURY, at9.TREASURY, 'auxiliary')).toBe('-15.00');
      // Se restaura la fecha real (hoy) para no alterar las demás pruebas.
      await ctx.prisma.treasuryTransaction.update({
        where: { id: row.id },
        data: { cancelledAt: new Date() },
      });
    });

    it('la revaluación cuenta a fin de mes y deja de contar tras su reversión, sin diferencia falsa', async () => {
      const atRevaluation = await controls(END_M3);
      expect(atRevaluation.PAYABLES.note).toContain('10.00');
      expect(atRevaluation.TREASURY.note).toContain('200.00');
      expect(atCut.PAYABLES.note).toBe(baseCut.PAYABLES.note);
    });

    it('el checklist del periodo usa su último día; asOf inválido 400', async () => {
      const [year, month] = CUT.split('-').map(Number);
      const period = await ctx.prisma.accountingPeriod.findUniqueOrThrow({
        where: { year_month: { year, month } },
      });
      const checklist = ok(
        await admin('get', `/accounting/periods/${period.id}/close-checklist`),
        200,
      );
      const items = [...checklist.blockers, ...checklist.warnings].filter(
        (i: Json) => i.code.startsWith('CONTROL_DIFFERENCE_'),
      );
      for (const item of items as Json[]) {
        expect(item.details.asOf).toBe(CUT);
        expect(item.details.difference).toBe(
          atCut[item.details.control].difference,
        );
      }
      expect(
        (await admin('get', '/accounting-controls/summary?asOf=2026-02-30'))
          .status,
      ).toBe(400);
    });
  });

  describe('BUG-03 estado de cuenta del proveedor', () => {
    // Además de las tres facturas: mercadería 100, flete 70 y equipo 1200.
    const OTHERS = 1370;
    const money = (value: number): string => (value + 0).toFixed(2);

    it('cada corte refleja solo lo contabilizado hasta esa fecha', async () => {
      const m3 = await statement(`to=${END_M3}`);
      // 1000 + 500 + USD 100x3.70 + revaluación 10.
      expect(m3.closingBalance).toBe('1880.00');
      expect(m3.advances).toEqual([]);
      expect(m3.lines.map((l: Json) => l.kind)).toContain(
        'REVALUACIÓN CAMBIARIA',
      );
      const cut = await statement(`to=${CUT}`);
      // La factura USD queda saldada sin residuo aunque se pagó a 3.90.
      expect(cut.closingBalance).toBe(money(1000 - 400 + 500 + OTHERS));
      expect(
        cut.lines.find((l: Json) => l.fxDifference !== undefined),
      ).toMatchObject({ kind: 'PAGO', debit: '370.00', fxDifference: '20.00' });
      expect(cut.advances).toMatchObject([
        { balance: '300.00', status: 'CONFIRMED' },
      ]);
    });

    it('anulaciones y créditos posteriores aparecen como movimientos propios', async () => {
      const today = await statement('');
      expect(today.closingBalance).toBe(money(1000 - 100 - 50 + OTHERS));
      const kinds = today.lines.map((l: Json) => l.kind);
      expect(kinds).toEqual(
        expect.arrayContaining([
          'ANULACIÓN DE FACTURA',
          'ANULACIÓN DE PAGO',
          'ANTICIPO APLICADO',
          'AJUSTE DE COMPRA',
          'REVERSIÓN DE REVALUACIÓN',
        ]),
      );
      expect(today.advances).toMatchObject([{ balance: '200.00' }]);
    });

    it('saldo inicial + movimientos = saldo final; rango inválido 400', async () => {
      const range = await statement(`from=${monthStart(-2)}&to=${CUT}`);
      expect(range.openingBalance).toBe('1880.00');
      const net = range.lines.reduce(
        (sum: Prisma.Decimal, l: Json) => sum.plus(l.credit).minus(l.debit),
        new Prisma.Decimal(range.openingBalance),
      );
      expect(net.toFixed(2)).toBe(range.closingBalance);
      expect(
        (
          await admin(
            'get',
            `/payables/suppliers/${supplierId}/statement?from=${CUT}&to=${END_M3}`,
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await call(
            ctx.sellerCookie,
            'get',
            `/payables/suppliers/${supplierId}/statement`,
          )
        ).status,
      ).toBe(403);
    });
  });

  describe('BUG-06 permisos del contador', () => {
    let saleId: string;
    let itemId: string;
    let advanceId: string;
    const accountant = (m: 'post' | 'patch', p: string, b: Json = {}) =>
      call(ctx.accountantCookie, m, p, b);

    beforeAll(async () => {
      ok(
        await call(ctx.accountantCookie, 'put', '/valuation-admin/settings', {
          advanceTaxMode: 'DEFER_TO_SALE',
        }),
        200,
      );
      saleId = ok(
        await admin('post', '/sales', {
          customerId,
          items: [{ productId: saleProductId, quantity: '1' }],
        }),
        201,
      ).id;
      itemId = (
        await ctx.prisma.saleItem.findFirstOrThrow({ where: { saleId } })
      ).id;
      // Permiso existente que se conserva: el contador registra anticipos.
      advanceId = ok(
        await accountant('post', '/receivables/advances', {
          customerId,
          amount: '100.00',
          paymentMethod: 'CASH',
        }),
        201,
      ).id;
    });

    it('ACCOUNTANT recibe 403 sin efectos al aplicar, ajustar o definir vencimiento', async () => {
      const before = await ctx.prisma.auditLog.count();
      for (const res of [
        await accountant('post', `/receivables/advances/${advanceId}/apply`, {
          saleId,
          amount: '10.00',
        }),
        await accountant('post', '/receivables/adjustments', {
          saleId,
          type: 'PRICE_ADJUSTMENT',
          reason: 'Intento sin permiso de prueba',
          lines: [{ saleItemId: itemId, amount: '10.00' }],
        }),
        await accountant('patch', `/receivables/sales/${saleId}/due-date`, {
          paymentTermsDays: 15,
        }),
      ])
        expect(res.status).toBe(403);
      expect(await ctx.prisma.auditLog.count()).toBe(before);
      expect(await ctx.prisma.payment.count({ where: { saleId } })).toBe(0);
      expect(
        (await ctx.prisma.sale.findUniqueOrThrow({ where: { id: saleId } }))
          .dueDate,
      ).toBeNull();
    });

    it('ADMIN opera y el cambio de vencimiento queda auditado; el contador confirma el ajuste', async () => {
      ok(
        await admin('patch', `/receivables/sales/${saleId}/due-date`, {
          dueDate: '2030-01-10',
        }),
        200,
      );
      ok(
        await admin('patch', `/receivables/sales/${saleId}/due-date`, {
          dueDate: '2030-02-10',
        }),
        200,
      );
      const logs = await ctx.prisma.auditLog.findMany({
        where: { action: 'SALE_DUE_DATE_CHANGED', entityId: saleId },
        orderBy: { createdAt: 'asc' },
      });
      expect(logs.map((l) => l.metadata)).toMatchObject([
        { previousDueDate: null, dueDate: '2030-01-10' },
        { previousDueDate: '2030-01-10', dueDate: '2030-02-10' },
      ]);
      ok(
        await admin('post', `/receivables/advances/${advanceId}/apply`, {
          saleId,
          amount: '10.00',
        }),
        201,
      );
      const adjustment = ok(
        await admin('post', '/receivables/adjustments', {
          saleId,
          type: 'PRICE_ADJUSTMENT',
          reason: 'Descuento acordado de prueba',
          lines: [{ saleItemId: itemId, amount: '10.00' }],
        }),
        201,
      ).id;
      ok(
        await accountant(
          'post',
          `/receivables/adjustments/${adjustment}/confirm`,
        ),
        201,
      );
    });
  });
});
