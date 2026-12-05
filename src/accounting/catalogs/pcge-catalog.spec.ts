import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface CatalogAccount {
  code: string;
  name: string;
  type: string;
  normalBalance: string;
  postable?: boolean;
  statementSection?: string | null;
}

/**
 * R6: integridad del catálogo PCGE 2019 versionado en el repositorio
 * (procedencia, checksum, jerarquía por prefijo y ausencia de clasificación
 * financiera inventada).
 */
describe('catálogo PCGE-2019-L3', () => {
  const dir = __dirname;
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf-8')) as {
    catalogs: { version: string; file: string; sha256: string }[];
  };
  const entry = index.catalogs.find((c) => c.version === 'PCGE-2019-L3')!;
  const raw = readFileSync(join(dir, entry.file), 'utf-8').split('\r').join('');
  const file = JSON.parse(raw) as {
    source: { title: string; resolution: string; url: string };
    accounts: CatalogAccount[];
  };

  it('el checksum del índice coincide con el contenido', () => {
    expect(createHash('sha256').update(raw).digest('hex')).toBe(entry.sha256);
  });

  it('declara su procedencia oficial', () => {
    expect(file.source.title).toContain('Plan Contable General Empresarial');
    expect(file.source.resolution).toContain('002-2019-EF/30');
    expect(file.source.url).toContain('PCGE_2019.pdf');
  });

  const byCode = (c: string) => file.accounts.find((a) => a.code === c);

  it('tiene 9 elementos (0 a 8), 82 cuentas y 322 subcuentas con códigos únicos', () => {
    const byLen = (n: number) =>
      file.accounts.filter((a) => a.code.length === n);
    expect(byLen(1)).toHaveLength(9);
    expect(byLen(2)).toHaveLength(82); // 74 del catálogo + 8 cuentas de orden
    expect(byLen(3)).toHaveLength(322);
    expect(new Set(file.accounts.map((a) => a.code)).size).toBe(413);
  });

  it('no inventa el elemento 9 (depende de cada entidad) ni la cuenta 87 (plan anterior)', () => {
    expect(file.accounts.some((a) => a.code.startsWith('9'))).toBe(false);
    expect(byCode('87')).toBeUndefined();
  });

  it('elemento 8 (saldos intermediarios) no se confunde con el elemento 0 (cuentas de orden)', () => {
    expect(byCode('8')?.type).toBe('MEMO');
    expect(byCode('0')?.name).toBe('CUENTAS DE ORDEN');
    for (const c of ['80', '81', '82', '83', '84', '85', '851']) {
      expect(byCode(c)?.type).toBe('MEMO');
    }
    for (const c of ['01', '02', '03', '04', '06', '07', '08', '09']) {
      expect(byCode(c)).toMatchObject({
        type: 'MEMO',
        statementSection: 'NONE',
      });
    }
    expect(['01', '04'].map((c) => byCode(c)?.normalBalance)).toEqual([
      'DEBIT',
      'DEBIT',
    ]);
    expect(['06', '09'].map((c) => byCode(c)?.normalBalance)).toEqual([
      'CREDIT',
      'CREDIT',
    ]);
  });

  it('88 Impuesto a la renta es gasto (entra al resultado y al cierre); 89 es patrimonio', () => {
    for (const c of ['88', '881', '882']) {
      expect(byCode(c)).toMatchObject({
        type: 'EXPENSE',
        normalBalance: 'DEBIT',
      });
    }
    for (const c of ['89', '891']) {
      expect(byCode(c)).toMatchObject({
        type: 'EQUITY',
        normalBalance: 'CREDIT',
      });
    }
    expect(byCode('892')).toMatchObject({
      type: 'EQUITY',
      normalBalance: 'DEBIT',
    });
  });

  it('cuentas correctoras con naturaleza contraria a su elemento', () => {
    for (const c of ['19', '195', '29', '291', '36', '367', '39', '395']) {
      expect(byCode(c)).toMatchObject({
        type: 'ASSET',
        normalBalance: 'CREDIT',
      });
    }
    for (const c of ['502', '512', '592']) {
      expect(byCode(c)).toMatchObject({
        type: 'EQUITY',
        normalBalance: 'DEBIT',
      });
    }
    expect(byCode('74')?.type).toBe('CONTRA_REVENUE');
    expect(byCode('69')?.type).toBe('COST');
  });

  it('toda cuenta y subcuenta tiene su padre por prefijo dentro del catálogo', () => {
    const codes = new Set(file.accounts.map((a) => a.code));
    for (const a of file.accounts.filter((x) => x.code.length > 1)) {
      expect(codes.has(a.code.slice(0, -1))).toBe(true);
    }
  });

  it('solo las cuentas de orden / saldos intermedios (MEMO) traen sección NONE; las reales quedan pendientes', () => {
    for (const a of file.accounts) {
      if (a.type === 'MEMO') {
        expect(a.statementSection).toBe('NONE');
      } else {
        expect(a.statementSection ?? null).toBeNull();
      }
    }
  });

  it('denominaciones oficiales de referencia', () => {
    const name = (c: string) => file.accounts.find((a) => a.code === c)?.name;
    expect(name('101')).toBe('Caja');
    expect(name('104')).toBe('Cuentas corrientes en instituciones financieras');
    expect(name('69')).toBe('COSTO DE VENTAS');
    expect(name('891')).toBe('Utilidad');
    expect(name('881')).toBe('Impuesto a las ganancias – Corriente');
  });
});
