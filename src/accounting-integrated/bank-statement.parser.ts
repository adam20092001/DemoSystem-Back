import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Workbook } from 'exceljs';
import { Readable } from 'node:stream';

export interface BankRow {
  date: string;
  description: string;
  reference?: string;
  amount: Prisma.Decimal;
}

const MAX_ROWS = 5000;

function scalarText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  )
    return String(value);
  return '';
}

function normalizeHeader(value: unknown): string {
  return scalarText(value)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase();
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object' && 'text' in value)
    return scalarText(value.text).trim();
  return scalarText(value).trim();
}

function parseDate(value: unknown, line: number): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = cellText(value);
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (m !== null) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (m !== null)
    return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  throw new BadRequestException(
    `Fila ${line}: fecha inválida (use AAAA-MM-DD o DD/MM/AAAA)`,
  );
}

function parseAmount(value: unknown, line: number): Prisma.Decimal {
  const raw =
    typeof value === 'number'
      ? String(value)
      : cellText(value).replace(/\s/g, '');
  const cleaned = raw.replace(/,/g, '');
  if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned))
    throw new BadRequestException(
      `Fila ${line}: monto inválido (use un número con signo y hasta 2 decimales)`,
    );
  const amount = new Prisma.Decimal(cleaned);
  if (amount.isZero())
    throw new BadRequestException(`Fila ${line}: el monto no puede ser cero`);
  return amount;
}

/**
 * R7 (D-13): plantilla estándar de extracto bancario. Columnas (encabezados sin distinguir
 * mayúsculas ni tildes): fecha, descripcion, referencia (opcional), monto (con signo: abonos
 * positivos, cargos negativos). Acepta CSV o XLSX. Valida todas las filas antes de devolver.
 */
export async function parseBankStatement(
  buffer: Buffer,
  fileName: string,
): Promise<BankRow[]> {
  const wb = new Workbook();
  const lower = fileName.toLowerCase();
  try {
    if (lower.endsWith('.csv')) await wb.csv.read(Readable.from(buffer));
    else if (lower.endsWith('.xlsx'))
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    else throw new BadRequestException('Formato no soportado: use CSV o XLSX');
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    throw new BadRequestException('No se pudo leer el archivo del extracto');
  }
  const sheet = wb.worksheets[0];
  if (sheet === undefined)
    throw new BadRequestException('El archivo no tiene hojas');
  const header = sheet.getRow(1);
  const cols = new Map<string, number>();
  header.eachCell((cell, col) => cols.set(normalizeHeader(cell.value), col));
  const required = ['fecha', 'descripcion', 'monto'];
  const missing = required.filter((c) => !cols.has(c));
  if (missing.length > 0)
    throw new BadRequestException(
      `Faltan columnas obligatorias: ${missing.join(', ')}`,
    );
  const rows: BankRow[] = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const desc = cellText(row.getCell(cols.get('descripcion') as number).value);
    const dateRaw = row.getCell(cols.get('fecha') as number).value;
    if (
      desc === '' &&
      (dateRaw === null || dateRaw === undefined || cellText(dateRaw) === '')
    )
      continue;
    if (desc === '')
      throw new BadRequestException(`Fila ${r}: la descripción es obligatoria`);
    rows.push({
      date: parseDate(dateRaw, r),
      description: desc,
      reference: cols.has('referencia')
        ? cellText(row.getCell(cols.get('referencia') as number).value) ||
          undefined
        : undefined,
      amount: parseAmount(row.getCell(cols.get('monto') as number).value, r),
    });
    if (rows.length > MAX_ROWS)
      throw new BadRequestException(`El extracto supera ${MAX_ROWS} filas`);
  }
  if (rows.length === 0)
    throw new BadRequestException('El extracto no tiene filas');
  return rows;
}
