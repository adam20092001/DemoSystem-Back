/* eslint-disable */
/**
 * PROCEDIMIENTO MANUAL (R7): valida la ruta de migración 43 → última con historia sintética real.
 *  1. Crea la base HIST con las 43 migraciones históricas (SQL de prisma/migrations, sin tocarlas).
 *  2. Copia desde SRC (base descartable poblada por seed-history.manual-spec.ts) SOLO las columnas que existían en
 *     el esquema 43, deshabilitando triggers durante la carga y rehabilitándolos antes de migrar.
 *  3. Toma una huella (conteo + md5 por tabla sobre las columnas históricas), aplica las migraciones nuevas y repite.
 * Uso: node test/manual-r7-history/migrate-history.js   (contenedor Docker `r7_disposable_pg`; solo bases descartables)
 */
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const C = 'r7_disposable_pg';
const USER = 'pos_test_user';
const SRC = 'pos_db_test_r7src';
const HIST = 'pos_db_test_r7hist';
const LAST_HISTORIC = '20261201000200_r6_accounting_integrity_triggers';

function psql(db, sql, opts = {}) {
  return execFileSync('docker', ['exec', '-i', C, 'psql', '-U', USER, '-d', db, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8', maxBuffer: 1 << 28, ...opts }).trim();
}
function psqlFile(db, file) {
  const r = spawnSync('docker', ['exec', '-i', C, 'psql', '-U', USER, '-d', db, '-v', 'ON_ERROR_STOP=1', '-q'], { input: fs.readFileSync(file), encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`Fallo ${file}: ${r.stderr.slice(0, 600)}`);
}
function columns(db, table) {
  return psql(db, `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='${table}' ORDER BY ordinal_position`).split('\n').filter(Boolean);
}
function tables(db) {
  return psql(db, `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name <> '_prisma_migrations' ORDER BY 1`).split('\n').filter(Boolean);
}

const migDir = path.join(__dirname, '..', '..', 'prisma', 'migrations');
const all = fs.readdirSync(migDir).filter((d) => /^\d/.test(d)).sort();
const historic = all.filter((d) => d <= LAST_HISTORIC);
const fresh = all.filter((d) => d > LAST_HISTORIC);
console.log(`Migraciones históricas: ${historic.length}; nuevas: ${fresh.length} (${fresh.join(', ')})`);

execFileSync('docker', ['exec', C, 'psql', '-U', USER, '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${HIST};`, '-c', `CREATE DATABASE ${HIST};`]);
for (const d of historic) psqlFile(HIST, path.join(migDir, d, 'migration.sql'));
console.log(`Esquema histórico creado (${historic.length} migraciones).`);

const histTables = tables(HIST);
const srcTables = new Set(tables(SRC));
const copied = {};
for (const t of histTables) psql(HIST, `ALTER TABLE "${t}" DISABLE TRIGGER ALL`);
// Los datos que siembran las propias migraciones se reemplazan por los de la base origen (misma historia).
psql(HIST, `TRUNCATE ${histTables.map((t) => `"${t}"`).join(', ')}`);
for (const t of histTables) {
  if (!srcTables.has(t)) continue;
  const common = columns(HIST, t).filter((c) => columns(SRC, t).includes(c));
  const list = common.map((c) => `"${c}"`).join(',');
  const where = t === 'payment_methods' ? ' WHERE NOT is_system' : '';
  const out = execFileSync('docker', ['exec', C, 'psql', '-U', USER, '-d', SRC, '-c', `COPY (SELECT ${list} FROM "${t}"${where}) TO STDOUT`], { maxBuffer: 1 << 28 });
  if (out.length === 0) continue;
  const r = spawnSync('docker', ['exec', '-i', C, 'psql', '-U', USER, '-d', HIST, '-v', 'ON_ERROR_STOP=1', '-c', `COPY "${t}"(${list}) FROM STDIN`], { input: out, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`Carga de ${t}: ${r.stderr.slice(0, 400)}`);
  copied[t] = Number(psql(HIST, `SELECT count(*) FROM "${t}"`));
}
for (const t of histTables) psql(HIST, `ALTER TABLE "${t}" ENABLE TRIGGER ALL`);
console.log('Historia cargada en tablas:', Object.entries(copied).filter(([, n]) => n > 0).map(([t, n]) => `${t}=${n}`).join(', '));

function fingerprint() {
  const fp = {};
  for (const t of histTables) {
    const cols = columns(HIST, t).filter((c) => columns(SRC, t).includes(c) || copied[t] === undefined);
    // Solo columnas históricas (las que existían antes de migrar): se fijan una vez.
    fp[t] = cols;
  }
  return fp;
}
const histCols = {};
for (const t of histTables) histCols[t] = columns(HIST, t);
function snapshot() {
  const out = {};
  for (const t of histTables) {
    const list = histCols[t].map((c) => `"${c}"`).join(',');
    out[t] = psql(HIST, `SELECT count(*) || ':' || COALESCE(md5(string_agg(row(${list})::text, '|' ORDER BY row(${list})::text)), '-') FROM "${t}"`);
  }
  return out;
}
void fingerprint;
const before = snapshot();
for (const d of fresh) psqlFile(HIST, path.join(migDir, d, 'migration.sql'));
console.log('Migraciones nuevas aplicadas sobre la historia.');
const after = snapshot();
const diffs = histTables.filter((t) => before[t] !== after[t]);
console.log(`Tablas históricas comparadas: ${histTables.length}; con cambios en sus columnas históricas: ${diffs.length}`);
for (const t of diffs) console.log('  DIFERENCIA', t, before[t], '=>', after[t]);

const checks = {
  'asientos (conteo)': `SELECT count(*) FROM accounting_entries`,
  'asientos descuadrados': `SELECT count(*) FROM (SELECT entry_id FROM accounting_entry_lines GROUP BY entry_id HAVING SUM(debit_amount) <> SUM(credit_amount)) x`,
  'asientos R7 creados retroactivamente': `SELECT count(*) FROM accounting_entries WHERE source_type::text IN ('CUSTOMER_ADVANCE','CUSTOMER_ADVANCE_REFUND','SALES_ADJUSTMENT','SUPPLIER_ADVANCE','SUPPLIER_ADVANCE_REFUND','PURCHASE_ADJUSTMENT','IMPORT_CAPITALIZATION','INVENTORY_ADJUSTMENT','INVENTORY_OPENING','TREASURY','FX_REVALUATION','DEPRECIATION','FIXED_ASSET_DISPOSAL','PURCHASE_RETURN')`,
  'capas FIFO / ajustes de costo / cuentas financieras / activos (deben ser 0)': `SELECT (SELECT count(*) FROM inventory_cost_layers) + (SELECT count(*) FROM inventory_cost_adjustments) + (SELECT count(*) FROM financial_accounts) + (SELECT count(*) FROM fixed_assets) + (SELECT count(*) FROM treasury_transactions)`,
  'pagos con cuenta financiera o moneda original (deben ser 0)': `SELECT count(*) FROM payments WHERE financial_account_id IS NOT NULL OR original_amount IS NOT NULL`,
  'facturas de compra con modo distinto de CREDIT (deben ser 0)': `SELECT count(*) FROM purchase_invoices WHERE payment_mode <> 'CREDIT'`,
  'valorizaciones históricas (conteo)': `SELECT count(*) FROM inventory_valuations`,
  'stock consolidado = saldos por ubicación (diferencias)': `SELECT count(*) FROM products p WHERE p.stock_current <> COALESCE((SELECT SUM(quantity) FROM stock_balances b WHERE b.product_id = p.id), 0)`,
  'movimientos con ubicación histórica NULL conservados': `SELECT count(*) FROM inventory_movements WHERE location_id IS NULL`,
  'métodos de pago de sistema nuevos': `SELECT count(*) FROM payment_methods WHERE is_system`,
  'periodos / ejercicios': `SELECT (SELECT count(*) FROM accounting_periods) || ' / ' || (SELECT count(*) FROM fiscal_years)`,
};
for (const [label, sql] of Object.entries(checks)) console.log(`  ${label}: ${psql(HIST, sql)}`);
fs.writeFileSync(path.join(__dirname, '.history-result.json'), JSON.stringify({ copied, diffs, checks: Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, psql(HIST, v)])) }, null, 2));
console.log(diffs.length === 0 ? 'RESULTADO: historia preservada (huellas idénticas).' : 'RESULTADO: HAY DIFERENCIAS.');
