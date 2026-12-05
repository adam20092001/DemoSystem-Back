import { PrismaClient } from '@prisma/client';
import { assertVerifiedE2eTarget } from './e2e-database-target';

/**
 * R6: los asientos contables son inmutables en PostgreSQL (triggers de la
 * migración 43: sin UPDATE/DELETE/TRUNCATE ni líneas posteriores). Las suites
 * E2E necesitan retirar su propio residuo, así que este cliente — que SOLO
 * existe para la base descartable verificada por la guardia — ejecuta las
 * mutaciones directas de asientos/líneas dentro de una transacción que
 * deshabilita los triggers USER de esas dos tablas y los rehabilita al
 * terminar (si algo falla, el DDL transaccional revierte y los triggers
 * quedan activos). Nada de esto existe en el código de producción.
 *
 * Borrar un periodo también retira su historial de eventos (FK RESTRICT).
 */
const IMMUTABLE_MODELS = new Set(['AccountingEntry', 'AccountingEntryLine']);
const MUTATING_OPERATIONS = new Set([
  'update',
  'updateMany',
  'delete',
  'deleteMany',
  'upsert',
]);

function lowerFirst(value: string): string {
  return value.charAt(0).toLowerCase() + value.slice(1);
}

export function createTestPrismaClient() {
  const target = assertVerifiedE2eTarget();
  const base = new PrismaClient({ datasourceUrl: target.connectionString });
  return base.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (model === 'AccountingPeriod' && operation.startsWith('delete')) {
            return base.$transaction(async (tx) => {
              const where =
                (args as { where?: Record<string, unknown> }).where ?? {};
              await tx.accountingPeriodEvent.deleteMany({
                where: { period: where },
              });
              const delegate = tx.accountingPeriod as unknown as Record<
                string,
                (a: unknown) => Promise<unknown>
              >;
              return delegate[operation](args);
            });
          }
          if (
            IMMUTABLE_MODELS.has(model) &&
            MUTATING_OPERATIONS.has(operation)
          ) {
            return base.$transaction(async (tx) => {
              await tx.$executeRawUnsafe(
                'ALTER TABLE accounting_entry_lines DISABLE TRIGGER USER',
              );
              await tx.$executeRawUnsafe(
                'ALTER TABLE accounting_entries DISABLE TRIGGER USER',
              );
              const delegate = (
                tx as unknown as Record<
                  string,
                  Record<string, (a: unknown) => Promise<unknown>>
                >
              )[lowerFirst(model)];
              const result = await delegate[operation](args);
              await tx.$executeRawUnsafe(
                'ALTER TABLE accounting_entry_lines ENABLE TRIGGER USER',
              );
              await tx.$executeRawUnsafe(
                'ALTER TABLE accounting_entries ENABLE TRIGGER USER',
              );
              return result;
            });
          }
          return query(args);
        },
      },
    },
  }) as unknown as PrismaClient;
}
