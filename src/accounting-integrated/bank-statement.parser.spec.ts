import { Workbook } from 'exceljs';
import { parseBankStatement } from './bank-statement.parser';

const csv = (...lines: string[]): Buffer =>
  Buffer.from(
    ['fecha,descripcion,referencia,monto', ...lines].join('\n'),
    'utf8',
  );

describe('parseBankStatement', () => {
  it('CSV: importes positivos y negativos con punto decimal', async () => {
    const rows = await parseBankStatement(
      csv(
        '2026-01-05,Abono,A1,1500.50',
        '06/01/2026,Cargo,"B-2",-25.40',
        '2026-01-07,"Pago, con coma",C3,10',
      ),
      'x.csv',
    );
    expect(rows.map((r) => [r.date, r.amount.toFixed(2)])).toEqual([
      ['2026-01-05', '1500.50'],
      ['2026-01-06', '-25.40'],
      ['2026-01-07', '10.00'],
    ]);
  });

  it('CSV: fecha, descripción y referencia se leen como antes (huella anti-duplicados)', async () => {
    const [row] = await parseBankStatement(
      csv('2026-01-05,Abono,000123,5.00'),
      'x.csv',
    );
    expect(row).toMatchObject({
      date: '2026-01-05',
      description: 'Abono',
      reference: '123',
    });
  });

  it.each(['"1,50"', '"1,500.00"', '1.500', '1e3', 'abc', '', '0'])(
    'CSV: rechaza el monto %s indicando fila y columna',
    async (value) => {
      await expect(
        parseBankStatement(csv(`2026-01-05,Abono,A1,${value}`), 'x.csv'),
      ).rejects.toThrow(/Fila 2, columna monto \(celda D2\)/);
    },
  );

  it('CSV: un decimal con coma sin comillas no se trunca', async () => {
    await expect(
      parseBankStatement(csv('2026-01-05,Abono,A1,1,50'), 'x.csv'),
    ).rejects.toThrow(/más columnas que el encabezado/);
  });

  it('informa todas las filas con monto inválido', async () => {
    await expect(
      parseBankStatement(
        csv('2026-01-05,A,,"1,5"', '2026-01-06,B,,"2,5"'),
        'x.csv',
      ),
    ).rejects.toThrow(/Fila 2.*Fila 3/);
  });

  it('XLSX: usa el valor numérico y rechaza texto ambiguo y fórmulas', async () => {
    const build = async (amount: unknown): Promise<Buffer> => {
      const wb = new Workbook();
      const sheet = wb.addWorksheet('x');
      sheet.addRow(['fecha', 'descripcion', 'referencia', 'monto']);
      sheet.addRow(['2026-01-05', 'Mov', null, amount]);
      sheet.getCell('D2').numFmt = '#.##0,00';
      return Buffer.from(await wb.xlsx.writeBuffer());
    };
    const [row] = await parseBankStatement(await build(-1.5), 'x.xlsx');
    expect(row.amount.toFixed(2)).toBe('-1.50');
    for (const bad of ['1,50', { formula: '1+1', result: 2 }])
      await expect(
        parseBankStatement(await build(bad), 'x.xlsx'),
      ).rejects.toThrow(/celda D2/);
  });
});
