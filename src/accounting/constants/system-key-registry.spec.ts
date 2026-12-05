import { AccountingSystemKey } from '@prisma/client';
import { SYSTEM_KEY_REGISTRY } from './system-key-registry';

describe('SYSTEM_KEY_REGISTRY', () => {
  it('cubre exactamente cada valor del enum AccountingSystemKey (18)', () => {
    const enumValues = Object.values(AccountingSystemKey).sort();
    const registered = SYSTEM_KEY_REGISTRY.map((d) => d.key).sort();
    expect(registered).toEqual(enumValues);
    expect(registered).toHaveLength(18);
  });

  it('no repite claves y toda clave declara tipos compatibles', () => {
    const keys = SYSTEM_KEY_REGISTRY.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const def of SYSTEM_KEY_REGISTRY) {
      expect(def.compatibleTypes.length).toBeGreaterThan(0);
    }
  });

  it('INCOME_SUMMARY admite las cuentas de determinación del resultado (89x, patrimonio) y RETAINED_EARNINGS la 59x', () => {
    const def = (k: string) => SYSTEM_KEY_REGISTRY.find((d) => d.key === k)!;
    expect(def('INCOME_SUMMARY').compatibleTypes).toEqual(['EQUITY']);
    expect(def('RETAINED_EARNINGS').compatibleTypes).toEqual(['EQUITY']);
  });
});
