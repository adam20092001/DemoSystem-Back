import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { FieldValidationException } from '../common/errors/error-contract';

/** Límites de seguridad de los archivos de importación contable (R6). */
export const ACCOUNTING_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const ACCOUNTING_IMPORT_MAX_ROWS = 5000;
export const ACCOUNTING_IMPORT_BATCH_TTL_MS = 30 * 60 * 1000;

export interface ImportRowError {
  row: number;
  field: string;
  code: string;
  message: string;
}

export interface ParsedImportRow {
  /** Número de fila en la hoja (1 = encabezado). */
  row: number;
  cells: Record<string, string>;
}

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function cellText(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'object' && !(value instanceof Date)) {
    // Fórmulas, hipervínculos y texto enriquecido: nunca se ejecutan ni se aceptan.
    if ('formula' in value || 'sharedFormula' in value) {
      throw new FieldValidationException(
        ['El archivo contiene fórmulas; solo se admiten valores'],
        [
          {
            field: `row${cell.row}`,
            code: 'FORMULA_NOT_ALLOWED',
            type: 'FORMAT',
            message: `Celda ${cell.address}: las fórmulas no están permitidas`,
          },
        ],
      );
    }
    if ('richText' in value) {
      return value.richText
        .map((part) => part.text)
        .join('')
        .trim();
    }
    if ('text' in value) {
      return String(value.text).trim();
    }
    return '';
  }
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).trim();
}

/**
 * Lee la primera hoja de un .xlsx y exige los encabezados esperados (en
 * orden, sin distinguir mayúsculas). Valida la firma real del archivo (ZIP
 * OOXML), tamaño y cantidad de filas; rechaza fórmulas.
 */
export async function parseAccountingXlsx(
  buffer: Buffer,
  expectedHeaders: readonly string[],
): Promise<ParsedImportRow[]> {
  if (buffer.length === 0) {
    throw new BadRequestException('El archivo está vacío');
  }
  if (buffer.length > ACCOUNTING_IMPORT_MAX_BYTES) {
    throw new BadRequestException('El archivo supera el máximo de 2 MB');
  }
  if (
    buffer.length < 4 ||
    buffer[0] !== 0x50 ||
    buffer[1] !== 0x4b ||
    buffer[2] !== 0x03 ||
    buffer[3] !== 0x04
  ) {
    throw new BadRequestException('El archivo no es un .xlsx válido');
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch {
    throw new BadRequestException('El archivo no es un .xlsx válido');
  }
  const sheet = workbook.worksheets[0];
  if (sheet === undefined) {
    throw new BadRequestException('El archivo no contiene hojas');
  }
  if (sheet.rowCount - 1 > ACCOUNTING_IMPORT_MAX_ROWS) {
    throw new BadRequestException(
      `El archivo supera el máximo de ${ACCOUNTING_IMPORT_MAX_ROWS} filas`,
    );
  }

  const headerRow = sheet.getRow(1);
  const headers = expectedHeaders.map((_, i) =>
    cellText(headerRow.getCell(i + 1)).toLowerCase(),
  );
  const expected = expectedHeaders.map((h) => h.toLowerCase());
  if (headers.some((h, i) => h !== expected[i])) {
    throw new FieldValidationException(
      [`Encabezados esperados: ${expectedHeaders.join(', ')}`],
      [
        {
          field: 'file',
          code: 'INVALID_TEMPLATE',
          type: 'FORMAT',
          message: `La primera fila debe contener: ${expectedHeaders.join(', ')}`,
        },
      ],
    );
  }

  const rows: ParsedImportRow[] = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const cells: Record<string, string> = {};
    let any = false;
    expectedHeaders.forEach((header, i) => {
      const text = cellText(row.getCell(i + 1));
      cells[header] = text;
      if (text !== '') {
        any = true;
      }
    });
    if (any) {
      rows.push({ row: r, cells });
    }
  }
  return rows;
}

/** Decimal de hasta 2 posiciones; null si no es válido. */
export function parseMoneyCell(text: string): string | null {
  const t = text.replace(/\s/g, '').replace(/,/g, '');
  if (t === '') {
    return '0.00';
  }
  if (!/^\d+(\.\d{1,2})?$/.test(t)) {
    return null;
  }
  const [intPart, frac = ''] = t.split('.');
  return `${intPart}.${frac.padEnd(2, '0')}`;
}
