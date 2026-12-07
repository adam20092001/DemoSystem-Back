import { computeControls } from './controls.calculator';
import { periodCutoff, r7ChecklistItems } from './controls.service';

/** Libro abierto el 2025-12-31: solo se consulta el asiento de apertura. */
const client = {
  accountingEntry: {
    findFirst: jest.fn().mockResolvedValue({
      accountingDate: new Date('2025-12-31T00:00:00.000Z'),
    }),
  },
  accountingSettings: { findUnique: jest.fn().mockResolvedValue(null) },
  controlException: { findMany: jest.fn().mockResolvedValue([]) },
} as unknown as Parameters<typeof computeControls>[0];

describe('conciliaciones al corte', () => {
  it.each([
    ['2026-02', '2026-02-28'],
    ['2028-02', '2028-02-29'],
    ['2026-11', '2026-11-30'],
    ['2026', '2026-12-31'],
  ])('el periodo %s corta el %s', (key, cutoff) => {
    expect(periodCutoff(key)).toBe(cutoff);
  });

  it('antes de la apertura no inventa saldos: INSUFFICIENT_HISTORY en los seis', async () => {
    const controls = await computeControls(client, '2025-11-30');
    expect(controls.map((c) => c.control)).toEqual([
      'RECEIVABLES',
      'PAYABLES',
      'INVENTORY',
      'TREASURY',
      'FIXED_ASSETS',
      'IMPORT_COSTS',
    ]);
    for (const control of controls)
      expect(control).toMatchObject({
        status: 'INSUFFICIENT_HISTORY',
        auxiliary: null,
        ledger: null,
        difference: null,
      });
  });

  it('el checklist lo advierte en lugar de darlo por conciliado', async () => {
    const result = await r7ChecklistItems(client, 'MONTH', '2025-11');
    expect(result.blockers).toEqual([]);
    expect(result.warnings).toMatchObject([
      { code: 'CONTROL_HISTORY_INSUFFICIENT' },
    ]);
  });
});
