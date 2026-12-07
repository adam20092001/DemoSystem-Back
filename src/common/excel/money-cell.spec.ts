import { Workbook } from 'exceljs';
import { readMoneyCell } from './money-cell';

const amount = (value: unknown, signed = false): string => {
  const result = readMoneyCell(value, { signed });
  return result.kind === 'AMOUNT'
    ? result.amount.toFixed(2)
    : result.kind === 'ERROR'
      ? result.code
      : 'EMPTY';
};

describe('readMoneyCell', () => {
  it('lee el valor numérico de un .xlsx real, sin importar su formato visual', async () => {
    const wb = new Workbook();
    const sheet = wb.addWorksheet('x');
    sheet.addRow([1.5, 1500, 0.1 + 0.2]);
    sheet.getCell('A1').numFmt = '#.##0,00';
    sheet.getCell('B1').numFmt = '"S/" #,##0.00';
    const loaded = new Workbook();
    await loaded.xlsx.load(await wb.xlsx.writeBuffer());
    const row = loaded.worksheets[0].getRow(1);
    expect(amount(row.getCell(1).value)).toBe('1.50');
    expect(amount(row.getCell(2).value)).toBe('1500.00');
    expect(amount(row.getCell(3).value)).toBe('0.30');
  });

  it.each([
    ['1.50', '1.50'],
    [' 1500 ', '1500.00'],
    ['0', '0.00'],
    ['999999999999.99', '999999999999.99'],
    [{ richText: [{ text: '12' }, { text: '.5' }] }, '12.50'],
  ])('acepta el texto inequívoco %p', (value, expected) => {
    expect(amount(value)).toBe(expected);
  });

  it.each([
    '1,50',
    '1,500.00',
    '1.500,00',
    '1.500',
    '1 500',
    '.5',
    '5.',
    '+5',
    '1e3',
    'S/ 10',
    '-10',
    '(10)',
  ])('rechaza el texto ambiguo o inválido %p', (value) => {
    expect(amount(value)).toBe('INVALID_AMOUNT');
  });

  it.each([
    [1.005, 'INVALID_AMOUNT'],
    [-1, 'INVALID_AMOUNT'],
    [Number.NaN, 'INVALID_AMOUNT'],
    [true, 'INVALID_AMOUNT'],
    [new Date('2026-01-01T00:00:00Z'), 'INVALID_AMOUNT'],
    [{ formula: 'A1+B1', result: 5 }, 'FORMULA_NOT_ALLOWED'],
    [{ sharedFormula: 'A1', result: 5 }, 'FORMULA_NOT_ALLOWED'],
    [{ error: '#REF!' }, 'CELL_ERROR'],
    [1e12, 'AMOUNT_OUT_OF_RANGE'],
    [1e21, 'AMOUNT_OUT_OF_RANGE'],
    ['1000000000000', 'AMOUNT_OUT_OF_RANGE'],
  ])('rechaza %p con %s', (value, code) => {
    expect(amount(value)).toBe(code);
  });

  it('distingue celda vacía e informa el valor recibido', () => {
    expect(amount(null)).toBe('EMPTY');
    expect(amount('   ')).toBe('EMPTY');
    expect(readMoneyCell('1,50')).toMatchObject({ received: '1,50' });
    expect(readMoneyCell({ error: '#N/A' })).toMatchObject({
      received: '#N/A',
    });
  });

  it('admite signo solo cuando se pide', () => {
    expect(amount('-25.40', true)).toBe('-25.40');
    expect(amount(-25.4, true)).toBe('-25.40');
    expect(amount(-1e12, true)).toBe('AMOUNT_OUT_OF_RANGE');
  });
});
