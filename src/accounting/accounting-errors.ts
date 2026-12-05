import { ConflictException } from '@nestjs/common';
import { AccountingSystemKey } from '@prisma/client';

/**
 * R6: errores de negocio estables del dominio contable (409 con código y,
 * cuando aplica, detalles estructurados). Los 500 quedan solo para
 * invariantes realmente rotos.
 */
function coded(
  message: string,
  code: string,
  details?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    message,
    code,
    kind: 'GENERAL',
    ...(details !== undefined ? { details } : {}),
  };
}

/** Falta la cuenta contable asignada a una o varias claves del motor. */
export class AccountingMappingMissingException extends ConflictException {
  constructor(missingKeys: AccountingSystemKey[], context?: string) {
    super(
      coded(
        `No se puede contabilizar: falta la asignación contable de ${missingKeys.join(', ')}.${context !== undefined ? ` ${context}` : ''} ` +
          'ADMIN o ACCOUNTANT deben asignar una cuenta activa y postable compatible a cada clave ' +
          '(PATCH /api/v1/chart-of-accounts/system-keys/:systemKey).',
        'ACCOUNTING_MAPPING_MISSING',
        { missingKeys },
      ),
    );
  }
}

export class PeriodClosedException extends ConflictException {
  constructor(year: number, month: number) {
    super(
      coded(
        `No se puede contabilizar: el periodo contable ${year}-${String(month).padStart(2, '0')} está cerrado`,
        'PERIOD_CLOSED',
      ),
    );
  }
}

export class FiscalYearClosedException extends ConflictException {
  constructor(year: number) {
    super(
      coded(
        `No se puede contabilizar: el ejercicio contable ${year} está cerrado`,
        'FISCAL_YEAR_CLOSED',
      ),
    );
  }
}

/** Genérico con código estable (sin detalles). */
export class AccountingBusinessConflictException extends ConflictException {
  constructor(
    message: string,
    code: string,
    details?: Record<string, unknown>,
  ) {
    super(coded(message, code, details));
  }
}
