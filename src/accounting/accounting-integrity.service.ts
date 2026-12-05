import { Injectable } from '@nestjs/common';
import { Prisma, RoleName } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { assertCanReadAccounting } from './accounting-roles';

export interface IntegrityFinding {
  code: string;
  description: string;
  count: number;
  /** Hasta 10 ids de ejemplo. */
  samples: string[];
}

export interface IntegrityReport {
  checkedAt: string;
  scope: { periodId: string | null; fiscalYearId: string | null };
  ok: boolean;
  findings: IntegrityFinding[];
}

type RawClient = Pick<Prisma.TransactionClient, '$queryRaw'>;

interface IdRow {
  id: string;
}

const SAMPLE_LIMIT = 10;

/**
 * R6: verificación de integridad contable de SOLO LECTURA. Nunca corrige ni
 * escribe: informa hallazgos para que el contador decida. Los triggers de
 * integridad (migración 43) solo protegen filas nuevas; esta herramienta es
 * la forma de revisar el histórico previo antes de desplegar.
 */
@Injectable()
export class AccountingIntegrityService {
  constructor(private readonly prisma: PrismaService) {}

  async check(
    requesterRole: RoleName,
    scope: { periodId?: string; fiscalYearId?: string } = {},
  ): Promise<IntegrityReport> {
    assertCanReadAccounting(requesterRole);
    return this.prisma.$transaction((tx) => this.runChecks(tx, scope), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
  }

  /** Reutilizable por los checklists de cierre (misma conexión/transacción). */
  async runChecks(
    client: RawClient,
    scope: { periodId?: string; fiscalYearId?: string } = {},
  ): Promise<IntegrityReport> {
    const filterFor = (alias: string): Prisma.Sql => {
      const col = Prisma.raw(`${alias}.period_id`);
      return scope.periodId !== undefined
        ? Prisma.sql`AND ${col} = ${scope.periodId}::uuid`
        : scope.fiscalYearId !== undefined
          ? Prisma.sql`AND ${col} IN (SELECT id FROM accounting_periods WHERE fiscal_year_id = ${scope.fiscalYearId}::uuid)`
          : Prisma.empty;
    };
    const periodFilter = filterFor('e');

    const findings: IntegrityFinding[] = [];
    const push = async (
      code: string,
      description: string,
      query: Prisma.Sql,
    ): Promise<void> => {
      const rows = await client.$queryRaw<IdRow[]>(query);
      if (rows.length > 0) {
        findings.push({
          code,
          description,
          count: rows.length,
          samples: rows.slice(0, SAMPLE_LIMIT).map((r) => r.id),
        });
      }
    };

    await push(
      'UNBALANCED_ENTRIES',
      'Asientos cuyo total Debe no iguala al total Haber',
      Prisma.sql`
        SELECT e.id FROM accounting_entries e
        JOIN accounting_entry_lines l ON l.entry_id = e.id
        WHERE TRUE ${periodFilter}
        GROUP BY e.id HAVING SUM(l.debit_amount) <> SUM(l.credit_amount)`,
    );
    await push(
      'ENTRIES_WITHOUT_ENOUGH_LINES',
      'Asientos con menos de 2 líneas',
      Prisma.sql`
        SELECT e.id FROM accounting_entries e
        LEFT JOIN accounting_entry_lines l ON l.entry_id = e.id
        WHERE TRUE ${periodFilter}
        GROUP BY e.id HAVING COUNT(l.id) < 2`,
    );
    await push(
      'DATE_OUT_OF_PERIOD',
      'Asientos cuya fecha contable no pertenece al mes/año de su periodo',
      Prisma.sql`
        SELECT e.id FROM accounting_entries e
        JOIN accounting_periods p ON p.id = e.period_id
        WHERE (EXTRACT(YEAR FROM e.accounting_date)::int <> p.year
            OR EXTRACT(MONTH FROM e.accounting_date)::int <> p.month) ${periodFilter}`,
    );
    await push(
      'JOURNAL_NUMBER_GAPS',
      'Periodos cuya numeración de asientos tiene huecos o no coincide con el contador',
      Prisma.sql`
        SELECT p.id FROM accounting_periods p
        LEFT JOIN accounting_entries e ON e.period_id = p.id
        WHERE TRUE ${
          scope.periodId !== undefined
            ? Prisma.sql`AND p.id = ${scope.periodId}::uuid`
            : scope.fiscalYearId !== undefined
              ? Prisma.sql`AND p.fiscal_year_id = ${scope.fiscalYearId}::uuid`
              : Prisma.empty
        }
        GROUP BY p.id, p.last_journal_number
        HAVING COUNT(e.id) <> COALESCE(MAX(e.journal_number), 0)
            OR COALESCE(MAX(e.journal_number), 0) <> p.last_journal_number`,
    );
    await push(
      'REVERSAL_NOT_EXACT_INVERSE',
      'Reversiones que no invierten exactamente las líneas de su original',
      Prisma.sql`
        SELECT r.id FROM accounting_entries r
        JOIN accounting_entries e ON e.id = r.reverses_entry_id
        WHERE r.event_type = 'REVERSAL' ${filterFor('r')}
          AND EXISTS (
            SELECT 1 FROM (
              SELECT account_id, SUM(debit_amount - credit_amount) AS net
              FROM (
                SELECT account_id, debit_amount, credit_amount FROM accounting_entry_lines WHERE entry_id = r.id
                UNION ALL
                SELECT account_id, debit_amount, credit_amount FROM accounting_entry_lines WHERE entry_id = e.id
              ) u GROUP BY account_id
            ) s WHERE s.net <> 0
          )`,
    );
    await push(
      'POSTABLE_ACCOUNT_WITH_CHILDREN',
      'Cuentas postables que tienen cuentas hijas (riesgo de doble conteo jerárquico)',
      Prisma.sql`
        SELECT a.id FROM chart_of_accounts a
        WHERE a.is_postable AND EXISTS (SELECT 1 FROM chart_of_accounts c WHERE c.parent_id = a.id)`,
    );
    await push(
      'POSTED_AFTER_PERIOD_CLOSE',
      'Asientos registrados después del cierre vigente de su periodo',
      Prisma.sql`
        SELECT e.id FROM accounting_entries e
        JOIN accounting_periods p ON p.id = e.period_id
        WHERE p.status = 'CLOSED' AND p.closed_at IS NOT NULL
          AND e.created_at > p.closed_at
          AND (p.reopened_at IS NULL OR p.reopened_at < p.closed_at) ${periodFilter}`,
    );

    return {
      checkedAt: new Date().toISOString(),
      scope: {
        periodId: scope.periodId ?? null,
        fiscalYearId: scope.fiscalYearId ?? null,
      },
      ok: findings.length === 0,
      findings,
    };
  }
}
