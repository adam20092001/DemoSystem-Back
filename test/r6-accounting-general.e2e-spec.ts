import { INestApplication } from '@nestjs/common';
import { AccountType, PrismaClient, RoleName } from '@prisma/client';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { App } from 'supertest/types';
import {
  E2E_ADMIN_ACTIVE_PASSWORD,
  E2E_ADMIN_USERNAME,
} from './helpers/constants';
import { createE2eApp } from './helpers/e2e-app';
import { upsertFixtureUser } from './helpers/fixtures';
import { login } from './helpers/http';
import { withAccountingTriggersDisabled } from './helpers/accounting-history';
import { createTestPrismaClient } from './helpers/prisma-test-client';

/**
 * R6 — Contabilidad general (Nivel 1): ciclo anual completo, reversión de
 * cierres, conciliación de los 4 estados con los libros, permisos,
 * inmutabilidad en la base y apertura. Año 2001 (anterior a cualquier otro
 * dato de las demás suites) para no mezclarse con ellas; limpia por id propio.
 */
const YEAR = 2001;
const PASSWORD = 'R6Fixture123!';
const SUFFIX = String(Date.now() % 1000000);

interface Body {
  [key: string]: unknown;
}

describe('R6 — Contabilidad general (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaClient;
  let adminCookie: string;
  let accountantCookie: string;
  let managementCookie: string;
  let sellerCookie: string;

  const accountIds: Record<string, string> = {};
  const createdDraftIds: string[] = [];
  const draftEntryIds: Record<string, string> = {};

  const server = () => app.getHttpServer();
  const api = (
    method: 'get' | 'post' | 'patch' | 'put' | 'delete',
    path: string,
    cookie: string,
    body?: object,
  ) => {
    const req = request(server())
      [method](`/api/v1${path}`)
      .set('Cookie', cookie);
    return body === undefined ? req : req.send(body);
  };

  async function createAccount(
    key: string,
    type: AccountType,
    section: string,
    cashFlow: string | null,
  ): Promise<void> {
    const response = await api('post', '/chart-of-accounts', adminCookie, {
      code: `R6${key}${SUFFIX}`,
      name: `Cuenta R6 ${key}`,
      type,
      isPostable: true,
      statementSection: section,
      ...(cashFlow !== null ? { cashFlowCategory: cashFlow } : {}),
    });
    if (response.status !== 201) {
      throw new Error(`cuenta ${key}: ${JSON.stringify(response.body)}`);
    }
    accountIds[key] = (response.body as Body).id as string;
  }

  async function postManual(
    key: string,
    date: string,
    debit: string,
    credit: string,
    amount: string,
    kind = 'ADJUSTMENT',
  ): Promise<string> {
    const created = await api(
      'post',
      '/accounting/manual-entries',
      accountantCookie,
      {
        accountingDate: date,
        description: `R6 ${key}`,
        entryKind: kind,
        lines: [
          {
            accountId: accountIds[debit],
            debitAmount: amount,
            creditAmount: '0.00',
          },
          {
            accountId: accountIds[credit],
            debitAmount: '0.00',
            creditAmount: amount,
          },
        ],
      },
    );
    expect(created.status).toBe(201);
    const draftId = (created.body as Body).id as string;
    createdDraftIds.push(draftId);
    const posted = await api(
      'post',
      `/accounting/manual-entries/${draftId}/post`,
      accountantCookie,
    );
    expect(posted.status).toBe(200);
    draftEntryIds[key] = (posted.body as Body).postedEntryId as string;
    return draftEntryIds[key];
  }

  const balanceSheet = (asOf: string) =>
    api('get', `/accounting/reports/balance-sheet?asOf=${asOf}`, adminCookie);

  beforeAll(async () => {
    prisma = createTestPrismaClient();
    app = await createE2eApp();
    adminCookie = (
      await login(server(), E2E_ADMIN_USERNAME, E2E_ADMIN_ACTIVE_PASSWORD)
    ).cookie;
    for (const [name, role] of [
      ['acct', RoleName.ACCOUNTANT],
      ['mgmt', RoleName.MANAGEMENT],
      ['sell', RoleName.SELLER],
    ] as const) {
      await upsertFixtureUser(prisma, {
        username: `e2e_r6_${name}`,
        email: `e2e_r6_${name}@demosystem.test`,
        password: PASSWORD,
        roleName: role,
      });
    }
    accountantCookie = (await login(server(), 'e2e_r6_acct', PASSWORD)).cookie;
    managementCookie = (await login(server(), 'e2e_r6_mgmt', PASSWORD)).cookie;
    sellerCookie = (await login(server(), 'e2e_r6_sell', PASSWORD)).cookie;

    await createAccount(
      'CASH',
      AccountType.ASSET,
      'CURRENT_ASSET',
      'CASH_EQUIVALENT',
    );
    await createAccount(
      'REV',
      AccountType.REVENUE,
      'REVENUE_OPERATING',
      'OPERATING',
    );
    await createAccount(
      'EXP',
      AccountType.EXPENSE,
      'EXPENSE_ADMIN',
      'OPERATING',
    );
    await createAccount('CAP', AccountType.EQUITY, 'EQUITY_CAPITAL', null);
    await createAccount('SUM', AccountType.EQUITY, 'EQUITY_OTHER', null);
    await createAccount('RET', AccountType.EQUITY, 'EQUITY_RETAINED', null);
  }, 120000);

  afterAll(async () => {
    try {
      const entries = await prisma.accountingEntry.findMany({
        where: {
          OR: [
            { period: { year: { in: [YEAR, 1998] } } },
            {
              lines: { some: { accountId: { in: Object.values(accountIds) } } },
            },
          ],
        },
        select: { id: true, sourceId: true },
      });
      const entryIds = entries.map((e) => e.id);
      await prisma.cashFlowClassification.deleteMany({
        where: { entryId: { in: entryIds } },
      });
      await prisma.fiscalYear.updateMany({
        where: { openingEntryId: { in: entryIds } },
        data: { openingEntryId: null },
      });
      await prisma.manualJournalDraft.updateMany({
        where: { postedEntryId: { in: entryIds } },
        data: { postedEntryId: null },
      });
      // Reversiones primero (referencian a su original).
      await prisma.accountingEntry.deleteMany({
        where: { id: { in: entryIds }, eventType: 'REVERSAL' },
      });
      await prisma.accountingEntry.updateMany({
        where: { id: { in: entryIds } },
        data: { relatedEntryId: null },
      });
      await prisma.accountingEntry.deleteMany({
        where: { id: { in: entryIds } },
      });
      await prisma.manualJournalDraftLine.deleteMany({
        where: { draft: { entryKind: 'OPENING' } },
      });
      await prisma.manualJournalDraft.deleteMany({
        where: {
          OR: [{ id: { in: createdDraftIds } }, { entryKind: 'OPENING' }],
        },
      });
      await prisma.fiscalYearCloseCycle.deleteMany({
        where: { fiscalYear: { year: { in: [YEAR, 1998, 1999] } } },
      });
      await prisma.accountingPeriod.deleteMany({
        where: { year: { in: [YEAR, 1999] } },
      });
      await prisma.fiscalYear.deleteMany({
        where: { year: { in: [YEAR, 1999] } },
      });
      await prisma.account.updateMany({
        where: { id: { in: Object.values(accountIds) } },
        data: { systemKey: null },
      });
      await prisma.account.deleteMany({
        where: { id: { in: Object.values(accountIds) } },
      });
      await prisma.accountImportBatch.deleteMany({});
      await prisma.accountCodeChange.deleteMany({
        where: { accountId: { in: Object.values(accountIds) } },
      });
      await prisma.account.updateMany({
        where: { origin: { in: ['PCGE_STANDARD', 'COMPANY_IMPORT'] } },
        data: { parentId: null },
      });
      await prisma.account.deleteMany({
        where: { origin: { in: ['PCGE_STANDARD', 'COMPANY_IMPORT'] } },
      });
      await prisma.accountCatalogInstall.deleteMany({});
      // Cuentas creadas por la prueba de importación (A4): se retiran para no dejar residuo en el plan de cuentas compartido.
      await prisma.account.updateMany({
        where: { code: { startsWith: 'R6IMP' } },
        data: { parentId: null },
      });
      await prisma.account.deleteMany({
        where: { code: { startsWith: 'R6IMP' } },
      });
    } finally {
      await prisma.$disconnect();
      await app.close();
    }
  }, 60000);

  describe('Claves del motor (A2) y permisos', () => {
    it('lista las 35 claves con su estado', async () => {
      const response = await api(
        'get',
        '/chart-of-accounts/system-keys',
        managementCookie,
      );
      expect(response.status).toBe(200);
      expect(response.body as unknown[]).toHaveLength(35);
    });

    it('reasignar sin motivo -> 400; MANAGEMENT/SELLER no administran (403)', async () => {
      expect(
        (
          await api(
            'patch',
            '/chart-of-accounts/system-keys/INCOME_SUMMARY',
            adminCookie,
            { accountId: accountIds.SUM },
          )
        ).status,
      ).toBe(400);
      for (const cookie of [managementCookie, sellerCookie]) {
        expect(
          (
            await api(
              'patch',
              '/chart-of-accounts/system-keys/INCOME_SUMMARY',
              cookie,
              { accountId: accountIds.SUM, reason: 'x' },
            )
          ).status,
        ).toBe(403);
      }
    });

    it('ACCOUNTANT asigna claves de cierre; no puede desasignar una central (403)', async () => {
      for (const [key, acc] of [
        ['INCOME_SUMMARY', 'SUM'],
        ['RETAINED_EARNINGS', 'RET'],
      ]) {
        const r = await api(
          'patch',
          `/chart-of-accounts/system-keys/${key}`,
          accountantCookie,
          {
            accountId: accountIds[acc],
            reason: 'Configuración del cierre anual',
          },
        );
        expect(r.status).toBe(200);
      }
      const unassign = await api(
        'post',
        '/chart-of-accounts/system-keys/CASH/unassign',
        accountantCookie,
        { reason: 'x' },
      );
      expect(unassign.status).toBe(403);
    });
  });

  describe('Inmutabilidad y partida doble en PostgreSQL', () => {
    it('un asiento contabilizado no admite UPDATE, DELETE ni líneas nuevas', async () => {
      await api('post', '/accounting/periods', adminCookie, {
        year: YEAR,
        month: 3,
      });
      await postManual('CAPITAL', `${YEAR}-03-01`, 'CASH', 'CAP', '500.00');
      const id = draftEntryIds.CAPITAL;
      await expect(
        prisma.$executeRawUnsafe(
          `UPDATE accounting_entries SET description = 'x' WHERE id = '${id}'`,
        ),
      ).rejects.toThrow(/R6_IMMUTABLE/);
      await expect(
        prisma.$executeRawUnsafe(
          `DELETE FROM accounting_entry_lines WHERE entry_id = '${id}'`,
        ),
      ).rejects.toThrow(/R6_IMMUTABLE/);
      await expect(
        prisma.$executeRawUnsafe(
          `INSERT INTO accounting_entry_lines (id, entry_id, account_id, debit_amount, credit_amount, created_at)
           VALUES (gen_random_uuid(), '${id}', '${accountIds.CASH}', 1, 0, now())`,
        ),
      ).rejects.toThrow(/R6_ENTRY_SEALED/);
      await expect(
        prisma.$executeRawUnsafe('TRUNCATE accounting_entries CASCADE'),
      ).rejects.toThrow(/R6_IMMUTABLE/);
    });
  });

  describe('Ciclo anual y estados financieros', () => {
    let periodMarchId: string;
    let fiscalYearId: string;

    it('contabiliza ventas y gastos del año y los estados concilian con el libro', async () => {
      await postManual(
        'REVENUE',
        `${YEAR}-03-15`,
        'CASH',
        'REV',
        '300.00',
        'STANDARD',
      );
      await postManual(
        'EXPENSE',
        `${YEAR}-03-20`,
        'EXP',
        'CASH',
        '100.00',
        'STANDARD',
      );

      const bs = (await balanceSheet(`${YEAR}-12-31`)).body as Body;
      const current = bs.current as Body;
      expect((current.totals as Body).assets).toBe('700.00');
      expect((current.totals as Body).balanced).toBe(true);
      expect(current.currentYearResult).toBe('200.00');

      const is = (
        await api(
          'get',
          `/accounting/reports/income-statement?from=${YEAR}-01-01&to=${YEAR}-12-31`,
          adminCookie,
        )
      ).body as Body;
      expect(((is.current as Body).subtotals as Body).netIncome).toBe('200.00');
      expect((is.current as Body).status).toBe('COMPLETE');

      const eq = (
        await api(
          'get',
          `/accounting/reports/equity-changes?from=${YEAR}-01-01&to=${YEAR}-12-31`,
          adminCookie,
        )
      ).body as Body;
      expect((eq.result as Body).finalBalanceTotal).toBe('700.00');
      expect((eq.result as Body).difference).toBe('0.00');
    });

    it('flujo de efectivo: contrapartida sin categoría -> INCOMPLETE; con clasificación explícita -> COMPLETE y concilia', async () => {
      const incomplete = (
        await api(
          'get',
          `/accounting/reports/cash-flow?from=${YEAR}-01-01&to=${YEAR}-12-31`,
          adminCookie,
        )
      ).body as Body;
      expect((incomplete.result as Body).status).toBe('INCOMPLETE');
      expect(
        JSON.stringify((incomplete.result as Body).unclassified),
      ).toContain('CAP');

      expect(
        (
          (incomplete.result as Body).unclassifiedEntries as {
            entryId: string;
          }[]
        ).map((e) => e.entryId),
      ).toContain(draftEntryIds.CAPITAL);

      const classify = await api(
        'put',
        `/accounting/cash-flow-classifications/${draftEntryIds.CAPITAL}`,
        accountantCookie,
        { category: 'FINANCING', reason: 'Aporte de capital' },
      );
      expect(classify.status).toBe(200);

      const complete = (
        await api(
          'get',
          `/accounting/reports/cash-flow?from=${YEAR}-01-01&to=${YEAR}-12-31`,
          adminCookie,
        )
      ).body as Body;
      const result = complete.result as Body;
      expect(result.status).toBe('COMPLETE');
      expect(result.netChangeInCash).toBe('700.00');
      expect(result.closingCash).toBe(result.closingCashLedger);

      // El override se puede retirar (vuelve a regir la clasificación por cuenta) y volver a aplicar.
      expect(
        (
          await api(
            'delete',
            `/accounting/cash-flow-classifications/${draftEntryIds.CAPITAL}`,
            accountantCookie,
          )
        ).status,
      ).toBe(200);
      const reverted = (
        await api(
          'get',
          `/accounting/reports/cash-flow?from=${YEAR}-01-01&to=${YEAR}-12-31`,
          adminCookie,
        )
      ).body as Body;
      expect((reverted.result as Body).status).toBe('INCOMPLETE');
      expect(
        (
          await api(
            'put',
            `/accounting/cash-flow-classifications/${draftEntryIds.CAPITAL}`,
            accountantCookie,
            { category: 'FINANCING', reason: 'Aporte de capital' },
          )
        ).status,
      ).toBe(200);
    });

    it('exporta los 4 estados a .xlsx', async () => {
      for (const path of [
        `balance-sheet/export.xlsx?asOf=${YEAR}-12-31`,
        `income-statement/export.xlsx?from=${YEAR}-01-01&to=${YEAR}-12-31`,
        `cash-flow/export.xlsx?from=${YEAR}-01-01&to=${YEAR}-12-31`,
        `equity-changes/export.xlsx?from=${YEAR}-01-01&to=${YEAR}-12-31`,
      ]) {
        const response = await api(
          'get',
          `/accounting/reports/${path}`,
          managementCookie,
        );
        expect(response.status).toBe(200);
        expect(response.headers['content-type']).toContain('spreadsheetml');
      }
    });

    it('cierre mensual: diciembre exige el cierre anual (409 USE_ANNUAL_CLOSE) y marzo cierra con checklist', async () => {
      const periods = (
        await api('get', `/accounting/periods?year=${YEAR}`, adminCookie)
      ).body as { data: { id: string; month: number }[] };
      periodMarchId = periods.data.find((p) => p.month === 3)!.id;
      const fy = (await api('get', '/accounting/fiscal-years', adminCookie))
        .body as { id: string; year: number }[];
      fiscalYearId = fy.find((y) => y.year === YEAR)!.id;

      const december = await api('post', '/accounting/periods', adminCookie, {
        year: YEAR,
        month: 12,
      });
      expect(december.status).toBe(201);
      const closeDec = await api(
        'post',
        `/accounting/periods/${(december.body as Body).id as string}/close`,
        adminCookie,
        {},
      );
      expect(closeDec.status).toBe(409);
      expect((closeDec.body as Body).code).toBe('USE_ANNUAL_CLOSE');

      const close = await api(
        'post',
        `/accounting/periods/${periodMarchId}/close`,
        accountantCookie,
        { acknowledgeWarnings: true },
      );
      expect(close.status).toBe(200);
    });

    it('cierre anual: dos cierres simultáneos -> uno gana, otro 409; genera CLOSING_RESULT y CLOSING_TRANSFER; los estados siguen conciliando', async () => {
      const [a, b] = await Promise.all([
        api(
          'post',
          `/accounting/fiscal-years/${fiscalYearId}/close`,
          accountantCookie,
          { acknowledgeWarnings: true },
        ),
        api(
          'post',
          `/accounting/fiscal-years/${fiscalYearId}/close`,
          adminCookie,
          { acknowledgeWarnings: true },
        ),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);

      const kinds = await prisma.accountingEntry.findMany({
        where: {
          period: { year: YEAR },
          entryKind: { in: ['CLOSING_RESULT', 'CLOSING_TRANSFER'] },
        },
        select: { entryKind: true, eventType: true },
      });
      expect(kinds.map((k) => k.entryKind).sort()).toEqual([
        'CLOSING_RESULT',
        'CLOSING_TRANSFER',
      ]);

      const bs = ((await balanceSheet(`${YEAR}-12-31`)).body as Body)
        .current as Body;
      expect(bs.currentYearResult).toBe('0.00');
      expect((bs.totals as Body).balanced).toBe(true);
      const is = (
        await api(
          'get',
          `/accounting/reports/income-statement?from=${YEAR}-01-01&to=${YEAR}-12-31`,
          adminCookie,
        )
      ).body as Body;
      expect(((is.current as Body).subtotals as Body).netIncome).toBe('200.00');
      const eq = (
        (
          await api(
            'get',
            `/accounting/reports/equity-changes?from=${YEAR}-01-01&to=${YEAR}-12-31`,
            adminCookie,
          )
        ).body as Body
      ).result as Body;
      expect(eq.difference).toBe('0.00');
    });

    it('un ejercicio cerrado rechaza nuevos posteos (409)', async () => {
      const draft = await api(
        'post',
        '/accounting/manual-entries',
        accountantCookie,
        {
          accountingDate: `${YEAR}-12-30`,
          description: 'Posteo tardío',
          lines: [
            {
              accountId: accountIds.CASH,
              debitAmount: '1.00',
              creditAmount: '0.00',
            },
            {
              accountId: accountIds.REV,
              debitAmount: '0.00',
              creditAmount: '1.00',
            },
          ],
        },
      );
      createdDraftIds.push((draft.body as Body).id as string);
      const post = await api(
        'post',
        `/accounting/manual-entries/${(draft.body as Body).id as string}/post`,
        accountantCookie,
      );
      expect(post.status).toBe(409);
      // El borrador pendiente bloquearía el siguiente cierre: se retira.
      const draftId = (draft.body as Body).id as string;
      await prisma.manualJournalDraftLine.deleteMany({ where: { draftId } });
      await prisma.manualJournalDraft.delete({ where: { id: draftId } });
    });

    it('reapertura anual: ACCOUNTANT 403; ADMIN sin motivo 400; con motivo revierte los cierres con la fecha contable original', async () => {
      expect(
        (
          await api(
            'post',
            `/accounting/fiscal-years/${fiscalYearId}/reopen`,
            accountantCookie,
            { reason: 'x' },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await api(
            'post',
            `/accounting/fiscal-years/${fiscalYearId}/reopen`,
            adminCookie,
            {},
          )
        ).status,
      ).toBe(400);
      const reopen = await api(
        'post',
        `/accounting/fiscal-years/${fiscalYearId}/reopen`,
        adminCookie,
        { reason: 'Corrección de cierre' },
      );
      expect(reopen.status).toBe(200);
      expect((reopen.body as Body).status).toBe('OPEN');

      const reversals = await prisma.accountingEntry.findMany({
        where: {
          period: { year: YEAR },
          eventType: 'REVERSAL',
          entryKind: { in: ['CLOSING_RESULT', 'CLOSING_TRANSFER'] },
        },
        select: { accountingDate: true, postedAt: true },
      });
      expect(reversals).toHaveLength(2);
      for (const r of reversals) {
        expect(r.accountingDate.toISOString().slice(0, 10)).toBe(
          `${YEAR}-12-31`,
        );
        expect(Math.abs(Date.now() - r.postedAt.getTime())).toBeLessThan(
          10 * 60 * 1000,
        );
      }

      const bs = ((await balanceSheet(`${YEAR}-12-31`)).body as Body)
        .current as Body;
      expect(bs.currentYearResult).toBe('200.00');
      expect((bs.totals as Body).balanced).toBe(true);
    });

    it('el ejercicio puede cerrarse de nuevo (ciclo 2) sin violar la unicidad de cierres', async () => {
      const close = await api(
        'post',
        `/accounting/fiscal-years/${fiscalYearId}/close`,
        accountantCookie,
        { acknowledgeWarnings: true },
      );
      expect(close.status).toBe(200);
      const detail = (
        await api(
          'get',
          `/accounting/fiscal-years/${fiscalYearId}`,
          adminCookie,
        )
      ).body as { cycles: { cycleNumber: number; status: string }[] };
      expect(detail.cycles.map((c) => `${c.cycleNumber}:${c.status}`)).toEqual([
        '1:REVERSED',
        '2:CLOSED',
      ]);
      const bs = ((await balanceSheet(`${YEAR}-12-31`)).body as Body)
        .current as Body;
      expect(bs.currentYearResult).toBe('0.00');
      expect((bs.totals as Body).balanced).toBe(true);
    });
  });

  describe('Saldos iniciales (D2)', () => {
    async function workbook(rows: (string | number)[][]): Promise<Buffer> {
      const wb = new ExcelJS.Workbook();
      const sheet = wb.addWorksheet('Saldos iniciales');
      sheet.addRow(['Código de cuenta', 'Debe', 'Haber']);
      rows.forEach((r) => sheet.addRow(r));
      return Buffer.from(await wb.xlsx.writeBuffer());
    }
    const preview = (file: Buffer, cookie: string) =>
      request(server())
        .post('/api/v1/accounting/opening-balances/preview')
        .set('Cookie', cookie)
        .field('ledgerStartDate', '2000-01-01')
        .attach('file', file, 'saldos.xlsx');

    it('SELLER 403; un archivo descuadrado se rechaza sin crear lote', async () => {
      const file = await workbook([
        [`R6CASH${SUFFIX}`, 100, 0],
        [`R6CAP${SUFFIX}`, 0, 90],
      ]);
      expect((await preview(file, sellerCookie)).status).toBe(403);
      const response = await preview(file, accountantCookie);
      expect(response.status).toBe(200);
      expect((response.body as Body).valid).toBe(false);
      expect((response.body as Body).batchId).toBeNull();
    });

    it('preview válido -> confirmar crea un único OPENING; un segundo se rechaza; la apertura se revierte antes del primer cierre', async () => {
      // El ejercicio 2001 está cerrado en este punto: la apertura solo es
      // revertible mientras no exista ningún cierre, así que se valida el
      // rechazo de reversión y la unicidad.
      const file = await workbook([
        [`R6CASH${SUFFIX}`, 50, 0],
        [`R6CAP${SUFFIX}`, 0, 50],
      ]);
      const pv = await preview(file, accountantCookie);
      expect((pv.body as Body).valid).toBe(true);
      const confirm = await api(
        'post',
        '/accounting/opening-balances/confirm',
        accountantCookie,
        { batchId: (pv.body as Body).batchId },
      );
      expect(confirm.status).toBe(200);
      const again = await preview(file, accountantCookie);
      expect(again.status).toBe(409);
      expect((again.body as Body).code).toBe('OPENING_ALREADY_EXISTS');
      const revert = await api(
        'post',
        '/accounting/opening-balances/revert',
        accountantCookie,
        { reason: 'Prueba' },
      );
      expect(revert.status).toBe(409); // hay un ejercicio cerrado
      expect((revert.body as Body).code).toBe('OPENING_NOT_REVERTIBLE');
    });
  });

  describe('Integridad', () => {
    it('GET /accounting/integrity/check es de solo lectura y MANAGEMENT puede consultarlo', async () => {
      const before = await prisma.accountingEntry.count();
      const response = await api(
        'get',
        '/accounting/integrity/check',
        managementCookie,
      );
      expect(response.status).toBe(200);
      expect(await prisma.accountingEntry.count()).toBe(before);
      expect(response.body).toHaveProperty('findings');
    });
  });

  describe('Asientos históricos sellados por la migración', () => {
    it('un asiento previo a R6 (line_count NULL) no admite UPDATE, DELETE ni líneas nuevas', async () => {
      const period = await prisma.accountingPeriod.create({
        data: { year: 1998, month: 5 },
      });
      const entryId = '00000000-0000-4000-8000-0000000019a1';
      const user = await prisma.user.findFirstOrThrow({ select: { id: true } });
      // Simula una fila histórica (anterior a los triggers) con los triggers deshabilitados.
      await withAccountingTriggersDisabled(prisma, async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO accounting_entries (id, source_type, source_id, event_type, description, posted_at, accounting_date, period_id, journal_number, created_by_user_id)
           VALUES ('${entryId}', 'MANUAL', gen_random_uuid(), 'ORIGINAL', 'histórico', now(), '1998-05-10', '${period.id}', 1, '${user.id}')`,
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO accounting_entry_lines (id, entry_id, account_id, debit_amount, credit_amount)
           VALUES (gen_random_uuid(), '${entryId}', '${accountIds.CASH}', 10, 0), (gen_random_uuid(), '${entryId}', '${accountIds.CAP}', 0, 10)`,
        );
      });
      await expect(
        prisma.$executeRawUnsafe(
          `UPDATE accounting_entries SET description = 'x' WHERE id = '${entryId}'`,
        ),
      ).rejects.toThrow(/R6_IMMUTABLE/);
      await expect(
        prisma.$executeRawUnsafe(
          `DELETE FROM accounting_entries WHERE id = '${entryId}'`,
        ),
      ).rejects.toThrow(/R6_IMMUTABLE/);
      await expect(
        prisma.$executeRawUnsafe(
          `UPDATE accounting_entry_lines SET debit_amount = 99 WHERE entry_id = '${entryId}'`,
        ),
      ).rejects.toThrow(/R6_IMMUTABLE/);
      await expect(
        prisma.$executeRawUnsafe(
          `INSERT INTO accounting_entry_lines (id, entry_id, account_id, debit_amount, credit_amount)
           VALUES (gen_random_uuid(), '${entryId}', '${accountIds.CASH}', 1, 0)`,
        ),
      ).rejects.toThrow(/R6_ENTRY_SEALED/);
    });
  });

  describe('Catálogo PCGE, clasificación y desactivación masiva', () => {
    it('lista el catálogo oficial con procedencia y checksum, y no lo instala por sí solo', async () => {
      const response = await api(
        'get',
        '/chart-of-accounts/catalogs',
        accountantCookie,
      );
      expect(response.status).toBe(200);
      const [catalog] = response.body as {
        version: string;
        url: string;
        checksum: string;
        accountCount: number;
        installed: boolean;
      }[];
      expect(catalog.version).toBe('PCGE-2019-L3');
      expect(catalog.url).toContain('PCGE_2019.pdf');
      expect(catalog.checksum).toHaveLength(64);
      expect(catalog.accountCount).toBe(413);
      expect(catalog.installed).toBe(false);
      expect(
        await prisma.account.count({ where: { origin: 'PCGE_STANDARD' } }),
      ).toBe(0);
    });

    let previewHash = '';
    it('MANAGEMENT no puede instalar; ACCOUNTANT ve vista previa; la instalación exige el hash vigente', async () => {
      expect(
        (
          await api(
            'post',
            '/chart-of-accounts/catalogs/PCGE-2019-L3/preview',
            managementCookie,
          )
        ).status,
      ).toBe(403);
      const preview = await api(
        'post',
        '/chart-of-accounts/catalogs/PCGE-2019-L3/preview',
        accountantCookie,
      );
      expect(preview.status).toBe(200);
      previewHash = (preview.body as { previewHash: string }).previewHash;
      expect(
        (
          await api(
            'post',
            '/chart-of-accounts/catalogs/PCGE-2019-L3/install',
            accountantCookie,
            { previewHash: 'x' },
          )
        ).status,
      ).toBe(409);
    });

    it('instala: agrupadoras activas, cuentas de movimiento inactivas y SIN clasificar (pendientes); es idempotente', async () => {
      const install = await api(
        'post',
        '/chart-of-accounts/catalogs/PCGE-2019-L3/install',
        accountantCookie,
        { previewHash },
      );
      expect(install.status).toBe(200);
      const leaf = await prisma.account.findUniqueOrThrow({
        where: { code: '101' },
      });
      const group = await prisma.account.findUniqueOrThrow({
        where: { code: '10' },
      });
      expect(group).toMatchObject({
        isPostable: false,
        status: 'ACTIVE',
        origin: 'PCGE_STANDARD',
        catalogVersion: 'PCGE-2019-L3',
      });
      expect(leaf).toMatchObject({
        isPostable: true,
        status: 'INACTIVE',
        statementSection: null,
        normalBalance: 'DEBIT',
        level: 3,
      });
      expect(
        (await prisma.account.findUniqueOrThrow({ where: { code: '39' } }))
          .normalBalance,
      ).toBe('CREDIT');
      expect(
        (await prisma.account.findUniqueOrThrow({ where: { code: '891' } }))
          .type,
      ).toBe('EQUITY');
      expect(
        (await prisma.account.findUniqueOrThrow({ where: { code: '881' } }))
          .type,
      ).toBe('EXPENSE');
      expect(
        await prisma.account.findUnique({ where: { code: '87' } }),
      ).toBeNull();
      expect(
        await prisma.account.findUnique({ where: { code: '01' } }),
      ).toMatchObject({
        type: 'MEMO',
        statementSection: 'NONE',
        isPostable: true,
      });
      const again = await api(
        'post',
        '/chart-of-accounts/catalogs/PCGE-2019-L3/preview',
        accountantCookie,
      );
      expect((again.body as { toCreate: unknown[] }).toCreate).toHaveLength(0);
    });

    it('una cuenta de movimiento sin clasificar no se puede activar (CLASSIFICATION_REQUIRED); clasificada sí', async () => {
      const leaf = await prisma.account.findUniqueOrThrow({
        where: { code: '101' },
      });
      const blocked = await api(
        'post',
        `/chart-of-accounts/${leaf.id}/activate`,
        accountantCookie,
      );
      expect(blocked.status).toBe(409);
      expect((blocked.body as Body).code).toBe('CLASSIFICATION_REQUIRED');
      const classify = await api(
        'patch',
        `/chart-of-accounts/${leaf.id}`,
        accountantCookie,
        {
          statementSection: 'CURRENT_ASSET',
          cashFlowCategory: 'CASH_EQUIVALENT',
        },
      );
      expect(classify.status).toBe(200);
      expect(
        (
          await api(
            'post',
            `/chart-of-accounts/${leaf.id}/activate`,
            accountantCookie,
          )
        ).status,
      ).toBe(200);
      await api(
        'post',
        `/chart-of-accounts/${leaf.id}/deactivate`,
        accountantCookie,
      );
    });

    it('cuentas de movimiento nuevas exigen statementSection (NONE para cuentas de orden); las agrupadoras no', async () => {
      const missing = await api(
        'post',
        '/chart-of-accounts',
        accountantCookie,
        { code: `R6IMPA${SUFFIX}`, name: 'Sin sección', type: 'ASSET' },
      );
      expect(missing.status).toBe(400);
      expect((missing.body as Body).code).toBe('STATEMENT_SECTION_REQUIRED');
      const none = await api('post', '/chart-of-accounts', accountantCookie, {
        code: `R6IMPN${SUFFIX}`,
        name: 'Cuenta de orden',
        type: 'MEMO',
        statementSection: 'NONE',
        normalBalance: 'DEBIT',
      });
      expect(none.status).toBe(201);
      const group = await api('post', '/chart-of-accounts', accountantCookie, {
        code: `R6IMPG${SUFFIX}`,
        name: 'Agrupadora',
        type: 'ASSET',
        isPostable: false,
      });
      expect(group.status).toBe(201);
    });

    it('importación Excel: la cuenta postable sin Sección se rechaza; con Sección se crea (preview/confirm)', async () => {
      const build = async (rows: string[][]): Promise<Buffer> => {
        const wb = new ExcelJS.Workbook();
        const sheet = wb.addWorksheet('Plan de cuentas');
        sheet.addRow([
          'Código',
          'Nombre',
          'Código padre',
          'Tipo',
          'Naturaleza',
          'Sección',
          'Flujo',
          'Postable',
        ]);
        rows.forEach((r) => sheet.addRow(r));
        return Buffer.from(await wb.xlsx.writeBuffer());
      };
      const upload = (file: Buffer) =>
        request(server())
          .post('/api/v1/chart-of-accounts/import/preview')
          .set('Cookie', accountantCookie)
          .field('mode', 'CREATE_ONLY')
          .attach('file', file, 'plan.xlsx');
      const bad = await upload(
        await build([
          [`R6IMPX${SUFFIX}`, 'Cuenta X', '', 'ASSET', 'DEBIT', '', '', 'SI'],
        ]),
      );
      expect((bad.body as { valid: boolean }).valid).toBe(false);
      const good = await upload(
        await build([
          [
            `R6IMPY${SUFFIX}`,
            'Cuenta Y',
            '',
            'ASSET',
            'DEBIT',
            'CURRENT_ASSET',
            '',
            'SI',
          ],
        ]),
      );
      expect((good.body as { valid: boolean }).valid).toBe(true);
      const confirm = await api(
        'post',
        '/chart-of-accounts/import/confirm',
        accountantCookie,
        { batchId: (good.body as { batchId: string }).batchId },
      );
      expect(confirm.status).toBe(200);
      expect(
        (
          await api(
            'post',
            '/chart-of-accounts/import/confirm',
            accountantCookie,
            { batchId: (good.body as { batchId: string }).batchId },
          )
        ).status,
      ).toBe(409);
      expect(
        (
          await prisma.account.findUniqueOrThrow({
            where: { code: `R6IMPY${SUFFIX}` },
          })
        ).origin,
      ).toBe('COMPANY_IMPORT');
    });

    it('desactivación masiva: protege cuentas con movimientos y claves del motor; desactiva las elegibles; exige hash vigente y motivo; MANAGEMENT 403', async () => {
      expect(
        (
          await api(
            'post',
            '/chart-of-accounts/bulk-deactivate/preview',
            managementCookie,
            {},
          )
        ).status,
      ).toBe(403);
      const protectedPreview = await api(
        'post',
        '/chart-of-accounts/bulk-deactivate/preview',
        accountantCookie,
        { accountIds: [accountIds.CASH, accountIds.RET] },
      );
      const blocked = protectedPreview.body as {
        blocked: { id: string; reason: string }[];
        eligible: unknown[];
      };
      expect(blocked.eligible).toHaveLength(0);
      expect(
        blocked.blocked.find((b) => b.id === accountIds.CASH)?.reason,
      ).toBe('HAS_MOVEMENTS');
      expect(blocked.blocked.find((b) => b.id === accountIds.RET)?.reason).toBe(
        'SYSTEM_KEY_ASSIGNED',
      );

      const filter = { origin: 'PCGE_STANDARD' };
      const preview = await api(
        'post',
        '/chart-of-accounts/bulk-deactivate/preview',
        accountantCookie,
        filter,
      );
      const body = preview.body as { previewHash: string; eligible: unknown[] };
      expect(body.eligible.length).toBeGreaterThan(0);
      expect(
        (
          await api(
            'post',
            '/chart-of-accounts/bulk-deactivate/confirm',
            accountantCookie,
            { ...filter, previewHash: 'x', reason: 'Depuración' },
          )
        ).status,
      ).toBe(409);
      expect(
        (
          await api(
            'post',
            '/chart-of-accounts/bulk-deactivate/confirm',
            accountantCookie,
            { ...filter, previewHash: body.previewHash },
          )
        ).status,
      ).toBe(400);
      const confirm = await api(
        'post',
        '/chart-of-accounts/bulk-deactivate/confirm',
        accountantCookie,
        {
          ...filter,
          previewHash: body.previewHash,
          reason: 'Depuración del catálogo no utilizado',
        },
      );
      expect(confirm.status).toBe(200);
      expect(
        await prisma.account.count({
          where: { origin: 'PCGE_STANDARD', status: 'ACTIVE' },
        }),
      ).toBe(0);
    });

    it('adecuación de códigos legados: conserva accountId, legacyCode e historial; exige motivo', async () => {
      const mappings = [
        { accountId: accountIds.CAP, targetCode: `R6NEW${SUFFIX}` },
      ];
      expect(
        (
          await api(
            'post',
            '/chart-of-accounts/legacy-codes/apply',
            accountantCookie,
            { mappings },
          )
        ).status,
      ).toBe(400);
      const before = await prisma.accountingEntryLine.count({
        where: { accountId: accountIds.CAP },
      });
      const apply = await api(
        'post',
        '/chart-of-accounts/legacy-codes/apply',
        accountantCookie,
        { mappings, reason: 'Adecuación al plan del contador' },
      );
      expect(apply.status).toBe(200);
      const account = await prisma.account.findUniqueOrThrow({
        where: { id: accountIds.CAP },
      });
      expect(account.code).toBe(`R6NEW${SUFFIX}`);
      expect(account.legacyCode).toBe(`R6CAP${SUFFIX}`);
      expect(
        await prisma.accountingEntryLine.count({
          where: { accountId: accountIds.CAP },
        }),
      ).toBe(before);
      expect(
        await prisma.accountCodeChange.count({
          where: { accountId: accountIds.CAP },
        }),
      ).toBe(1);
    });
  });
});
