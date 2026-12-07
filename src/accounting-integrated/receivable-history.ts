import { BadRequestException } from '@nestjs/common';
import {
  addCalendarDays,
  businessToday,
  isValidDateOnly,
  toPrismaDate,
} from '../common/date/business-date';

/**
 * Reglas puras de fecha de cuentas por cobrar. Todas las fechas son días
 * calendario de negocio en America/Lima (YYYY-MM-DD).
 */
export const AGING_BUCKETS = [
  'NOT_DUE',
  'D1_30',
  'D31_60',
  'D61_90',
  'D90_PLUS',
  'NO_DUE_DATE',
] as const;

export type AgingBucket = (typeof AGING_BUCKETS)[number];

/** Fecha opcional de un parámetro de consulta: ausente o vacía = undefined. */
export function optionalDateParam(
  value: unknown,
  name: string,
): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !isValidDateOnly(value))
    throw new BadRequestException(
      `${name} debe ser una fecha YYYY-MM-DD válida`,
    );
  return value;
}

/**
 * Tramo de antigüedad de una deuda a la fecha de corte. Sin vencimiento
 * pactado nunca se considera vencida.
 */
export function agingFor(
  asOf: string,
  dueDate: string | null,
): { bucket: AgingBucket; daysPastDue: number | null } {
  if (dueDate === null) return { bucket: 'NO_DUE_DATE', daysPastDue: null };
  const days = Math.round(
    (toPrismaDate(asOf).getTime() - toPrismaDate(dueDate).getTime()) / 86400000,
  );
  const bucket: AgingBucket =
    days <= 0
      ? 'NOT_DUE'
      : days <= 30
        ? 'D1_30'
        : days <= 60
          ? 'D31_60'
          : days <= 90
            ? 'D61_90'
            : 'D90_PLUS';
  return { bucket, daysPastDue: Math.max(days, 0) };
}

/** Vencimiento = día de venta en Lima + plazo (nunca el día UTC). */
export function dueDateFromTerms(confirmedAt: Date, days: number): string {
  return addCalendarDays(businessToday(confirmedAt), days);
}
