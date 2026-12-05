import { Injectable } from '@nestjs/common';
import { AccountingSystemKey, Prisma } from '@prisma/client';
import { AccountingIntegrityService } from './accounting-integrity.service';
import { r7ChecklistItems } from '../accounting-integrated/controls.service';

export interface ChecklistItem {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface CloseChecklist {
  blockers: ChecklistItem[];
  warnings: ChecklistItem[];
  canClose: boolean;
}

type Client = Prisma.TransactionClient;

/** Claves del motor que hacen funcionar ventas y cobros (las 6 originales). */
const CORE_KEYS: AccountingSystemKey[] = [
  AccountingSystemKey.CASH,
  AccountingSystemKey.BANK,
  AccountingSystemKey.ACCOUNTS_RECEIVABLE,
  AccountingSystemKey.VAT_PAYABLE,
  AccountingSystemKey.SALES_REVENUE,
  AccountingSystemKey.DISCOUNTS,
];

/** Cuentas de resultado: el cierre anual las salda. */
const RESULT_TYPES = ['REVENUE', 'CONTRA_REVENUE', 'EXPENSE', 'COST'];

/**
 * R6: listas de verificación de cierre mensual y anual. Se evalúan DOS
 * veces: al consultar (informativo) y al cerrar (bajo lock, dentro de la
 * transacción de cierre). Nunca modifican datos.
 */
@Injectable()
export class AccountingCloseChecklistService {
  constructor(private readonly integrity: AccountingIntegrityService) {}

  /** Primer mes del libro (ejercicio ONBOARDING): lo anterior se ignora. */
  async ledgerStartKey(client: Client): Promise<number | null> {
    const rows = await client.$queryRaw<{ key: number | null }[]>(Prisma.sql`
      SELECT MIN(EXTRACT(YEAR FROM ledger_start_date)::int * 12 + EXTRACT(MONTH FROM ledger_start_date)::int) AS key
      FROM fiscal_years WHERE ledger_start_date IS NOT NULL`);
    const key = rows[0]?.key;
    return key === null || key === undefined ? null : Number(key);
  }

  async forPeriod(client: Client, periodId: string): Promise<CloseChecklist> {
    const periods = await client.$queryRaw<{ year: number; month: number }[]>(
      Prisma.sql`SELECT year, month FROM accounting_periods WHERE id = ${periodId}::uuid`,
    );
    const period = periods[0];
    const blockers: ChecklistItem[] = [];
    const warnings: ChecklistItem[] = [];
    if (period === undefined) {
      return { blockers, warnings, canClose: false };
    }
    const key = period.year * 12 + period.month;
    const startKey = await this.ledgerStartKey(client);

    const drafts = await client.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM manual_journal_drafts
      WHERE status = 'DRAFT'
        AND EXTRACT(YEAR FROM accounting_date)::int = ${period.year}
        AND EXTRACT(MONTH FROM accounting_date)::int = ${period.month}`);
    if (drafts.length > 0) {
      blockers.push({
        code: 'DRAFTS_PENDING',
        message: `Hay ${drafts.length} borrador(es) de asiento manual fechados en el periodo; contabilícelos o elimínelos antes de cerrar.`,
        details: { draftIds: drafts.slice(0, 10).map((d) => d.id) },
      });
    }

    const integrity = await this.integrity.runChecks(client, { periodId });
    if (!integrity.ok) {
      blockers.push({
        code: 'INTEGRITY_FINDINGS',
        message:
          'Se detectaron hallazgos de integridad contable en el periodo.',
        details: { findings: integrity.findings },
      });
    }

    const earlier = await client.$queryRaw<{ year: number; month: number }[]>(
      Prisma.sql`
        SELECT year, month FROM accounting_periods
        WHERE status = 'OPEN' AND (year * 12 + month) < ${key}
          AND (${startKey}::int IS NULL OR (year * 12 + month) >= ${startKey}::int)
        ORDER BY year, month`,
    );
    if (earlier.length > 0) {
      blockers.push({
        code: 'EARLIER_PERIOD_OPEN',
        message:
          'Los periodos deben cerrarse en orden cronológico: hay periodos anteriores abiertos.',
        details: {
          periods: earlier.map(
            (p) => `${p.year}-${String(p.month).padStart(2, '0')}`,
          ),
        },
      });
    }

    const purchaseDrafts = await client.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM purchase_invoices
      WHERE status = 'DRAFT'
        AND EXTRACT(YEAR FROM accounting_date)::int = ${period.year}
        AND EXTRACT(MONTH FROM accounting_date)::int = ${period.month}`);
    if (purchaseDrafts.length > 0) {
      warnings.push({
        code: 'PURCHASE_INVOICE_DRAFTS',
        message: `Hay ${purchaseDrafts.length} factura(s) de compra en borrador con fecha contable en el mes.`,
        details: { invoiceIds: purchaseDrafts.slice(0, 10).map((d) => d.id) },
      });
    }

    // R7: conciliaciones y procesos pendientes (depreciación, revaluación, extractos).
    const r7 = await r7ChecklistItems(
      client,
      'MONTH',
      `${period.year}-${String(period.month).padStart(2, '0')}`,
      period,
    );
    blockers.push(...r7.blockers);
    warnings.push(...r7.warnings);

    await this.commonWarnings(
      client,
      warnings,
      new Date(Date.UTC(period.year, period.month, 0)),
    );
    return { blockers, warnings, canClose: blockers.length === 0 };
  }

  async forFiscalYear(
    client: Client,
    fiscalYearId: string,
  ): Promise<CloseChecklist & { year: number }> {
    const years = await client.$queryRaw<{ year: number }[]>(
      Prisma.sql`SELECT year FROM fiscal_years WHERE id = ${fiscalYearId}::uuid`,
    );
    const year = years[0]?.year ?? 0;
    const blockers: ChecklistItem[] = [];
    const warnings: ChecklistItem[] = [];
    const startKey = await this.ledgerStartKey(client);

    const open = await client.$queryRaw<{ month: number; status: string }[]>(
      Prisma.sql`
        SELECT month, status::text AS status FROM accounting_periods
        WHERE fiscal_year_id = ${fiscalYearId}::uuid AND month < 12 AND status = 'OPEN'
          AND (${startKey}::int IS NULL OR (year * 12 + month) >= ${startKey}::int)
        ORDER BY month`,
    );
    if (open.length > 0) {
      blockers.push({
        code: 'EARLIER_PERIOD_OPEN',
        message:
          'Ciérrelos en orden cronológico antes del cierre anual (enero a noviembre).',
        details: { months: open.map((p) => p.month) },
      });
    }
    const december = await client.$queryRaw<{ status: string }[]>(Prisma.sql`
      SELECT status::text AS status FROM accounting_periods
      WHERE fiscal_year_id = ${fiscalYearId}::uuid AND month = 12`);
    if (december[0] !== undefined && december[0].status === 'CLOSED') {
      blockers.push({
        code: 'DECEMBER_ALREADY_CLOSED',
        message:
          'Diciembre está cerrado: debe permanecer abierto para recibir los asientos de cierre anual.',
      });
    }

    const drafts = await client.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM manual_journal_drafts
      WHERE status = 'DRAFT' AND EXTRACT(YEAR FROM accounting_date)::int = ${year}`);
    if (drafts.length > 0) {
      blockers.push({
        code: 'DRAFTS_PENDING',
        message: `Hay ${drafts.length} borrador(es) de asiento manual del ejercicio sin contabilizar.`,
        details: { draftIds: drafts.slice(0, 10).map((d) => d.id) },
      });
    }

    const integrity = await this.integrity.runChecks(client, { fiscalYearId });
    if (!integrity.ok) {
      blockers.push({
        code: 'INTEGRITY_FINDINGS',
        message:
          'Se detectaron hallazgos de integridad contable en el ejercicio.',
        details: { findings: integrity.findings },
      });
    }

    const unclassified = await client.$queryRaw<
      { code: string; name: string }[]
    >(
      Prisma.sql`
        SELECT DISTINCT a.code, a.name FROM chart_of_accounts a
        JOIN accounting_entry_lines l ON l.account_id = a.id
        JOIN accounting_entries e ON e.id = l.entry_id
        JOIN accounting_periods p ON p.id = e.period_id
        WHERE p.fiscal_year_id = ${fiscalYearId}::uuid
          AND a.type::text IN (${Prisma.join(RESULT_TYPES)})
          AND (a.statement_section IS NULL OR a.statement_section = 'NONE')
        ORDER BY a.code`,
    );
    if (unclassified.length > 0) {
      blockers.push({
        code: 'UNCLASSIFIED_RESULT_ACCOUNTS',
        message:
          'Hay cuentas de resultado con movimiento sin sección de estado financiero; clasifíquelas antes de cerrar.',
        details: { accounts: unclassified },
      });
    }

    const closingKeys = await client.$queryRaw<
      { system_key: string }[]
    >(Prisma.sql`
      SELECT system_key::text FROM chart_of_accounts
      WHERE system_key IN ('INCOME_SUMMARY', 'RETAINED_EARNINGS')
        AND status = 'ACTIVE' AND is_postable`);
    const held = new Set(closingKeys.map((r) => r.system_key));
    const missing = [
      AccountingSystemKey.INCOME_SUMMARY,
      AccountingSystemKey.RETAINED_EARNINGS,
    ].filter((k) => !held.has(k));
    if (missing.length > 0) {
      blockers.push({
        code: 'CLOSING_KEYS_UNMAPPED',
        message: `Falta asignar ${missing.join(', ')} a una cuenta activa y postable.`,
        details: { missingKeys: missing },
      });
    }

    // R7 (D-12): el cierre anual bloquea diferencias de conciliación sin explicación o materiales.
    const r7 = await r7ChecklistItems(client, 'YEAR', String(year));
    blockers.push(...r7.blockers);
    warnings.push(...r7.warnings);

    await this.commonWarnings(
      client,
      warnings,
      new Date(Date.UTC(year, 11, 31)),
    );
    return { year, blockers, warnings, canClose: blockers.length === 0 };
  }

  private async commonWarnings(
    client: Client,
    warnings: ChecklistItem[],
    cutoff: Date,
  ): Promise<void> {
    const contrary = await client.$queryRaw<
      { code: string; balance: string }[]
    >(
      Prisma.sql`
        SELECT a.code, SUM(l.debit_amount - l.credit_amount)::text AS balance
        FROM chart_of_accounts a
        JOIN accounting_entry_lines l ON l.account_id = a.id
        JOIN accounting_entries e ON e.id = l.entry_id
        WHERE e.accounting_date <= ${cutoff}::date
        GROUP BY a.id, a.code, a.normal_balance
        HAVING (a.normal_balance = 'DEBIT' AND SUM(l.debit_amount - l.credit_amount) < 0)
            OR (a.normal_balance = 'CREDIT' AND SUM(l.debit_amount - l.credit_amount) > 0)
        ORDER BY a.code LIMIT 20`,
    );
    if (contrary.length > 0) {
      warnings.push({
        code: 'CONTRARY_BALANCES',
        message: 'Hay cuentas con saldo contrario a su naturaleza.',
        details: { accounts: contrary },
      });
    }

    const held = await client.$queryRaw<{ system_key: string }[]>(Prisma.sql`
      SELECT system_key::text FROM chart_of_accounts
      WHERE system_key IS NOT NULL AND status = 'ACTIVE' AND is_postable`);
    const heldKeys = new Set(held.map((r) => r.system_key));
    const unmapped = CORE_KEYS.filter((k) => !heldKeys.has(k));
    if (unmapped.length > 0) {
      warnings.push({
        code: 'CORE_KEYS_UNMAPPED',
        message: `Claves del motor sin cuenta activa asignada: ${unmapped.join(', ')}.`,
        details: { missingKeys: unmapped },
      });
    }
  }
}
