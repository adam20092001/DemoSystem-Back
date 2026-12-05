/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */
import { AccountType, Prisma } from '@prisma/client';
import request from 'supertest';
import { defaultSectionForType } from './helpers/accounting-history';
import { createR5Context, IdBody, R5Context } from './helpers/r5-fixtures';

interface Json {
  [key: string]: any;
}

/**
 * R7 — cuentas por pagar integradas (anticipos, ajustes, cuotas, conciliación contra el mayor),
 * activos fijos (depreciación, baja), revaluación cambiaria y centro de conciliaciones.
 */
describe('R7 — pagos a proveedores, activos fijos, moneda y controles (e2e)', () => {
  let ctx: R5Context;
  const accountsCreated: string[] = [];
  let periodId: string;
  let year: number;
  let month: number;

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

  async function ledgerAccount(
    type: AccountType,
    label: string,
  ): Promise<string> {
    const code = `R5R7P${label}${Date.now() % 100000000}`.slice(0, 20);
    const res = await admin('post', '/chart-of-accounts', {
      statementSection: defaultSectionForType(String(type)),
      code,
      name: `Cuenta e2e R7 ${label}`,
      type,
      isPostable: true,
    });
    expect(res.status).toBe(201);
    accountsCreated.push((res.body as IdBody).id);
    return (res.body as IdBody).id;
  }
  async function mapKey(key: string, type: AccountType): Promise<void> {
    const id = await ledgerAccount(type, key.slice(0, 4));
    expect(
      (
        await admin('patch', `/chart-of-accounts/system-keys/${key}`, {
          reason: 'Fixture e2e R7',
          accountId: id,
        })
      ).status,
    ).toBe(200);
  }

  beforeAll(async () => {
    ctx = await createR5Context('r7p');
    await ctx.prisma.accountingSettings.updateMany({
      data: { materialityAmount: 0 },
    });
    for (const [k, t] of [
      ['SUPPLIER_ADVANCES', AccountType.ASSET],
      ['PURCHASE_RETURNS_AND_DISCOUNTS', AccountType.REVENUE],
      ['FX_UNREALIZED_GAIN', AccountType.REVENUE],
      ['FX_UNREALIZED_LOSS', AccountType.EXPENSE],
      ['FIXED_ASSET_DISPOSAL_GAIN', AccountType.REVENUE],
      ['FIXED_ASSET_DISPOSAL_LOSS', AccountType.EXPENSE],
    ] as const)
      await mapKey(k, t);
    const now = new Date();
    year = now.getUTCFullYear();
    month = now.getUTCMonth() + 1;
    let p = await ctx.prisma.accountingPeriod.findUnique({
      where: { year_month: { year, month } },
    });
    if (p === null)
      p = await ctx.prisma.accountingPeriod.create({
        data: { year, month, status: 'OPEN' },
      });
    periodId = p.id;
  }, 240000);

  afterAll(async () => {
    // Asiento manual de la prueba D-07: borrador, líneas y asiento (el borrador referencia al asiento).
    const drafts = await ctx.prisma.manualJournalDraft.findMany({
      where: { description: 'Ajuste manual sobre caja de prueba' },
      select: { id: true, postedEntryId: true },
    });
    const draftEntryIds = drafts.flatMap((d) =>
      d.postedEntryId ? [d.postedEntryId] : [],
    );
    await ctx.prisma.manualJournalDraftLine.deleteMany({
      where: { draftId: { in: drafts.map((d) => d.id) } },
    });
    await ctx.prisma.manualJournalDraft.deleteMany({
      where: { id: { in: drafts.map((d) => d.id) } },
    });
    await ctx.prisma.accountingEntryLine.deleteMany({
      where: { entryId: { in: draftEntryIds } },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { id: { in: draftEntryIds } },
    });
    await ctx.prisma.depreciationLine.deleteMany();
    await ctx.prisma.depreciationRun.deleteMany();
    await ctx.prisma.fixedAssetDisposal.deleteMany();
    await ctx.prisma.fixedAsset.deleteMany();
    await ctx.prisma.fixedAssetCategory.deleteMany();
    await ctx.prisma.fxRevaluationLine.deleteMany();
    await ctx.prisma.fxRevaluationRun.deleteMany();
    await ctx.prisma.exchangeRate.deleteMany();
    await ctx.prisma.controlException.deleteMany();
    const advances = await ctx.prisma.supplierAdvance.findMany({
      select: { id: true },
    });
    const refunds = await ctx.prisma.supplierAdvanceRefund.findMany({
      select: { id: true },
    });
    const payments = await ctx.prisma.supplierPayment.findMany({
      select: { id: true },
    });
    await ctx.prisma.supplierPaymentAllocation.deleteMany();
    const entryIds = (
      await ctx.prisma.accountingEntry.findMany({
        where: {
          sourceId: {
            in: [...advances, ...refunds, ...payments].map((x) => x.id),
          },
        },
        select: { id: true },
      })
    ).map((e) => e.id);
    await ctx.prisma.supplierPayment.deleteMany();
    await ctx.prisma.accountingEntryLine.deleteMany({
      where: { entryId: { in: entryIds } },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { id: { in: entryIds }, eventType: 'REVERSAL' },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { id: { in: entryIds } },
    });
    await ctx.prisma.supplierAdvanceRefund.deleteMany();
    await ctx.prisma.supplierAdvance.deleteMany();
    await ctx.prisma.purchaseAdjustment.deleteMany();
    await ctx.prisma.purchaseInstallment.deleteMany();
    const usd = await ctx.prisma.financialAccount.findMany({
      where: { code: { startsWith: 'R7PUSD' } },
      select: { id: true },
    });
    const tx = await ctx.prisma.treasuryTransaction.findMany({
      where: { financialAccountId: { in: usd.map((a) => a.id) } },
      select: { id: true },
    });
    const tEntries = (
      await ctx.prisma.accountingEntry.findMany({
        where: { sourceId: { in: tx.map((t) => t.id) } },
        select: { id: true },
      })
    ).map((e) => e.id);
    await ctx.prisma.accountingEntryLine.deleteMany({
      where: { entryId: { in: tEntries } },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { id: { in: tEntries }, eventType: 'REVERSAL' },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { id: { in: tEntries } },
    });
    await ctx.prisma.treasuryTransaction.deleteMany({
      where: { id: { in: tx.map((t) => t.id) } },
    });
    await ctx.prisma.financialAccount.deleteMany({
      where: { id: { in: usd.map((a) => a.id) } },
    });
    await ctx.dispose();
  });

  it('anticipos y ajustes a proveedor: se aplican sobre la factura, cuotas y conciliación contra el mayor', async () => {
    const supplierId = await ctx.newSupplier();
    let invoice = await ctx.createInvoice(
      supplierId,
      {},
      { quantity: '10.000', unitCost: '100.00' },
    );
    invoice = await ctx.confirm(invoice.id);
    const adv = await call(ctx.purchasingCookie, 'post', '/payables/advances', {
      supplierId,
      amount: '300.00',
      paymentMethod: 'CASH',
    });
    expect([adv.status, (adv.body as Json).message]).toEqual([201, undefined]);
    const advId = (adv.body as IdBody).id;
    // Se aplica parte; no se puede exceder el saldo del anticipo.
    const ap = await call(
      ctx.purchasingCookie,
      'post',
      `/payables/advances/${advId}/apply`,
      { purchaseInvoiceId: invoice.id, amount: '200.00' },
    );
    expect([ap.status, (ap.body as Json).message]).toEqual([201, undefined]);
    expect((ap.body as Json).advanceBalance).toBe('100.00');
    expect(
      (
        await call(
          ctx.purchasingCookie,
          'post',
          `/payables/advances/${advId}/apply`,
          { purchaseInvoiceId: invoice.id, amount: '150.00' },
        )
      ).status,
    ).toBe(409);
    // Descuento recibido: reduce la deuda; no puede exceder el saldo.
    const adj = await call(
      ctx.purchasingCookie,
      'post',
      '/payables/adjustments',
      {
        purchaseInvoiceId: invoice.id,
        amount: '50.00',
        reason: 'Descuento por pronto pago acordado',
      },
    );
    expect([adj.status, (adj.body as Json).message]).toEqual([201, undefined]);
    expect(
      (
        await call(ctx.purchasingCookie, 'post', '/payables/adjustments', {
          purchaseInvoiceId: invoice.id,
          amount: '5000.00',
          reason: 'Descuento imposible de prueba',
        })
      ).status,
    ).toBe(409);
    // Cuotas: deben sumar el total.
    expect(
      (
        await call(
          ctx.purchasingCookie,
          'put',
          `/payables/invoices/${invoice.id}/installments`,
          { installments: [{ dueDate: '2030-01-10', amount: '500.00' }] },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await call(
          ctx.purchasingCookie,
          'put',
          `/payables/invoices/${invoice.id}/installments`,
          {
            installments: [
              { dueDate: '2030-01-10', amount: '600.00' },
              { dueDate: '2030-02-10', amount: '400.00' },
            ],
          },
        )
      ).status,
    ).toBe(200);
    const inst = (
      await call(
        ctx.purchasingCookie,
        'get',
        `/payables/invoices/${invoice.id}/installments`,
      )
    ).body as Json[];
    expect(inst[0].paid).toBe('250.00'); // 200 anticipo + 50 ajuste, aplicados a la cuota más antigua
    // Anular el ajuste restituye la deuda; el anticipo con aplicaciones no se anula.
    expect(
      (
        await call(
          ctx.purchasingCookie,
          'post',
          `/payables/advances/${advId}/cancel`,
          { reason: 'Intento de anular con aplicaciones' },
        )
      ).status,
    ).toBe(409);
    const adjId = (adj.body as IdBody).id;
    expect(
      (
        await call(
          ctx.purchasingCookie,
          'post',
          `/payables/adjustments/${adjId}/cancel`,
          { reason: 'Corrección del descuento de prueba' },
        )
      ).status,
    ).toBe(201);
    // Pago inmediato del saldo restante (800).
    const pay = await call(
      ctx.purchasingCookie,
      'post',
      `/payables/invoices/${invoice.id}/pay-immediately`,
      { method: 'CASH' },
    );
    expect([pay.status, (pay.body as Json).message]).toEqual([201, undefined]);
    // Estado de cuenta y conciliación real contra el mayor.
    expect(
      (
        await call(
          ctx.purchasingCookie,
          'get',
          `/payables/suppliers/${supplierId}/statement`,
        )
      ).status,
    ).toBe(200);
    const rec = await call(
      ctx.accountantCookie,
      'get',
      '/payables/ledger-reconciliation',
    );
    expect(rec.status).toBe(200);
    expect((rec.body as Json).configured).toBe(true);
    // El vendedor y el almacén no acceden.
    expect(
      (await call(ctx.sellerCookie, 'get', '/payables/advances')).status,
    ).toBe(403);
    expect(
      (
        await call(
          ctx.warehouseCookie,
          'get',
          '/payables/ledger-reconciliation',
        )
      ).status,
    ).toBe(403);
  }, 180000);

  it('activos fijos: depreciación idempotente por periodo, reversión y baja con resultado', async () => {
    const cat = await admin('put', '/fixed-assets/categories', {
      code: `R7C${Date.now() % 100000}`,
      name: 'Maquinaria e2e',
      assetAccountId: await ledgerAccount(AccountType.ASSET, 'ACT'),
      accumulatedAccountId: await ledgerAccount(AccountType.ASSET, 'ACU'),
      expenseAccountId: await ledgerAccount(AccountType.EXPENSE, 'GAS'),
    });
    expect(cat.status).toBe(200);
    const categoryId = (cat.body as IdBody).id;
    const day = new Date(Date.UTC(year, month - 1, 1))
      .toISOString()
      .slice(0, 10);
    const asset = await admin('post', '/fixed-assets', {
      code: `R7A${Date.now() % 100000}`,
      name: 'Torno e2e',
      categoryId,
      acquisitionDate: day,
      inServiceDate: day,
      acquisitionCost: '1200.00',
      residualValue: '0.00',
      usefulLifeMonths: 12,
      method: 'STRAIGHT_LINE',
    });
    expect(asset.status).toBe(201);
    const assetId = (asset.body as IdBody).id;
    // Sin activar no deprecia.
    expect(
      (
        (
          await admin(
            'get',
            `/fixed-assets/depreciation/preview?periodId=${periodId}`,
          )
        ).body as Json
      ).total,
    ).toBe('0.00');
    expect(
      (await admin('post', `/fixed-assets/${assetId}/activate`, {})).status,
    ).toBe(201);
    const prev = await admin(
      'get',
      `/fixed-assets/depreciation/preview?periodId=${periodId}`,
    );
    expect((prev.body as Json).total).toBe('100.00');
    const run = await admin('post', '/fixed-assets/depreciation', { periodId });
    expect(run.status).toBe(201);
    expect(
      (await admin('post', '/fixed-assets/depreciation', { periodId })).status,
    ).toBe(409);
    expect(
      (
        await ctx.prisma.fixedAsset.findUniqueOrThrow({
          where: { id: assetId },
        })
      ).accumulatedDepreciation.toFixed(2),
    ).toBe('100.00');
    // Baja: valor neto 1100, sin precio -> pérdida 1100.
    const disp = await admin('post', `/fixed-assets/${assetId}/dispose`, {
      disposalDate: day,
      reason: 'Baja por obsolescencia de prueba',
    });
    expect(disp.status).toBe(201);
    expect((disp.body as Json).gainLoss).toBe('-1100.00');
    expect(
      (
        await admin('post', `/fixed-assets/${assetId}/dispose`, {
          disposalDate: day,
          reason: 'Doble baja de prueba',
        })
      ).status,
    ).toBe(409);
    expect((await call(ctx.sellerCookie, 'get', '/fixed-assets')).status).toBe(
      403,
    );
    const rec = await admin('get', '/fixed-assets/reconciliation');
    expect(rec.status).toBe(200);
  }, 120000);

  it('moneda extranjera: revaluación no realizada con reversión obligatoria y tipo de cambio inmutable', async () => {
    const accountId = await ledgerAccount(AccountType.ASSET, 'USD');
    const fa = await admin('post', '/treasury/accounts', {
      code: `R7PUSD${Date.now() % 100000}`,
      name: 'Banco USD e2e',
      type: 'BANK',
      currencyCode: 'USD',
      accountId,
    });
    expect(fa.status).toBe(201);
    const equity = await ledgerAccount(AccountType.EQUITY, 'PAT');
    const day = new Date().toISOString().slice(0, 10);
    expect(
      (
        await admin('post', '/treasury/transactions', {
          type: 'OPENING_BALANCE',
          financialAccountId: (fa.body as IdBody).id,
          amount: '100.00',
          exchangeRate: '3.70',
          transactionDate: day,
          description: 'Saldo inicial USD',
          recognition: 'POST_NEW',
          counterpartAccountId: equity,
        })
      ).status,
    ).toBe(201);
    const lastDay = new Date(Date.UTC(year, month, 0))
      .toISOString()
      .slice(0, 10);
    // Sin tipo de cambio de cierre no se puede registrar.
    const missing = await admin('post', '/fx/revaluations', { periodId });
    expect(missing.status).toBe(409);
    expect(
      (
        await call(ctx.sellerCookie, 'put', '/fx/rates', {
          rateDate: lastDay,
          currencyCode: 'USD',
          rate: '3.80',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await admin('put', '/fx/rates', {
          rateDate: lastDay,
          currencyCode: 'USD',
          rate: '3.80',
        })
      ).status,
    ).toBe(200);
    const pre = await admin(
      'get',
      `/fx/revaluations/preview?periodId=${periodId}`,
    );
    const line = ((pre.body as Json).lines as Json[]).find((l) =>
      String(l.label).includes('Banco USD e2e'),
    );
    expect(line?.difference).toBe('10.00');
    const post = await admin('post', '/fx/revaluations', { periodId });
    expect([post.status, (post.body as Json).message]).toEqual([
      201,
      undefined,
    ]);
    // Una segunda revaluación exige revertir la anterior; el tipo de cambio usado queda inmutable.
    expect((await admin('post', '/fx/revaluations', { periodId })).status).toBe(
      409,
    );
    expect(
      (
        await admin('put', '/fx/rates', {
          rateDate: lastDay,
          currencyCode: 'USD',
          rate: '3.90',
        })
      ).status,
    ).toBe(409);
    // Reversión el primer día del periodo siguiente (el periodo debe existir).
    const ny = month === 12 ? year + 1 : year;
    const nm = month === 12 ? 1 : month + 1;
    const next = await ctx.prisma.accountingPeriod.findUnique({
      where: { year_month: { year: ny, month: nm } },
    });
    if (next === null)
      await ctx.prisma.accountingPeriod.create({
        data: { year: ny, month: nm, status: 'OPEN' },
      });
    const rev = await admin(
      'post',
      `/fx/revaluations/${(post.body as IdBody).id}/reverse`,
      {},
    );
    expect([rev.status, (rev.body as Json).message]).toEqual([201, undefined]);
    expect(
      (
        await admin(
          'post',
          `/fx/revaluations/${(post.body as IdBody).id}/reverse`,
          {},
        )
      ).status,
    ).toBe(409);
    expect((await admin('get', '/fx/balances')).status).toBe(200);
  }, 120000);

  it('centro de conciliaciones y excepciones: lectura por rol, excepción solo si no es material', async () => {
    const sum = await call(
      ctx.managementCookie,
      'get',
      '/accounting-controls/summary',
    );
    expect(sum.status).toBe(200);
    expect(
      ((sum.body as Json).controls as Json[]).map((c) => c.control).sort(),
    ).toEqual([
      'FIXED_ASSETS',
      'IMPORT_COSTS',
      'INVENTORY',
      'PAYABLES',
      'RECEIVABLES',
      'TREASURY',
    ]);
    expect(
      (await call(ctx.sellerCookie, 'get', '/accounting-controls/summary'))
        .status,
    ).toBe(403);
    // MANAGEMENT lee pero no escribe.
    expect(
      (
        await call(
          ctx.managementCookie,
          'post',
          '/accounting-controls/exceptions',
          {
            control: 'TREASURY',
            periodKey: '2026-12',
            category: 'ROUNDING',
            reason: 'x'.repeat(40),
          },
        )
      ).status,
    ).toBe(403);
    // Con materialidad 0 una diferencia nunca puede justificarse con un motivo; sin diferencia no hay nada que justificar.
    const res = await admin('post', '/accounting-controls/exceptions', {
      control: 'TREASURY',
      periodKey: '2026-12',
      category: 'ROUNDING',
      reason: 'Motivo suficientemente detallado de prueba para la excepción',
    });
    expect(res.status).toBe(409);
    expect([
      'CONTROL_NO_DIFFERENCE',
      'EXCEPTION_NOT_ALLOWED_MATERIAL',
      'CONTROL_NOT_CONFIGURED',
    ]).toContain((res.body as Json).code);
    // D-07: asiento manual sobre cuenta de control exige motivo reforzado y queda marcado.
    const control = await ctx.prisma.account.findFirstOrThrow({
      where: { systemKey: 'CASH' },
    });
    const expense = await ledgerAccount(AccountType.EXPENSE, 'MAN');
    const day = new Date().toISOString().slice(0, 10);
    const draft = await call(
      ctx.accountantCookie,
      'post',
      '/accounting/manual-entries',
      {
        accountingDate: day,
        description: 'Ajuste manual sobre caja de prueba',
        lines: [
          { accountId: expense, debitAmount: '10.00', creditAmount: '0.00' },
          { accountId: control.id, debitAmount: '0.00', creditAmount: '10.00' },
        ],
      },
    );
    expect(draft.status).toBe(201);
    const noReason = await call(
      ctx.accountantCookie,
      'post',
      `/accounting/manual-entries/${(draft.body as IdBody).id}/post`,
      {},
    );
    expect(noReason.status).toBe(409);
    expect((noReason.body as Json).code).toBe(
      'CONTROL_ACCOUNT_REASON_REQUIRED',
    );
    const ok = await call(
      ctx.accountantCookie,
      'post',
      `/accounting/manual-entries/${(draft.body as IdBody).id}/post`,
      {
        controlAccountReason:
          'Regularización documentada de la diferencia de caja del mes',
      },
    );
    expect(ok.status).toBe(200);
    const entry = await ctx.prisma.accountingEntry.findFirstOrThrow({
      where: { sourceId: (draft.body as IdBody).id, eventType: 'ORIGINAL' },
    });
    expect(entry.touchesControlAccount).toBe(true);
    void Prisma;
  }, 120000);
});
