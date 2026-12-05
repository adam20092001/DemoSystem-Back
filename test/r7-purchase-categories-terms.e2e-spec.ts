/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */
import { AccountType, AccountingSystemKey } from '@prisma/client';
import request from 'supertest';
import { businessToday } from '../src/common/date/business-date';
import { defaultSectionForType } from './helpers/accounting-history';
import { createR5Context, IdBody, R5Context } from './helpers/r5-fixtures';

interface Json {
  [key: string]: any;
}

/**
 * R7 (cierre definitivo) — categoría de gasto por línea de compra y condición de pago con vencimiento
 * automático, congeladas en la compra, coherentes con cuotas y con el asiento automático.
 */
describe('R7 cierre — categorías de gasto y condiciones de pago en compras (e2e)', () => {
  let ctx: R5Context;
  const termCodes: string[] = [];
  const suffix = `${Date.now() % 1000000}`;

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
  const purchasing = (
    m: 'get' | 'post' | 'put' | 'patch',
    p: string,
    b?: Json,
  ) => call(ctx.purchasingCookie, m, p, b);

  async function ledgerAccount(
    type: AccountType,
    label: string,
  ): Promise<string> {
    const res = await admin('post', '/chart-of-accounts', {
      statementSection: defaultSectionForType(String(type)),
      code: `R5R7C${label}${Date.now() % 100000000}`.slice(0, 20),
      name: `Cuenta e2e cierre ${label}`,
      type,
      isPostable: true,
    });
    expect(res.status).toBe(201);
    return (res.body as IdBody).id;
  }
  async function mapKey(
    key: AccountingSystemKey,
    type: AccountType,
  ): Promise<void> {
    const id = await ledgerAccount(type, key.slice(0, 5));
    expect(
      (
        await admin('patch', `/chart-of-accounts/system-keys/${key}`, {
          reason: 'Fixture e2e cierre R7',
          accountId: id,
        })
      ).status,
    ).toBe(200);
  }
  async function newCategory(
    code: string,
    name: string,
    accountId: string,
    id?: string,
  ): Promise<string> {
    const res = await admin('put', '/payables/expense-categories', {
      ...(id !== undefined ? { id } : {}),
      code,
      name,
      nature: 'ADMINISTRATIVE',
      accountId,
    });
    expect([res.status, (res.body as Json).message]).toEqual([200, undefined]);
    return (res.body as IdBody).id;
  }
  const expenseLine = (extra: Json = {}): Json => ({
    description: 'Servicio de mantenimiento',
    acquisitionKind: 'SERVICE',
    purchasePurpose: 'OPERATING_EXPENSE',
    quantity: '1.000',
    unitCost: '100.00',
    taxCategory: 'EXEMPT',
    ...extra,
  });
  const createInvoice = async (
    supplierId: string,
    lines: Json[],
    extra: Json = {},
  ) => {
    const n = `${Date.now() % 100000000}${Math.floor(Math.random() * 90 + 10)}`;
    return purchasing('post', '/purchase-invoices', {
      supplierId,
      documentType: 'FACTURA',
      documentSeries: 'F906',
      documentNumber: n.slice(-8),
      issueDate: businessToday(),
      lines,
      ...extra,
    });
  };
  const addDays = (date: string, days: number): string =>
    new Date(new Date(`${date}T00:00:00.000Z`).getTime() + days * 86400000)
      .toISOString()
      .slice(0, 10);

  beforeAll(async () => {
    ctx = await createR5Context('r7cat');
    await mapKey(AccountingSystemKey.ACCOUNTS_PAYABLE, AccountType.LIABILITY);
    await mapKey(
      AccountingSystemKey.PURCHASE_OPERATING_EXPENSE,
      AccountType.EXPENSE,
    );
  }, 240000);

  afterAll(async () => {
    await ctx.dispose();
    await ctx.prisma.paymentTerm.deleteMany({
      where: { code: { in: termCodes } },
    });
  });

  it('la categoría define la cuenta del asiento, se congela en la línea y se refleja en el reporte de gastos', async () => {
    const accountId = await ledgerAccount(AccountType.EXPENSE, 'SERV');
    const categoryId = await newCategory(
      `E2ESERV${suffix}`,
      `Servicios ${suffix}`,
      accountId,
    );
    const supplierId = await ctx.newSupplier();
    const created = await createInvoice(supplierId, [
      expenseLine({ expenseCategoryId: categoryId }),
      expenseLine({ description: 'Gasto sin categoría', unitCost: '40.00' }),
    ]);
    expect(created.status).toBe(201);
    const lines = (created.body as Json).lines as Json[];
    expect(lines[0]).toMatchObject({
      expenseCategoryId: categoryId,
      expenseCategoryCode: `E2ESERV${suffix}`,
      expenseCategoryName: `Servicios ${suffix}`,
    });
    expect(lines[1].expenseCategoryId).toBeNull();

    const confirmed = await ctx.confirm((created.body as IdBody).id);
    const entryLines = await ctx.prisma.accountingEntryLine.findMany({
      where: { entryId: confirmed.postedEntryId! },
      include: { account: { select: { id: true, systemKey: true } } },
    });
    const debit = entryLines.filter((l) => l.debitAmount.greaterThan(0));
    // 100.00 en la cuenta de la categoría; 40.00 en la cuenta de PURCHASE_OPERATING_EXPENSE (sin categoría).
    expect(
      debit.find((l) => l.accountId === accountId)?.debitAmount.toFixed(2),
    ).toBe('100.00');
    expect(
      debit
        .find(
          (l) =>
            l.account.systemKey ===
            AccountingSystemKey.PURCHASE_OPERATING_EXPENSE,
        )
        ?.debitAmount.toFixed(2),
    ).toBe('40.00');
    const credit = entryLines.reduce((s, l) => s + Number(l.creditAmount), 0);
    expect(credit).toBe(140);

    // Renombrar la categoría no altera el historial de la compra ni el reporte.
    await newCategory(
      `E2ESERV${suffix}`,
      'Nombre nuevo',
      accountId,
      categoryId,
    );
    const detail = await purchasing(
      'get',
      `/purchase-invoices/${(created.body as IdBody).id}`,
    );
    expect((detail.body as Json).lines[0].expenseCategoryName).toBe(
      `Servicios ${suffix}`,
    );
    const report = await purchasing('get', '/payables/expense-report');
    expect(report.status).toBe(200);
    const rows = (report.body as Json).rows as Json[];
    expect(rows.find((r) => r.category === `Servicios ${suffix}`)?.total).toBe(
      '100.00',
    );
    expect(rows.find((r) => r.category === 'Sin categoría')).toBeDefined();
  });

  it('reglas: solo gasto operativo, nunca bien de catálogo; categoría inactiva o inexistente se rechaza', async () => {
    const accountId = await ledgerAccount(AccountType.EXPENSE, 'RULE');
    const categoryId = await newCategory(
      `E2ERULE${suffix}`,
      'Reglas',
      accountId,
    );
    const supplierId = await ctx.newSupplier();
    const wrongPurpose = await createInvoice(supplierId, [
      expenseLine({
        purchasePurpose: 'FIXED_ASSET',
        expenseCategoryId: categoryId,
      }),
    ]);
    expect([wrongPurpose.status, wrongPurpose.body.code]).toEqual([
      409,
      'EXPENSE_CATEGORY_PURPOSE_MISMATCH',
    ]);
    const product = await ctx.newProduct(false);
    const catalogGood = await createInvoice(supplierId, [
      expenseLine({
        productId: product,
        acquisitionKind: 'GOOD',
        expenseCategoryId: categoryId,
      }),
    ]);
    expect([catalogGood.status, catalogGood.body.code]).toEqual([
      409,
      'EXPENSE_CATEGORY_CATALOG_GOOD',
    ]);
    const ghost = await createInvoice(supplierId, [
      expenseLine({
        expenseCategoryId: '00000000-0000-4000-8000-00000000abcd',
      }),
    ]);
    expect(ghost.status).toBe(400);

    // Una categoría desactivada después de crear el borrador bloquea la confirmación (409) sin efectos.
    const draft = await createInvoice(supplierId, [
      expenseLine({ expenseCategoryId: categoryId }),
    ]);
    expect(draft.status).toBe(201);
    await ctx.prisma.expenseCategory.update({
      where: { id: categoryId },
      data: { active: false },
    });
    const blocked = await purchasing(
      'post',
      `/purchase-invoices/${(draft.body as IdBody).id}/confirm`,
      {},
    );
    expect([blocked.status, blocked.body.code]).toEqual([
      409,
      'EXPENSE_CATEGORY_INACTIVE',
    ]);
    const stillDraft = await purchasing(
      'get',
      `/purchase-invoices/${(draft.body as IdBody).id}`,
    );
    expect(stillDraft.body.status).toBe('DRAFT');
    const inactive = await createInvoice(supplierId, [
      expenseLine({ expenseCategoryId: categoryId }),
    ]);
    expect([inactive.status, inactive.body.code]).toEqual([
      409,
      'EXPENSE_CATEGORY_INACTIVE',
    ]);
  });

  it('la condición de pago calcula el vencimiento, se congela y sigue a la fecha de emisión', async () => {
    const code = `NET30${suffix}`;
    termCodes.push(code);
    const term = await purchasing('put', '/payables/payment-terms', {
      code,
      name: 'Crédito 30 días',
      days: 30,
    });
    expect(term.status).toBe(200);
    const termId = (term.body as IdBody).id;
    const supplierId = await ctx.newSupplier();
    const today = businessToday();

    const created = await createInvoice(supplierId, [expenseLine()], {
      paymentTermId: termId,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      paymentTermId: termId,
      paymentTermCode: code,
      paymentTermName: 'Crédito 30 días',
      paymentTermsDays: 30,
      dueDate: addDays(today, 30),
    });
    const id = (created.body as IdBody).id;

    // Valores contradictorios se rechazan.
    const badDue = await createInvoice(supplierId, [expenseLine()], {
      paymentTermId: termId,
      dueDate: addDays(today, 5),
    });
    expect([badDue.status, badDue.body.code]).toEqual([
      409,
      'PAYMENT_TERM_DUE_DATE_MISMATCH',
    ]);

    // Editar la configuración después no altera la compra ya registrada.
    expect(
      (
        await purchasing('put', '/payables/payment-terms', {
          id: termId,
          code,
          name: 'Crédito 45 días',
          days: 45,
        })
      ).status,
    ).toBe(200);
    const unchanged = await purchasing('get', `/purchase-invoices/${id}`);
    expect(unchanged.body).toMatchObject({
      paymentTermName: 'Crédito 30 días',
      paymentTermsDays: 30,
      dueDate: addDays(today, 30),
    });

    // Cambiar la emisión mueve el vencimiento con los días CONGELADOS (30), no los vigentes (45).
    const newIssue = addDays(today, -10);
    const moved = await purchasing('patch', `/purchase-invoices/${id}`, {
      issueDate: newIssue,
    });
    expect(moved.status).toBe(200);
    expect(moved.body.dueDate).toBe(addDays(newIssue, 30));
    const mismatch = await purchasing('patch', `/purchase-invoices/${id}`, {
      dueDate: addDays(newIssue, 3),
    });
    expect([mismatch.status, mismatch.body.code]).toEqual([
      409,
      'PAYMENT_TERM_DUE_DATE_MISMATCH',
    ]);

    // Retirar la condición conserva el vencimiento y deja de seguir a la emisión.
    const cleared = await purchasing('patch', `/purchase-invoices/${id}`, {
      paymentTermId: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({
      paymentTermId: null,
      paymentTermCode: null,
      dueDate: addDays(newIssue, 30),
    });

    // Condición inactiva: no se puede aplicar a compras nuevas.
    await ctx.prisma.paymentTerm.update({
      where: { id: termId },
      data: { active: false },
    });
    const inactive = await createInvoice(supplierId, [expenseLine()], {
      paymentTermId: termId,
    });
    expect([inactive.status, inactive.body.code]).toEqual([
      409,
      'PAYMENT_TERM_INACTIVE',
    ]);
  });

  it('cuotas, total y emisión se mantienen coherentes; el saldo pendiente refleja los pagos', async () => {
    const supplierId = await ctx.newSupplier();
    const today = businessToday();
    const created = await createInvoice(supplierId, [expenseLine()]);
    expect(created.status).toBe(201);
    const id = (created.body as IdBody).id;

    const early = await purchasing(
      'put',
      `/payables/invoices/${id}/installments`,
      {
        installments: [{ dueDate: addDays(today, -1), amount: '100.00' }],
      },
    );
    expect([early.status, early.body.code]).toEqual([
      409,
      'INSTALLMENT_BEFORE_ISSUE',
    ]);
    const split = await purchasing(
      'put',
      `/payables/invoices/${id}/installments`,
      {
        installments: [
          { dueDate: addDays(today, 15), amount: '60.00' },
          { dueDate: addDays(today, 30), amount: '40.00' },
        ],
      },
    );
    expect(split.status).toBe(200);

    // Cambiar el total con cuotas vigentes se rechaza (nunca quedan desfasadas en silencio).
    const edit = await purchasing('patch', `/purchase-invoices/${id}`, {
      lines: [expenseLine({ unitCost: '150.00' })],
    });
    expect([edit.status, edit.body.code]).toEqual([
      409,
      'INSTALLMENTS_INCONSISTENT',
    ]);
    // Retirar las cuotas permite editar; el saldo vuelve a una sola obligación.
    expect(
      (
        await purchasing('put', `/payables/invoices/${id}/installments`, {
          installments: [],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await purchasing('patch', `/purchase-invoices/${id}`, {
          lines: [expenseLine({ unitCost: '150.00' })],
        })
      ).status,
    ).toBe(200);

    // Con cuotas coherentes se confirma, y las cuotas reflejan el pago aplicado.
    expect(
      (
        await purchasing('put', `/payables/invoices/${id}/installments`, {
          installments: [
            { dueDate: addDays(today, 10), amount: '100.00' },
            { dueDate: addDays(today, 20), amount: '50.00' },
          ],
        })
      ).status,
    ).toBe(200);
    const confirmed = await ctx.confirm(id);
    expect(confirmed.id).toBe(id);
    const pay = await purchasing('post', '/supplier-payments', {
      supplierId,
      amount: '120.00',
      method: 'CASH',
      allocations: [{ purchaseInvoiceId: id, amount: '120.00' }],
    });
    expect([pay.status, (pay.body as Json).message]).toEqual([201, undefined]);
    const installments = await purchasing(
      'get',
      `/payables/invoices/${id}/installments`,
    );
    expect(
      (installments.body as Json[]).map((i) => [i.amount, i.paid, i.pending]),
    ).toEqual([
      ['100.00', '100.00', '0.00'],
      ['50.00', '20.00', '30.00'],
    ]);
  });
});
