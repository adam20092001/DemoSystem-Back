-- R6 — Contabilidad general (Nivel 1), migración 1/3: valores nuevos de enum.
-- Va aparte porque PostgreSQL no permite usar un valor de enum recién agregado
-- dentro de la misma transacción (mismo criterio que R1/PURCHASING).
ALTER TYPE "AccountingSystemKey" ADD VALUE IF NOT EXISTS 'INCOME_SUMMARY';
ALTER TYPE "AccountingSystemKey" ADD VALUE IF NOT EXISTS 'RETAINED_EARNINGS';
ALTER TYPE "AccountingSourceType" ADD VALUE IF NOT EXISTS 'OPENING';
ALTER TYPE "AccountingSourceType" ADD VALUE IF NOT EXISTS 'CLOSING_RESULT';
ALTER TYPE "AccountingSourceType" ADD VALUE IF NOT EXISTS 'CLOSING_TRANSFER';
ALTER TYPE "AccountType" ADD VALUE IF NOT EXISTS 'MEMO';
