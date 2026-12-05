-- R6 — Contabilidad general (Nivel 1), migración 2/3: estructura, backfill y CHECK.
-- 100% aditiva; ninguna fila existente se reescribe ni se elimina.

-- CreateEnum
CREATE TYPE "AccountNormalBalance" AS ENUM ('DEBIT', 'CREDIT');

-- CreateEnum
CREATE TYPE "AccountStatementSection" AS ENUM ('CURRENT_ASSET', 'NON_CURRENT_ASSET', 'CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY', 'EQUITY_CAPITAL', 'EQUITY_RESERVES', 'EQUITY_RETAINED', 'EQUITY_OTHER', 'REVENUE_OPERATING', 'COST_OF_SALES', 'EXPENSE_SELLING', 'EXPENSE_ADMIN', 'INCOME_FINANCIAL', 'EXPENSE_FINANCIAL', 'INCOME_OTHER', 'EXPENSE_OTHER', 'INCOME_TAX', 'NONE');

-- CreateEnum
CREATE TYPE "AccountCashFlowCategory" AS ENUM ('CASH_EQUIVALENT', 'OPERATING', 'INVESTING', 'FINANCING', 'NON_CASH_ADJUSTMENT', 'NONE');

-- CreateEnum
CREATE TYPE "AccountOrigin" AS ENUM ('LEGACY_SYSTEM', 'PCGE_STANDARD', 'COMPANY_IMPORT', 'MANUAL');

-- CreateEnum
CREATE TYPE "AccountingEntryKind" AS ENUM ('STANDARD', 'OPENING', 'ADJUSTMENT', 'REGULARIZATION', 'CLOSING_RESULT', 'CLOSING_TRANSFER');

-- CreateEnum
CREATE TYPE "FiscalYearStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "FiscalYearOrigin" AS ENUM ('NORMAL', 'ONBOARDING');

-- CreateEnum
CREATE TYPE "FiscalYearCloseCycleStatus" AS ENUM ('CLOSED', 'REVERSED');

-- CreateEnum
CREATE TYPE "AccountingPeriodEventType" AS ENUM ('OPENED', 'CLOSED', 'REOPENED');

-- CreateEnum
CREATE TYPE "AccountImportBatchKind" AS ENUM ('CHART', 'OPENING');

-- CreateEnum
CREATE TYPE "AccountImportBatchStatus" AS ENUM ('PENDING', 'CONFIRMED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "CashFlowInterestClassification" AS ENUM ('OPERATING', 'INVESTING', 'FINANCING');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.



-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.



-- AlterTable
ALTER TABLE "chart_of_accounts" ADD COLUMN     "cash_flow_category" "AccountCashFlowCategory",
ADD COLUMN     "catalog_version" VARCHAR(40),
ADD COLUMN     "legacy_code" VARCHAR(20),
ADD COLUMN     "normal_balance" "AccountNormalBalance",
ADD COLUMN     "origin" "AccountOrigin" NOT NULL DEFAULT 'MANUAL',
ADD COLUMN     "statement_section" "AccountStatementSection";

-- AlterTable
ALTER TABLE "accounting_entries" ADD COLUMN     "entry_kind" "AccountingEntryKind" NOT NULL DEFAULT 'STANDARD',
ADD COLUMN     "line_count" INTEGER,
ADD COLUMN     "related_entry_id" UUID;

-- AlterTable
ALTER TABLE "accounting_periods" ADD COLUMN     "fiscal_year_id" UUID;

-- AlterTable
ALTER TABLE "manual_journal_drafts" ADD COLUMN     "entry_kind" "AccountingEntryKind" NOT NULL DEFAULT 'STANDARD',
ADD COLUMN     "related_entry_id" UUID;

-- CreateTable
CREATE TABLE "fiscal_years" (
    "id" UUID NOT NULL,
    "year" INTEGER NOT NULL,
    "status" "FiscalYearStatus" NOT NULL DEFAULT 'OPEN',
    "origin" "FiscalYearOrigin" NOT NULL DEFAULT 'NORMAL',
    "ledger_start_date" DATE,
    "opening_entry_id" UUID,
    "closed_at" TIMESTAMP(3),
    "closed_by_user_id" UUID,
    "reopened_at" TIMESTAMP(3),
    "reopened_by_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fiscal_years_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fiscal_year_close_cycles" (
    "id" UUID NOT NULL,
    "fiscal_year_id" UUID NOT NULL,
    "cycle_number" INTEGER NOT NULL,
    "status" "FiscalYearCloseCycleStatus" NOT NULL DEFAULT 'CLOSED',
    "closed_at" TIMESTAMP(3) NOT NULL,
    "closed_by_user_id" UUID NOT NULL,
    "reverted_at" TIMESTAMP(3),
    "reverted_by_user_id" UUID,
    "reopen_reason" VARCHAR(300),

    CONSTRAINT "fiscal_year_close_cycles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accounting_period_events" (
    "id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "type" "AccountingPeriodEventType" NOT NULL,
    "reason" VARCHAR(300),
    "checklist" JSONB,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accounting_period_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "account_catalog_installs" (
    "id" UUID NOT NULL,
    "version" VARCHAR(40) NOT NULL,
    "checksum" VARCHAR(64) NOT NULL,
    "created_count" INTEGER NOT NULL,
    "skipped_count" INTEGER NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_catalog_installs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "account_import_batches" (
    "id" UUID NOT NULL,
    "kind" "AccountImportBatchKind" NOT NULL,
    "status" "AccountImportBatchStatus" NOT NULL DEFAULT 'PENDING',
    "mode" VARCHAR(30) NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "rows" JSONB NOT NULL,
    "summary" JSONB NOT NULL,
    "user_id" UUID NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_import_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "account_code_changes" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "old_code" VARCHAR(20) NOT NULL,
    "new_code" VARCHAR(20) NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_code_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_flow_classifications" (
    "id" UUID NOT NULL,
    "entry_id" UUID NOT NULL,
    "category" "AccountCashFlowCategory" NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_flow_classifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accounting_settings" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "cash_flow_interest_paid" "CashFlowInterestClassification",
    "cash_flow_interest_received" "CashFlowInterestClassification",
    "updated_by_user_id" UUID,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accounting_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "fiscal_years_year_key" ON "fiscal_years"("year");

-- CreateIndex
CREATE UNIQUE INDEX "fiscal_years_opening_entry_id_key" ON "fiscal_years"("opening_entry_id");

-- CreateIndex
CREATE UNIQUE INDEX "fiscal_year_close_cycles_fiscal_year_id_cycle_number_key" ON "fiscal_year_close_cycles"("fiscal_year_id", "cycle_number");

-- CreateIndex
CREATE INDEX "accounting_period_events_period_id_created_at_idx" ON "accounting_period_events"("period_id", "created_at");

-- CreateIndex
CREATE INDEX "account_catalog_installs_version_idx" ON "account_catalog_installs"("version");

-- CreateIndex
CREATE INDEX "account_import_batches_user_id_created_at_idx" ON "account_import_batches"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "account_code_changes_account_id_idx" ON "account_code_changes"("account_id");

-- CreateIndex
CREATE UNIQUE INDEX "cash_flow_classifications_entry_id_key" ON "cash_flow_classifications"("entry_id");

-- AddForeignKey
ALTER TABLE "fiscal_years" ADD CONSTRAINT "fiscal_years_opening_entry_id_fkey" FOREIGN KEY ("opening_entry_id") REFERENCES "accounting_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiscal_year_close_cycles" ADD CONSTRAINT "fiscal_year_close_cycles_fiscal_year_id_fkey" FOREIGN KEY ("fiscal_year_id") REFERENCES "fiscal_years"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_period_events" ADD CONSTRAINT "accounting_period_events_period_id_fkey" FOREIGN KEY ("period_id") REFERENCES "accounting_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_entries" ADD CONSTRAINT "accounting_entries_related_entry_id_fkey" FOREIGN KEY ("related_entry_id") REFERENCES "accounting_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounting_periods" ADD CONSTRAINT "accounting_periods_fiscal_year_id_fkey" FOREIGN KEY ("fiscal_year_id") REFERENCES "fiscal_years"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- ---------------------------------------------------------------------
-- Backfill determinista
-- ---------------------------------------------------------------------
-- 1) Naturaleza explícita a partir del tipo (misma regla que accountNormalBalance()).
UPDATE "chart_of_accounts"
SET "normal_balance" = CASE WHEN "type" IN ('ASSET', 'EXPENSE', 'COST', 'CONTRA_REVENUE', 'MEMO')
                            THEN 'DEBIT'::"AccountNormalBalance"
                            ELSE 'CREDIT'::"AccountNormalBalance" END
WHERE "normal_balance" IS NULL;

-- 2) Las 6 cuentas de sistema originales quedan marcadas como LEGACY_SYSTEM.
UPDATE "chart_of_accounts"
SET "origin" = 'LEGACY_SYSTEM'
WHERE "code" IN ('CASH', 'BANK', 'AR', 'VAT', 'SALES', 'DISCOUNTS') AND "system_key" IS NOT NULL;

-- 3) Un ejercicio OPEN por cada año con periodos; los periodos se vinculan.
INSERT INTO "fiscal_years" ("id", "year", "status", "origin", "created_at", "updated_at")
SELECT gen_random_uuid(), p."year", 'OPEN', 'NORMAL', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (SELECT DISTINCT "year" FROM "accounting_periods") p
ON CONFLICT ("year") DO NOTHING;

UPDATE "accounting_periods" ap
SET "fiscal_year_id" = fy."id"
FROM "fiscal_years" fy
WHERE fy."year" = ap."year" AND ap."fiscal_year_id" IS NULL;

-- 4) Fila única de parámetros contables (sin valores por defecto: X3).
INSERT INTO "accounting_settings" ("id", "updated_at") VALUES ('singleton', CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

-- ---------------------------------------------------------------------
-- Restricciones a mano
-- ---------------------------------------------------------------------
ALTER TABLE "chart_of_accounts"
  ADD CONSTRAINT "chart_of_accounts_normal_balance_required" CHECK ("normal_balance" IS NOT NULL);

ALTER TABLE "accounting_entries"
  ADD CONSTRAINT "accounting_entries_kind_source_consistency" CHECK (
    ("source_type" = 'OPENING' AND "entry_kind" = 'OPENING')
    OR ("source_type" = 'CLOSING_RESULT' AND "entry_kind" = 'CLOSING_RESULT')
    OR ("source_type" = 'CLOSING_TRANSFER' AND "entry_kind" = 'CLOSING_TRANSFER')
    OR ("source_type" = 'MANUAL' AND "entry_kind" IN ('STANDARD', 'ADJUSTMENT', 'REGULARIZATION'))
    OR ("source_type" NOT IN ('OPENING', 'CLOSING_RESULT', 'CLOSING_TRANSFER', 'MANUAL') AND "entry_kind" = 'STANDARD')
  ),
  ADD CONSTRAINT "accounting_entries_related_not_self" CHECK ("related_entry_id" IS NULL OR "related_entry_id" <> "id"),
  ADD CONSTRAINT "accounting_entries_line_count_min" CHECK ("line_count" IS NULL OR "line_count" >= 2);

ALTER TABLE "manual_journal_drafts"
  ADD CONSTRAINT "manual_journal_drafts_entry_kind_allowed"
    CHECK ("entry_kind" IN ('STANDARD', 'ADJUSTMENT', 'REGULARIZATION', 'OPENING'));

ALTER TABLE "fiscal_year_close_cycles"
  ADD CONSTRAINT "fiscal_year_close_cycles_number_positive" CHECK ("cycle_number" >= 1);
CREATE UNIQUE INDEX "fiscal_year_close_cycles_one_closed_per_year"
  ON "fiscal_year_close_cycles" ("fiscal_year_id") WHERE "status" = 'CLOSED';

CREATE INDEX "chart_of_accounts_origin_idx" ON "chart_of_accounts" ("origin");
CREATE INDEX "chart_of_accounts_statement_section_idx" ON "chart_of_accounts" ("statement_section");
CREATE INDEX "accounting_entries_entry_kind_idx" ON "accounting_entries" ("entry_kind");

-- ---------------------------------------------------------------------
-- Triggers de conveniencia (no son protecciones de integridad contable)
-- ---------------------------------------------------------------------
-- Deriva la naturaleza del tipo cuando el insertor no la informa.
CREATE FUNCTION r6_fill_account_normal_balance() RETURNS trigger AS $$
BEGIN
  IF NEW."normal_balance" IS NULL THEN
    NEW."normal_balance" := CASE WHEN NEW."type" IN ('ASSET', 'EXPENSE', 'COST', 'CONTRA_REVENUE', 'MEMO')
                                 THEN 'DEBIT'::"AccountNormalBalance"
                                 ELSE 'CREDIT'::"AccountNormalBalance" END;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "chart_of_accounts_fill_normal_balance"
  BEFORE INSERT OR UPDATE ON "chart_of_accounts"
  FOR EACH ROW EXECUTE FUNCTION r6_fill_account_normal_balance();

-- Todo periodo pertenece a un ejercicio del mismo año calendario (D10).
CREATE FUNCTION r6_fill_period_fiscal_year() RETURNS trigger AS $$
DECLARE
  fy_year integer;
BEGIN
  IF NEW."fiscal_year_id" IS NULL THEN
    INSERT INTO "fiscal_years" ("id", "year", "status", "origin", "created_at", "updated_at")
    VALUES (gen_random_uuid(), NEW."year", 'OPEN', 'NORMAL', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("year") DO NOTHING;
    SELECT "id" INTO NEW."fiscal_year_id" FROM "fiscal_years" WHERE "year" = NEW."year";
  ELSE
    SELECT "year" INTO fy_year FROM "fiscal_years" WHERE "id" = NEW."fiscal_year_id";
    IF fy_year IS DISTINCT FROM NEW."year" THEN
      RAISE EXCEPTION 'El periodo % no pertenece al ejercicio indicado', NEW."year"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "accounting_periods_fill_fiscal_year"
  BEFORE INSERT ON "accounting_periods"
  FOR EACH ROW EXECUTE FUNCTION r6_fill_period_fiscal_year();
