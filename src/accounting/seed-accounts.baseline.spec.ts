import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * R6: el seed solo CREA las cuentas de sistema ausentes. No debe sobrescribir
 * código/nombre/tipo (adecuación de códigos legados) ni restaurar una clave
 * desasignada a propósito. Se valida sobre el fuente de prisma/seed.ts (es un
 * script con efectos al importarse, mismo criterio que seed-payment-methods).
 */
describe('prisma/seed.ts — cuentas de sistema (R6)', () => {
  const source = readFileSync(join(__dirname, '../../prisma/seed.ts'), 'utf-8');
  const start = source.indexOf('async function seedAccounts');
  const body = source.slice(
    start,
    source.indexOf('Métodos de pago dinámicos baseline', start),
  );

  it('no hace upsert (nunca reescribe una cuenta existente)', () => {
    expect(body).not.toContain('account.upsert');
    expect(body).not.toMatch(/update:\s*\{\s*code/);
  });

  it('considera clave, código vigente y código legado antes de crear', () => {
    expect(body).toContain('systemKey: account.systemKey');
    expect(body).toContain('legacyCode: account.code');
    expect(body).toContain('code: account.code');
  });
});
