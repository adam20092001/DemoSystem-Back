import { Prisma } from '@prisma/client';

/** Máximo valor absoluto representable en Decimal(14,2). */
export const MAX_MONEY = new Prisma.Decimal('999999999999.99');

/** Dígitos significativos que Excel conserva en una celda numérica. */
const EXCEL_SIGNIFICANT_DIGITS = 15;
const MAX_RECEIVED_LENGTH = 60;

export type MoneyCellErrorCode =
  | 'INVALID_AMOUNT'
  | 'AMOUNT_OUT_OF_RANGE'
  | 'FORMULA_NOT_ALLOWED'
  | 'CELL_ERROR';

export type MoneyCellResult =
  | { kind: 'EMPTY' }
  | { kind: 'AMOUNT'; amount: Prisma.Decimal }
  | {
      kind: 'ERROR';
      code: MoneyCellErrorCode;
      reason: string;
      received: string;
    };

function property(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function isFormula(value: unknown): boolean {
  return (
    property(value, 'formula') !== undefined ||
    property(value, 'sharedFormula') !== undefined
  );
}

/** Texto de una celda de texto (plano, enriquecido o hipervínculo); null si no es texto. */
function textOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  const rich = property(value, 'richText');
  if (Array.isArray(rich))
    return rich.map((part) => textOf(property(part, 'text')) ?? '').join('');
  const text = property(value, 'text');
  return text === undefined ? null : textOf(text);
}

/** Representación del valor recibido para mensajes de error. */
export function describeCellValue(value: unknown): string {
  let out: string;
  const text = textOf(value);
  if (text !== null) out = text;
  else if (value === null || value === undefined) out = '';
  else if (value instanceof Date)
    out = Number.isNaN(value.getTime())
      ? 'fecha inválida'
      : value.toISOString().slice(0, 10);
  else if (typeof value === 'number' || typeof value === 'boolean')
    out = String(value);
  else if (isFormula(value)) {
    const formula =
      property(value, 'formula') ?? property(value, 'sharedFormula');
    out = `=${typeof formula === 'string' ? formula : ''}`;
  } else {
    const error = property(value, 'error');
    out = typeof error === 'string' ? error : 'valor no reconocido';
  }
  return out.length > MAX_RECEIVED_LENGTH
    ? `${out.slice(0, MAX_RECEIVED_LENGTH)}…`
    : out;
}

/**
 * Lee el importe de una celda según su TIPO real (nunca según su formato
 * visual) sin eliminar separadores ni redondear:
 * - numérica: el valor almacenado, a la precisión de Excel (15 dígitos);
 * - texto: solo dígitos con punto decimal opcional y hasta 2 decimales;
 * - fórmula, error de Excel, fecha o booleano: se rechaza.
 */
export function readMoneyCell(
  value: unknown,
  options: { signed?: boolean } = {},
): MoneyCellResult {
  const fail = (code: MoneyCellErrorCode, reason: string): MoneyCellResult => ({
    kind: 'ERROR',
    code,
    reason,
    received: describeCellValue(value),
  });
  if (value === null || value === undefined) return { kind: 'EMPTY' };
  if (isFormula(value))
    return fail(
      'FORMULA_NOT_ALLOWED',
      'No se admiten fórmulas; escriba el valor',
    );
  if (property(value, 'error') !== undefined)
    return fail('CELL_ERROR', 'La celda contiene un error de Excel');
  if (value instanceof Date)
    return fail('INVALID_AMOUNT', 'La celda es una fecha, no un importe');
  if (typeof value === 'boolean')
    return fail('INVALID_AMOUNT', 'La celda es un valor lógico, no un importe');

  let amount: Prisma.Decimal;
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      return fail('INVALID_AMOUNT', 'El número no es válido');
    amount = new Prisma.Decimal(value.toPrecision(EXCEL_SIGNIFICANT_DIGITS));
    if (amount.decimalPlaces() > 2)
      return fail('INVALID_AMOUNT', 'Tiene más de 2 decimales');
  } else {
    const raw = textOf(value);
    if (raw === null)
      return fail('INVALID_AMOUNT', 'Tipo de celda no admitido');
    const text = raw.trim();
    if (text === '') return { kind: 'EMPTY' };
    if (text.includes(','))
      return fail(
        'INVALID_AMOUNT',
        'No use comas: el separador decimal es el punto y no se admiten separadores de miles',
      );
    if (!/^-?\d+(\.\d+)?$/.test(text))
      return fail(
        'INVALID_AMOUNT',
        'Formato no válido: use solo dígitos y punto decimal (p. ej. 1500.50)',
      );
    if ((text.split('.')[1]?.length ?? 0) > 2)
      return fail('INVALID_AMOUNT', 'Tiene más de 2 decimales');
    amount = new Prisma.Decimal(text);
  }
  if (amount.isZero()) return { kind: 'AMOUNT', amount: new Prisma.Decimal(0) };
  if (!options.signed && amount.isNegative())
    return fail('INVALID_AMOUNT', 'No se admiten importes negativos');
  if (amount.abs().greaterThan(MAX_MONEY))
    return fail(
      'AMOUNT_OUT_OF_RANGE',
      `Supera el máximo permitido (${MAX_MONEY.toFixed(2)})`,
    );
  return { kind: 'AMOUNT', amount };
}
