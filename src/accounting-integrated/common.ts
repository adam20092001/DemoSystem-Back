import { ForbiddenException } from '@nestjs/common';
import { Prisma, RoleName } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AccountingBusinessConflictException } from '../accounting/accounting-errors';

/** R7: roles de contabilidad integrada. ADMIN y ACCOUNTANT administran; MANAGEMENT lee. */
export const R7_ACCOUNTING_WRITE: readonly RoleName[] = [
  RoleName.ADMIN,
  RoleName.ACCOUNTANT,
];
export const R7_ACCOUNTING_READ: readonly RoleName[] = [
  RoleName.ADMIN,
  RoleName.ACCOUNTANT,
  RoleName.MANAGEMENT,
];
export const R7_PURCHASING_WRITE: readonly RoleName[] = [
  RoleName.ADMIN,
  RoleName.ACCOUNTANT,
  RoleName.PURCHASING,
];
export const R7_PURCHASING_READ: readonly RoleName[] = [
  RoleName.ADMIN,
  RoleName.ACCOUNTANT,
  RoleName.MANAGEMENT,
  RoleName.PURCHASING,
];

export function assertRole(
  role: RoleName,
  allowed: readonly RoleName[],
  what: string,
): void {
  if (!allowed.includes(role)) {
    throw new ForbiddenException(`No tiene permisos para ${what}`);
  }
}

export const ZERO = new Prisma.Decimal(0);

export function dec(value: Prisma.Decimal.Value): Prisma.Decimal {
  return new Prisma.Decimal(value);
}

export function round2(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** Importe en moneda funcional a partir de un importe en moneda extranjera y su tipo de cambio. */
export function toBase(
  amount: Prisma.Decimal,
  rate: Prisma.Decimal | null,
): Prisma.Decimal {
  return rate === null ? amount : round2(amount.mul(rate));
}

/**
 * Número correlativo transaccional (nunca fuera de la transacción del llamador): un único
 * UPSERT ... RETURNING toma el lock de fila y se revierte junto con el documento.
 */
export async function nextDocumentNumber(
  tx: Prisma.TransactionClient,
  kind: string,
  prefix: string,
): Promise<string> {
  const rows = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
    INSERT INTO accounting_document_counters (kind, last_number, updated_at)
    VALUES (${kind}, 1, CURRENT_TIMESTAMP)
    ON CONFLICT (kind) DO UPDATE
      SET last_number = accounting_document_counters.last_number + 1, updated_at = CURRENT_TIMESTAMP
    RETURNING last_number AS n
  `);
  return `${prefix}-${String(rows[0].n).padStart(6, '0')}`;
}

export function newId(): string {
  return randomUUID();
}

export function businessConflict(
  message: string,
  code: string,
): AccountingBusinessConflictException {
  return new AccountingBusinessConflictException(message, code);
}

export function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function parseDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

/** Fecha de negocio de hoy en America/Lima (YYYY-MM-DD). */
export function todayLima(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Lima',
  }).format(new Date());
}
