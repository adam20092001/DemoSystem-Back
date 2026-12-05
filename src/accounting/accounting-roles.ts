import { ForbiddenException } from '@nestjs/common';
import { RoleName } from '@prisma/client';

/**
 * R6 (D8): roles que administran el dominio contable de Nivel 1 (plan de
 * cuentas, clasificación, importaciones, periodos, ejercicios, saldos
 * iniciales). ACCOUNTANT recibe estas operaciones de su competencia sin
 * administración de usuarios ni configuración general. MANAGEMENT solo lee.
 */
export const ACCOUNTING_MANAGE_ROLES = [
  RoleName.ADMIN,
  RoleName.ACCOUNTANT,
] as const;

export const ACCOUNTING_READ_ROLES = [
  RoleName.ADMIN,
  RoleName.MANAGEMENT,
  RoleName.ACCOUNTANT,
] as const;

export function canManageAccounting(role: RoleName): boolean {
  return (ACCOUNTING_MANAGE_ROLES as readonly RoleName[]).includes(role);
}

export function canReadAccounting(role: RoleName): boolean {
  return (ACCOUNTING_READ_ROLES as readonly RoleName[]).includes(role);
}

export function assertCanManageAccounting(role: RoleName): void {
  if (!canManageAccounting(role)) {
    throw new ForbiddenException(
      'No tiene permisos para administrar la contabilidad',
    );
  }
}

export function assertCanReadAccounting(role: RoleName): void {
  if (!canReadAccounting(role)) {
    throw new ForbiddenException(
      'No tiene permisos para consultar la contabilidad',
    );
  }
}

/** Solo ADMIN: reapertura de ejercicios y desasignación de claves centrales. */
export function assertIsAdmin(role: RoleName, what: string): void {
  if (role !== RoleName.ADMIN) {
    throw new ForbiddenException(`Solo ADMIN puede ${what}`);
  }
}
