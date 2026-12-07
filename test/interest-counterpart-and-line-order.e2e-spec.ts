/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */
import { AccountingSystemKey, AccountType } from '@prisma/client';
import request from 'supertest';
import { businessToday } from '../src/common/date/business-date';
import { defaultSectionForType } from './helpers/accounting-history';
import { createR5Context, R5Context } from './helpers/r5-fixtures';

interface Json {
  [key: string]: any;
}

/**
 * BUG-07 (contrapartida de intereses bancarios) y BUG-08 (orden de captura de
 * las líneas de compra). HTTP real y PostgreSQL real (base descartable).
 */
describe('Intereses bancarios y orden de líneas de compra (e2e)', () => {
  let ctx: R5Context;
  let bankId: string;
  let interestAccountId: string;
  let otherAccountId: string;
  let previousMapping: string | null = null;

  const call = (
    method: 'get' | 'post' | 'patch',
    path: string,
    body?: Json,
    cookie = ctx.adminCookie,
  ) => {
    const req = request(ctx.app.getHttpServer())
      [method](`/api/v1${path}`)
      .set('Cookie', cookie);
    return body === undefined ? req : req.send(body);
  };
  const ok = (res: request.Response, status: number): any => {
    expect([res.status, status < 400 ? res.body?.message : undefined]).toEqual([
      status,
      undefined,
    ]);
    return res.body;
  };

  async function account(type: AccountType, label: string): Promise<string> {
    const code = `R5BUGL${label}${Date.now() % 10000000}`.slice(0, 20);
    return ok(
      await call('post', '/chart-of-accounts', {
        statementSection: defaultSectionForType(String(type)),
        code,
        name: `Cuenta e2e ${label}`,
        type,
        isPostable: true,
      }),
      201,
    ).id;
  }

  beforeAll(async () => {
    ctx = await createR5Context('bugl');
    const key = AccountingSystemKey.BANK_INTEREST_INCOME;
    const mapped = await ctx.prisma.account.findFirst({
      where: { systemKey: key },
    });
    previousMapping = mapped?.id ?? null;
    if (previousMapping !== null)
      await ctx.prisma.account.update({
        where: { id: previousMapping },
        data: { systemKey: null },
      });
    interestAccountId = await account(AccountType.REVENUE, 'INT');
    otherAccountId = await account(AccountType.REVENUE, 'OTR');
    bankId = ok(
      await call('post', '/treasury/accounts', {
        code: `BUGL${Date.now() % 10000000}`,
        name: 'Banco e2e intereses',
        type: 'BANK',
        currencyCode: 'PEN',
        accountId: await account(AccountType.ASSET, 'BNK'),
      }),
      201,
    ).id;
  }, 240000);

  afterAll(async () => {
    const treasury = (
      await ctx.prisma.treasuryTransaction.findMany({
        where: { financialAccountId: bankId },
      })
    ).map((t) => t.id);
    const entries = (
      await ctx.prisma.accountingEntry.findMany({
        where: { sourceId: { in: treasury } },
      })
    ).map((e) => e.id);
    await ctx.prisma.accountingEntryLine.deleteMany({
      where: { entryId: { in: entries } },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { id: { in: entries }, eventType: 'REVERSAL' },
    });
    await ctx.prisma.accountingEntry.deleteMany({
      where: { id: { in: entries } },
    });
    await ctx.prisma.treasuryTransaction.deleteMany({
      where: { id: { in: treasury } },
    });
    await ctx.prisma.financialAccount.deleteMany({ where: { id: bankId } });
    await ctx.prisma.account.updateMany({
      where: { id: interestAccountId },
      data: { systemKey: null },
    });
    if (previousMapping !== null)
      await ctx.prisma.account.update({
        where: { id: previousMapping },
        data: { systemKey: AccountingSystemKey.BANK_INTEREST_INCOME },
      });
    await ctx.dispose();
  });

  describe('BUG-07 intereses bancarios', () => {
    const interest = (extra: Json = {}) =>
      call('post', '/treasury/transactions', {
        type: 'BANK_INTEREST_INCOME',
        financialAccountId: bankId,
        amount: '15.00',
        transactionDate: businessToday(),
        description: 'Interés ganado e2e',
        ...extra,
      });
    const count = () =>
      ctx.prisma.treasuryTransaction.count({
        where: { financialAccountId: bankId },
      });

    it('sin cuenta configurada responde 409 y no registra nada', async () => {
      for (const extra of [{}, { counterpartAccountId: otherAccountId }]) {
        const res = await interest(extra);
        expect([res.status, res.body.code]).toEqual([
          409,
          'ACCOUNTING_MAPPING_MISSING',
        ]);
      }
      expect(await count()).toBe(0);
    });

    it('usa la cuenta configurada, rechaza otra con 400 y se puede anular', async () => {
      ok(
        await call(
          'patch',
          '/chart-of-accounts/system-keys/BANK_INTEREST_INCOME',
          { reason: 'Fixture e2e', accountId: interestAccountId },
        ),
        200,
      );
      const wrong = await interest({ counterpartAccountId: otherAccountId });
      expect(wrong.status).toBe(400);
      expect(wrong.body.message).toContain('BANK_INTEREST_INCOME');
      expect(await count()).toBe(0);

      const id = ok(await interest(), 201).id;
      ok(await interest({ counterpartAccountId: interestAccountId }), 201);
      const rows = await ctx.prisma.treasuryTransaction.findMany({
        where: { financialAccountId: bankId },
      });
      expect(rows.map((r) => r.counterpartAccountId)).toEqual([
        interestAccountId,
        interestAccountId,
      ]);
      const credit = await ctx.prisma.accountingEntryLine.findFirstOrThrow({
        where: { entry: { sourceId: id }, creditAmount: { gt: 0 } },
      });
      expect(credit.accountId).toBe(interestAccountId);
      ok(
        await call('post', `/treasury/transactions/${id}/cancel`, {
          reason: 'Anulación de prueba e2e',
        }),
        201,
      );
    });
  });

  describe('BUG-08 orden de captura de las líneas', () => {
    const NAMES = ['H', 'C', 'F', 'A', 'G', 'B', 'E', 'D'];
    let invoiceId: string;

    const line = (name: string): Json => ({
      productId: ctx.productId,
      description: name,
      acquisitionKind: 'GOOD',
      purchasePurpose: 'RESALE_INVENTORY',
      quantity: `${NAMES.indexOf(name) + 1}.000`,
      unitCost: '10.00',
      taxCategory: 'UNAFFECTED',
    });
    const quantities = (names: string[]) =>
      names.map((n) => `${NAMES.indexOf(n) + 1}.000`);
    const lineIds = async (): Promise<string[]> =>
      ok(await call('get', `/purchase-invoices/${invoiceId}`), 200).lines.map(
        (l: Json) => l.id,
      );

    it('crear y editar conservan el orden enviado', async () => {
      const supplierId = await ctx.newSupplier();
      const created = ok(
        await call('post', '/purchase-invoices', {
          supplierId,
          documentType: 'FACTURA',
          documentSeries: 'F908',
          documentNumber: ctx.nextSuffix().slice(-8),
          issueDate: businessToday(),
          lines: NAMES.map(line),
        }),
        201,
      );
      invoiceId = created.id;
      expect(created.lines.map((l: Json) => l.quantity)).toEqual(
        quantities(NAMES),
      );
      const reordered = [...NAMES].reverse();
      const updated = ok(
        await call('patch', `/purchase-invoices/${invoiceId}`, {
          lines: reordered.map(line),
        }),
        200,
      );
      expect(updated.lines.map((l: Json) => l.quantity)).toEqual(
        quantities(reordered),
      );
      const stored = await ctx.prisma.purchaseInvoiceLine.findMany({
        where: { purchaseInvoiceId: invoiceId },
        orderBy: { position: 'asc' },
      });
      expect(stored.map((l) => l.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    it('confirmación, recepción e Importaciones usan el mismo orden', async () => {
      const expected = await lineIds();
      ok(
        await call('post', `/purchase-invoices/${invoiceId}/confirm`, {}),
        200,
      );
      expect(await lineIds()).toEqual(expected);
      for (const path of [
        `/purchase-receiving/invoices/${invoiceId}`,
        `/purchase-invoices/${invoiceId}/receipts`,
      ])
        expect(
          ok(await call('get', path), 200).lines.map(
            (l: Json) => l.purchaseInvoiceLineId,
          ),
        ).toEqual(expected);
      const operation = await ctx.newOperation(invoiceId);
      expect(
        ok(
          await call('get', `/import-operations/${operation.id}`),
          200,
        ).invoiceLines.map((l: Json) => l.purchaseInvoiceLineId),
      ).toEqual(expected);
    });

    it('una factura histórica (sin position) conserva su orden anterior', async () => {
      await ctx.prisma.purchaseInvoiceLine.updateMany({
        where: { purchaseInvoiceId: invoiceId },
        data: { position: null },
      });
      const previous = await ctx.prisma.purchaseInvoiceLine.findMany({
        where: { purchaseInvoiceId: invoiceId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      expect(await lineIds()).toEqual(previous.map((l) => l.id));
    });
  });
});
