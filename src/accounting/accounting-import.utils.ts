import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { FieldValidationException } from '../common/errors/error-contract';
import { describeCellValue } from '../common/excel/money-cell';

/** Límites de seguridad de los archivos de importación contable (R6). */
export const ACCOUNTING_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const ACCOUNTING_IMPORT_MAX_ROWS = 5000;
export const ACCOUNTING_IMPORT_BATCH_TTL_MS = 30 * 60 * 1000;

export interface ImportRowError {
  row: number;
  field: string;
  code: string;
  message: string;
  /** Referencia de la celda (p. ej. B4) y valor recibido, cuando aplica. */
  cell?: string;
  received?: string;
}

export interface ParsedImportRow {
  /** Número de fila en la hoja (1 = encabezado). */
  row: number;
  cells: Record<string, string>;
  /** Solo con `keepRawValues`: valor tipado y referencia de cada celda. */
  raw: Record<string, ExcelJS.CellValue>;
  addresses: Record<string, string>;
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
 *
 * Con `keepRawValues`, las filas de datos conservan el valor tipado de cada
 * celda y NO se rechaza el archivo completo por una fórmula: el llamador
 * debe validar cada celda (incluidas fórmulas y errores) e informarla.
 */
export async function parseAccountingXlsx(
  buffer: Buffer,
  expectedHeaders: readonly string[],
  options: { keepRawValues?: boolean } = {},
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
    const raw: Record<string, ExcelJS.CellValue> = {};
    const addresses: Record<string, string> = {};
    let any = false;
    expectedHeaders.forEach((header, i) => {
      const cell = row.getCell(i + 1);
      let text: string;
      if (options.keepRawValues) {
        raw[header] = cell.value;
        addresses[header] = cell.address;
        text = describeCellValue(cell.value).trim();
      } else {
        text = cellText(cell);
      }
      cells[header] = text;
      if (text !== '') {
        any = true;
      }
    });
    if (any) {
      rows.push({ row: r, cells, raw, addresses });
    }
  }
  return rows;
}
