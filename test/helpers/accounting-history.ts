import { Prisma, PrismaClient } from '@prisma/client';

/**
 * R6: SOLO PARA PRUEBAS sobre la base descartable verificada. Ejecuta `fn`
 * dentro de una transacción con los triggers USER de asientos/líneas
 * deshabilitados (y rehabilitados al terminar; si algo falla, el DDL
 * transaccional revierte y quedan activos). Sirve para fixtures que insertan
 * filas crudas (por ejemplo, las que prueban CHECK individuales de la base)
 * y que no pueden construir el asiento completo de una vez. Nunca se usa en
 * código de producción.
 */
export async function withAccountingTriggersDisabled<T>(
  prisma: PrismaClient,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      'ALTER TABLE accounting_entry_lines DISABLE TRIGGER USER',
    );
    await tx.$executeRawUnsafe(
      'ALTER TABLE accounting_entries DISABLE TRIGGER USER',
    );
    const result = await fn(tx);
    await tx.$executeRawUnsafe(
      'ALTER TABLE accounting_entry_lines ENABLE TRIGGER USER',
    );
    await tx.$executeRawUnsafe(
      'ALTER TABLE accounting_entries ENABLE TRIGGER USER',
    );
    return result;
  });
}

/**
 * R6: toda cuenta de movimiento nueva exige `statementSection`. Los fixtures
 * E2E que crean cuentas sintéticas la declaran con este mapa tipo -> sección
 * (solo para datos de prueba; nunca se usa para clasificar cuentas reales).
 */
export function defaultSectionForType(type: string): string {
  switch (type) {
    case 'ASSET':
      return 'CURRENT_ASSET';
    case 'LIABILITY':
      return 'CURRENT_LIABILITY';
    case 'EQUITY':
      return 'EQUITY_OTHER';
    case 'REVENUE':
    case 'CONTRA_REVENUE':
      return 'REVENUE_OPERATING';
    case 'COST':
      return 'COST_OF_SALES';
    case 'MEMO':
      return 'NONE';
    default:
      return 'EXPENSE_ADMIN';
  }
}
