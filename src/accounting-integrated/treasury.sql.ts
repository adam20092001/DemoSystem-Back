/**
 * R7 (E): libro unificado de tesorería. NO es una tabla paralela: es una VISTA de solo lectura sobre
 * los documentos que ya mueven efectivo (cobros, pagos a proveedor, anticipos y sus devoluciones,
 * movimientos de tesorería y cobros por venta de activos). Cada documento aparece una sola vez como
 * original y, si fue anulado, una vez más como reversión con su propia fecha.
 *
 * Los instantes (paid_at, cancelled_at) se guardan en UTC sin zona: se convierten a UTC y de ahí a Lima.
 *
 * Columnas: kind, source_id, fa_id (cuenta financiera), day, amount (en la moneda de la cuenta,
 * con signo ya aplicado), base (equivalente en moneda funcional, con signo), description, reference,
 * user_id (quien registró), is_reversal.
 */
export const TREASURY_LEDGER_SQL = `
  SELECT 'PAYMENT'::text AS kind, p.id AS source_id, p.financial_account_id AS fa_id,
         ((p.paid_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Lima')::date AS day,
         COALESCE(p.original_amount, p.amount) AS amount, p.amount AS base,
         'Cobro de venta'::text AS description, p.reference AS reference,
         p.created_by_user_id AS user_id, false AS is_reversal
  FROM payments p WHERE p.financial_account_id IS NOT NULL
  UNION ALL
  SELECT 'PAYMENT', p.id, p.financial_account_id,
         ((p.cancelled_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Lima')::date,
         -COALESCE(p.original_amount, p.amount), -p.amount,
         'Anulación de cobro de venta', p.reference, p.created_by_user_id, true
  FROM payments p WHERE p.financial_account_id IS NOT NULL AND p.status = 'CANCELLED'
  UNION ALL
  SELECT 'SUPPLIER_PAYMENT', s.id, s.financial_account_id, s.payment_date,
         -s.amount, -s.base_amount, 'Pago a proveedor', s.reference, s.created_by_user_id, false
  FROM supplier_payments s WHERE s.financial_account_id IS NOT NULL
  UNION ALL
  SELECT 'SUPPLIER_PAYMENT', s.id, s.financial_account_id,
         ((s.cancelled_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Lima')::date,
         s.amount, s.base_amount, 'Anulación de pago a proveedor', s.reference, s.created_by_user_id, true
  FROM supplier_payments s WHERE s.financial_account_id IS NOT NULL AND s.status = 'CANCELLED'
  UNION ALL
  SELECT 'CUSTOMER_ADVANCE', a.id, a.financial_account_id, a.received_at,
         COALESCE(a.original_amount, a.amount), a.amount, 'Anticipo de cliente', a.reference, a.created_by_user_id, false
  FROM customer_advances a WHERE a.financial_account_id IS NOT NULL
  UNION ALL
  SELECT 'CUSTOMER_ADVANCE', a.id, a.financial_account_id,
         ((a.cancelled_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Lima')::date,
         -COALESCE(a.original_amount, a.amount), -a.amount, 'Anulación de anticipo de cliente', a.reference, a.created_by_user_id, true
  FROM customer_advances a WHERE a.financial_account_id IS NOT NULL AND a.status = 'CANCELLED'
  UNION ALL
  SELECT 'CUSTOMER_ADVANCE_REFUND', r.id, r.financial_account_id, r.refunded_at,
         -r.amount, -r.amount, 'Devolución de anticipo de cliente', NULL, r.created_by_user_id, false
  FROM customer_advance_refunds r WHERE r.financial_account_id IS NOT NULL
  UNION ALL
  SELECT 'SUPPLIER_ADVANCE', a.id, a.financial_account_id, a.paid_at,
         -a.amount, -a.base_amount, 'Anticipo a proveedor', a.reference, a.created_by_user_id, false
  FROM supplier_advances a WHERE a.financial_account_id IS NOT NULL
  UNION ALL
  SELECT 'SUPPLIER_ADVANCE', a.id, a.financial_account_id,
         ((a.cancelled_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Lima')::date,
         a.amount, a.base_amount, 'Anulación de anticipo a proveedor', a.reference, a.created_by_user_id, true
  FROM supplier_advances a WHERE a.financial_account_id IS NOT NULL AND a.status = 'CANCELLED'
  UNION ALL
  SELECT 'SUPPLIER_ADVANCE_REFUND', r.id, r.financial_account_id, r.refunded_at,
         r.amount, r.base_amount, 'Devolución de anticipo por proveedor', NULL, r.created_by_user_id, false
  FROM supplier_advance_refunds r WHERE r.financial_account_id IS NOT NULL
  UNION ALL
  SELECT 'TREASURY_TRANSACTION', t.id, t.financial_account_id, t.transaction_date,
         CASE WHEN t.type IN ('OPENING_BALANCE','BANK_INTEREST_INCOME','OTHER_INCOME') THEN t.amount ELSE -t.amount END,
         CASE WHEN t.type IN ('OPENING_BALANCE','BANK_INTEREST_INCOME','OTHER_INCOME') THEN t.base_amount ELSE -t.base_amount END,
         t.description, t.reference, t.created_by_user_id, false
  FROM treasury_transactions t
  UNION ALL
  SELECT 'TREASURY_TRANSACTION', t.id, t.financial_account_id, ((t.cancelled_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Lima')::date,
         CASE WHEN t.type IN ('OPENING_BALANCE','BANK_INTEREST_INCOME','OTHER_INCOME') THEN -t.amount ELSE t.amount END,
         CASE WHEN t.type IN ('OPENING_BALANCE','BANK_INTEREST_INCOME','OTHER_INCOME') THEN -t.base_amount ELSE t.base_amount END,
         'Anulación: ' || t.description, t.reference, t.created_by_user_id, true
  FROM treasury_transactions t WHERE t.status = 'CANCELLED'
  UNION ALL
  SELECT 'TREASURY_TRANSACTION', t.id, t.counter_account_id, t.transaction_date,
         t.counter_amount, t.counter_base_amount, t.description, t.reference, t.created_by_user_id, false
  FROM treasury_transactions t WHERE t.counter_account_id IS NOT NULL
  UNION ALL
  SELECT 'TREASURY_TRANSACTION', t.id, t.counter_account_id, ((t.cancelled_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Lima')::date,
         -t.counter_amount, -t.counter_base_amount, 'Anulación: ' || t.description, t.reference, t.created_by_user_id, true
  FROM treasury_transactions t WHERE t.counter_account_id IS NOT NULL AND t.status = 'CANCELLED'
  UNION ALL
  SELECT 'FIXED_ASSET_DISPOSAL', d.id, d.settlement_account_id, d.disposal_date,
         d.sale_price, d.sale_price, 'Venta de activo fijo', NULL, d.created_by_user_id, false
  FROM fixed_asset_disposals d WHERE d.settlement_account_id IS NOT NULL AND d.sale_price > 0
`;
