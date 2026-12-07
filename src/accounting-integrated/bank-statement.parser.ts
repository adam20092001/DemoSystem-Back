import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Workbook } from 'exceljs';
import { Readable } from 'node:stream';
import { readMoneyCell } from '../common/excel/money-cell';

export interface BankRow {
  date: string;
  description: string;
  reference?: string;
  amount: Prisma.Decimal;
}

const MAX_ROWS = 5000;
const MAX_REPORTED_ERRORS = 10;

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

/** Importe con signo de una celda; devuelve el motivo si no es válido. */
function parseAmount(
  value: unknown,
  cell: string,
  line: number,
): Prisma.Decimal | string {
  const result = readMoneyCell(value, { signed: true });
  const where = `Fila ${line}, columna monto (celda ${cell})`;
  if (result.kind === 'EMPTY') return `${where}: el monto es obligatorio`;
  if (result.kind === 'ERROR')
    return `${where}, valor "${result.received}": ${result.reason}`;
  if (result.amount.isZero()) return `${where}: el monto no puede ser cero`;
  return result.amount;
}

/**
 * Lee el archivo como libro. `rawCsv` conserva el texto original de cada celda
 * de un CSV: la conversión automática de ExcelJS leería `1.500` como 1.5.
 */
async function loadWorkbook(
  buffer: Buffer,
  fileName: string,
  rawCsv = false,
): Promise<Workbook> {
  const wb = new Workbook();
  const lower = fileName.toLowerCase();
  try {
    if (lower.endsWith('.csv'))
      await wb.csv.read(
        Readable.from(buffer),
        rawCsv
          ? { map: (value: string) => (value === '' ? null : value) }
          : undefined,
      );
    else if (lower.endsWith('.xlsx'))
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    else throw new BadRequestException('Formato no soportado: use CSV o XLSX');
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    throw new BadRequestException('No se pudo leer el archivo del extracto');
  }
  return wb;
}

/**
 * R7 (D-13): plantilla estándar de extracto bancario. Columnas (encabezados sin distinguir
 * mayúsculas ni tildes): fecha, descripcion, referencia (opcional), monto (con signo: abonos
 * positivos, cargos negativos; punto decimal, sin separadores de miles). Acepta CSV
 * (delimitado por comas) o XLSX. Valida todas las filas antes de devolver.
 */
export async function parseBankStatement(
  buffer: Buffer,
  fileName: string,
): Promise<BankRow[]> {
  const isCsv = fileName.toLowerCase().endsWith('.csv');
  // Fecha, descripción y referencia se leen como siempre (la huella anti-duplicados
  // de extractos ya importados depende de ello); el monto, del texto original.
  const wb = await loadWorkbook(buffer, fileName);
  const amounts = isCsv ? await loadWorkbook(buffer, fileName, true) : wb;
  const sheet = wb.worksheets[0];
  const amountSheet = amounts.worksheets[0];
  if (sheet === undefined || amountSheet === undefined)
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
  const lastColumn = Math.max(...cols.values());
  const rows: BankRow[] = [];
  const errors: string[] = [];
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
    // Un `1,50` sin comillas en CSV se parte en dos columnas: nunca se acepta.
    if (isCsv)
      amountSheet.getRow(r).eachCell((cell, col) => {
        if (col > lastColumn && cell.value !== null)
          throw new BadRequestException(
            `Fila ${r}: tiene más columnas que el encabezado. Use el punto como separador decimal y entrecomille los textos con comas`,
          );
      });
    const amountCell = amountSheet
      .getRow(r)
      .getCell(cols.get('monto') as number);
    const amount = parseAmount(amountCell.value, amountCell.address, r);
    if (typeof amount === 'string') {
      errors.push(amount);
      continue;
    }
    rows.push({
      date: parseDate(dateRaw, r),
      description: desc,
      reference: cols.has('referencia')
        ? cellText(row.getCell(cols.get('referencia') as number).value) ||
          undefined
        : undefined,
      amount,
    });
    if (rows.length > MAX_ROWS)
      throw new BadRequestException(`El extracto supera ${MAX_ROWS} filas`);
  }
  if (errors.length > 0) {
    const shown = errors.slice(0, MAX_REPORTED_ERRORS).join('; ');
    const more = errors.length - MAX_REPORTED_ERRORS;
    throw new BadRequestException(
      more > 0 ? `${shown}; y ${more} error(es) más` : shown,
    );
  }
  if (rows.length === 0)
    throw new BadRequestException('El extracto no tiene filas');
  return rows;
}
