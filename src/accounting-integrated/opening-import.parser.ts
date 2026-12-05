import { BadRequestException } from '@nestjs/common';
import { Workbook } from 'exceljs';
import { Readable } from 'node:stream';

export interface OpeningImportRow {
  rowNumber: number;
  sku: string;
  location: string | null;
  quantity: string;
  unitCost: string;
}

const MAX_ROWS = 2000;

function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  if (typeof value === 'object' && 'text' in value) return text(value.text);
  if (typeof value === 'object' && 'result' in value) return text(value.result);
  return '';
}

function header(value: unknown): string {
  return text(value)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

/** Plantilla descargable del saldo inicial valorizado (XLSX). */
export async function buildOpeningTemplate(): Promise<Buffer> {
  const wb = new Workbook();
  const data = wb.addWorksheet('Saldos');
  data.columns = [
    { header: 'sku', key: 'sku', width: 22 },
    { header: 'ubicacion', key: 'ubicacion', width: 22 },
    { header: 'cantidad', key: 'cantidad', width: 14 },
    { header: 'costo_unitario', key: 'costo', width: 16 },
  ];
  data.getRow(1).font = { bold: true };
  data.getColumn('sku').numFmt = '@';
  const help = wb.addWorksheet('Instrucciones');
  for (const line of [
    'Una fila por producto con stock físico aún sin valorizar.',
    'sku: SKU exacto del producto (obligatorio).',
    'ubicacion: opcional, formato ALMACEN/UBICACION (p. ej. MAIN/DEFAULT). Si se indica, debe existir, estar activa y tener stock del producto.',
    'cantidad: mayor que cero, hasta 3 decimales; no puede exceder el stock físico sin valorizar.',
    'costo_unitario: igual o mayor que cero, hasta 6 decimales, en moneda funcional.',
    'La carga nunca crea cantidad: solo asigna costo al stock físico existente.',
  ])
    help.addRow([line]);
  help.getColumn(1).width = 110;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function parseOpeningFile(
  buffer: Buffer,
  fileName: string,
): Promise<OpeningImportRow[]> {
  const wb = new Workbook();
  try {
    const lower = fileName.toLowerCase();
    if (lower.endsWith('.csv')) await wb.csv.read(Readable.from(buffer));
    else if (lower.endsWith('.xlsx'))
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    else throw new BadRequestException('Formato no soportado: use XLSX o CSV');
  } catch (e) {
    if (e instanceof BadRequestException) throw e;
    throw new BadRequestException('No se pudo leer el archivo');
  }
  const sheet = wb.worksheets[0];
  if (sheet === undefined)
    throw new BadRequestException('El archivo no tiene hojas');
  const cols = new Map<string, number>();
  sheet.getRow(1).eachCell((c, i) => cols.set(header(c.value), i));
  const missing = ['sku', 'cantidad', 'costo_unitario'].filter(
    (c) => !cols.has(c),
  );
  if (missing.length > 0)
    throw new BadRequestException(
      `Faltan columnas obligatorias: ${missing.join(', ')}`,
    );
  const rows: OpeningImportRow[] = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const sku = text(row.getCell(cols.get('sku') as number).value);
    const quantity = text(row.getCell(cols.get('cantidad') as number).value);
    const unitCost = text(
      row.getCell(cols.get('costo_unitario') as number).value,
    );
    if (sku === '' && quantity === '' && unitCost === '') continue;
    rows.push({
      rowNumber: r,
      sku,
      location: cols.has('ubicacion')
        ? text(row.getCell(cols.get('ubicacion') as number).value) || null
        : null,
      quantity,
      unitCost,
    });
    if (rows.length > MAX_ROWS)
      throw new BadRequestException(`El archivo supera ${MAX_ROWS} filas`);
  }
  if (rows.length === 0)
    throw new BadRequestException('El archivo no tiene filas');
  return rows;
}
