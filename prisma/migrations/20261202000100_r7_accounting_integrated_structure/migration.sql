-- R7: Contabilidad integrada (Nivel 2). 100% aditiva.
-- CreateEnum
CREATE TYPE "AdvanceTaxMode" AS ENUM ('DEFER_TO_SALE', 'TAX_ON_RECEIPT');

-- CreateEnum
CREATE TYPE "OpeningRecognition" AS ENUM ('POST_NEW', 'LINK_EXISTING');

-- CreateEnum
CREATE TYPE "FinancialAccountType" AS ENUM ('BANK', 'CASH', 'PETTY_CASH', 'SELLER_FUND');

-- CreateEnum
CREATE TYPE "FinancialAccountStatus" AS ENUM ('ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "TreasuryTransactionType" AS ENUM ('OPENING_BALANCE', 'TRANSFER', 'BANK_FEE', 'BANK_INTEREST_INCOME', 'OTHER_INCOME', 'OTHER_EXPENSE', 'SELLER_REMITTANCE');

-- CreateEnum
CREATE TYPE "DocumentLifecycleStatus" AS ENUM ('DRAFT', 'CONFIRMED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BankStatementLineStatus" AS ENUM ('PENDING', 'MATCHED', 'IGNORED');

-- CreateEnum
CREATE TYPE "TreasurySourceKind" AS ENUM ('PAYMENT', 'SUPPLIER_PAYMENT', 'CUSTOMER_ADVANCE', 'CUSTOMER_ADVANCE_REFUND', 'SUPPLIER_ADVANCE', 'SUPPLIER_ADVANCE_REFUND', 'TREASURY_TRANSACTION');

-- CreateEnum
CREATE TYPE "SalesAdjustmentType" AS ENUM ('RETURN', 'PRICE_ADJUSTMENT');

-- CreateEnum
CREATE TYPE "PurchaseAdjustmentType" AS ENUM ('DISCOUNT_RECEIVED', 'RETURN_TO_SUPPLIER');

-- CreateEnum
CREATE TYPE "PurchasePaymentMode" AS ENUM ('CREDIT', 'IMMEDIATE');

-- CreateEnum
CREATE TYPE "ExpenseNature" AS ENUM ('ADMINISTRATIVE', 'COMMERCIAL', 'FINANCIAL');

-- CreateEnum
CREATE TYPE "CostLayerSource" AS ENUM ('RECEIPT', 'OPENING', 'ADJUSTMENT', 'SALE_RETURN');

-- CreateEnum
CREATE TYPE "InventoryAdjustmentRequestStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ImportCostTreatment" AS ENUM ('CAPITALIZABLE', 'PERIOD_EXPENSE', 'RECOVERABLE_TAX');

-- CreateEnum
CREATE TYPE "DepreciationMethod" AS ENUM ('STRAIGHT_LINE', 'DECLINING_BALANCE');

-- CreateEnum
CREATE TYPE "FixedAssetStatus" AS ENUM ('DRAFT', 'ACTIVE', 'DISPOSED');

-- CreateEnum
CREATE TYPE "FxRevaluationStatus" AS ENUM ('POSTED', 'REVERSED');

-- CreateEnum
CREATE TYPE "ControlKind" AS ENUM ('RECEIVABLES', 'PAYABLES', 'INVENTORY', 'TREASURY', 'FIXED_ASSETS', 'IMPORT_COSTS');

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
ALTER TABLE "accounting_entries" ADD COLUMN     "touches_control_account" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "accounting_settings" ADD COLUMN     "advance_tax_mode" "AdvanceTaxMode",
ADD COLUMN     "default_valuation_method" "InventoryValuationMethod",
ADD COLUMN     "materiality_amount" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "categories" ADD COLUMN     "inventory_account_id" UUID;

-- AlterTable
ALTER TABLE "customers" ADD COLUMN     "default_credit_days" INTEGER;

-- AlterTable
ALTER TABLE "inventory_valuations" ADD COLUMN     "adjustment_request_id" UUID,
ADD COLUMN     "opening_line_id" UUID,
ALTER COLUMN "inventory_movement_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "payment_methods" ADD COLUMN     "default_financial_account_id" UUID,
ADD COLUMN     "is_system" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "customer_advance_id" UUID,
ADD COLUMN     "exchange_rate" DECIMAL(18,8),
ADD COLUMN     "financial_account_id" UUID,
ADD COLUMN     "original_amount" DECIMAL(14,2),
ADD COLUMN     "original_currency_code" VARCHAR(3),
ADD COLUMN     "sales_adjustment_id" UUID;

-- AlterTable
ALTER TABLE "purchase_invoice_lines" ADD COLUMN     "expense_category_id" UUID;

-- AlterTable
ALTER TABLE "purchase_invoices" ADD COLUMN     "immediate_financial_account_id" UUID,
ADD COLUMN     "payment_mode" "PurchasePaymentMode" NOT NULL DEFAULT 'CREDIT',
ADD COLUMN     "payment_term_id" UUID;

-- AlterTable
ALTER TABLE "sales" ADD COLUMN     "due_date" DATE,
ADD COLUMN     "payment_terms_days" INTEGER;

-- AlterTable
ALTER TABLE "supplier_payments" ADD COLUMN     "financial_account_id" UUID,
ADD COLUMN     "purchase_adjustment_id" UUID,
ADD COLUMN     "supplier_advance_id" UUID;

-- CreateTable
CREATE TABLE "accounting_document_counters" (
    "kind" VARCHAR(40) NOT NULL,
    "last_number" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accounting_document_counters_pkey" PRIMARY KEY ("kind")
);

-- CreateTable
CREATE TABLE "exchange_rates" (
    "id" UUID NOT NULL,
    "rate_date" DATE NOT NULL,
    "currency_code" VARCHAR(3) NOT NULL,
    "rate" DECIMAL(18,8) NOT NULL,
    "source" VARCHAR(20) NOT NULL DEFAULT 'MANUAL',
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "exchange_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "financial_accounts" (
    "id" UUID NOT NULL,
    "code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "type" "FinancialAccountType" NOT NULL,
    "currency_code" VARCHAR(3) NOT NULL,
    "status" "FinancialAccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "account_id" UUID NOT NULL,
    "custodian_user_id" UUID,
    "receives_collections" BOOLEAN NOT NULL DEFAULT false,
    "allow_overdraft" BOOLEAN NOT NULL DEFAULT false,
    "bank_name" VARCHAR(80),
    "account_number" VARCHAR(40),
    "cash_flow_category" "AccountCashFlowCategory",
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "financial_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "treasury_transactions" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "type" "TreasuryTransactionType" NOT NULL,
    "status" "DocumentLifecycleStatus" NOT NULL DEFAULT 'CONFIRMED',
    "transaction_date" DATE NOT NULL,
    "financial_account_id" UUID NOT NULL,
    "counter_account_id" UUID,
    "amount" DECIMAL(14,2) NOT NULL,
    "counter_amount" DECIMAL(14,2),
    "exchange_rate" DECIMAL(18,8),
    "base_amount" DECIMAL(14,2) NOT NULL,
    "counter_base_amount" DECIMAL(14,2),
    "recognition" "OpeningRecognition",
    "counterpart_account_id" UUID,
    "description" VARCHAR(200) NOT NULL,
    "reference" VARCHAR(100),
    "idempotency_key" VARCHAR(100),
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMP(3),
    "cancelled_by_user_id" UUID,
    "cancellation_reason" VARCHAR(200),

    CONSTRAINT "treasury_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bank_statements" (
    "id" UUID NOT NULL,
    "financial_account_id" UUID NOT NULL,
    "period_from" DATE NOT NULL,
    "period_to" DATE NOT NULL,
    "opening_balance" DECIMAL(14,2) NOT NULL,
    "closing_balance" DECIMAL(14,2) NOT NULL,
    "file_name" VARCHAR(200) NOT NULL,
    "file_hash" VARCHAR(64) NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bank_statements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bank_statement_lines" (
    "id" UUID NOT NULL,
    "statement_id" UUID NOT NULL,
    "line_number" INTEGER NOT NULL,
    "tx_date" DATE NOT NULL,
    "description" VARCHAR(300) NOT NULL,
    "reference" VARCHAR(100),
    "amount" DECIMAL(14,2) NOT NULL,
    "status" "BankStatementLineStatus" NOT NULL DEFAULT 'PENDING',
    "ignored_reason" VARCHAR(200),

    CONSTRAINT "bank_statement_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bank_reconciliation_matches" (
    "id" UUID NOT NULL,
    "statement_line_id" UUID NOT NULL,
    "source_kind" "TreasurySourceKind" NOT NULL,
    "source_id" UUID NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMP(3),

    CONSTRAINT "bank_reconciliation_matches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_advances" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "status" "DocumentLifecycleStatus" NOT NULL DEFAULT 'CONFIRMED',
    "customer_id" UUID NOT NULL,
    "received_at" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "original_amount" DECIMAL(14,2),
    "original_currency_code" VARCHAR(3),
    "exchange_rate" DECIMAL(18,8),
    "tax_mode" "AdvanceTaxMode" NOT NULL,
    "tax_amount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "fiscal_voucher_reference" VARCHAR(60),
    "payment_method_id" UUID NOT NULL,
    "financial_account_id" UUID,
    "source_sales_adjustment_id" UUID,
    "reference" VARCHAR(100),
    "notes" VARCHAR(300),
    "idempotency_key" VARCHAR(100),
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMP(3),
    "cancelled_by_user_id" UUID,
    "cancellation_reason" VARCHAR(200),

    CONSTRAINT "customer_advances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_advance_refunds" (
    "id" UUID NOT NULL,
    "advance_id" UUID NOT NULL,
    "refunded_at" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reason" VARCHAR(200) NOT NULL,
    "payment_method_id" UUID NOT NULL,
    "financial_account_id" UUID,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_advance_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sales_adjustments" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "status" "DocumentLifecycleStatus" NOT NULL DEFAULT 'DRAFT',
    "type" "SalesAdjustmentType" NOT NULL,
    "sale_id" UUID NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "net_amount" DECIMAL(14,2) NOT NULL,
    "tax_amount" DECIMAL(14,2) NOT NULL,
    "total_amount" DECIMAL(14,2) NOT NULL,
    "applied_to_balance" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "credited_to_customer" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMP(3),
    "confirmed_by_user_id" UUID,
    "cancelled_at" TIMESTAMP(3),
    "cancellation_reason" VARCHAR(200),

    CONSTRAINT "sales_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sales_adjustment_lines" (
    "id" UUID NOT NULL,
    "adjustment_id" UUID NOT NULL,
    "sale_item_id" UUID NOT NULL,
    "quantity" DECIMAL(14,3) NOT NULL,
    "net_amount" DECIMAL(14,2) NOT NULL,
    "return_to_stock" BOOLEAN NOT NULL DEFAULT false,
    "location_id" UUID,

    CONSTRAINT "sales_adjustment_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_terms" (
    "id" UUID NOT NULL,
    "code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "days" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_terms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "purchase_installments" (
    "id" UUID NOT NULL,
    "purchase_invoice_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "due_date" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "purchase_installments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "expense_categories" (
    "id" UUID NOT NULL,
    "code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "nature" "ExpenseNature" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "account_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_advances" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "status" "DocumentLifecycleStatus" NOT NULL DEFAULT 'CONFIRMED',
    "supplier_id" UUID NOT NULL,
    "paid_at" DATE NOT NULL,
    "currency_code" VARCHAR(3) NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "exchange_rate" DECIMAL(18,8) NOT NULL,
    "base_amount" DECIMAL(14,2) NOT NULL,
    "payment_method_id" UUID NOT NULL,
    "financial_account_id" UUID,
    "source_purchase_adjustment_id" UUID,
    "reference" VARCHAR(100),
    "notes" VARCHAR(300),
    "idempotency_key" VARCHAR(100),
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMP(3),
    "cancellation_reason" VARCHAR(200),

    CONSTRAINT "supplier_advances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_advance_refunds" (
    "id" UUID NOT NULL,
    "advance_id" UUID NOT NULL,
    "refunded_at" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "base_amount" DECIMAL(14,2) NOT NULL,
    "reason" VARCHAR(200) NOT NULL,
    "payment_method_id" UUID NOT NULL,
    "financial_account_id" UUID,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_advance_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "purchase_adjustments" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "status" "DocumentLifecycleStatus" NOT NULL DEFAULT 'CONFIRMED',
    "type" "PurchaseAdjustmentType" NOT NULL,
    "purchase_invoice_id" UUID NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "net_amount" DECIMAL(14,2) NOT NULL,
    "tax_amount" DECIMAL(14,2) NOT NULL,
    "total_amount" DECIMAL(14,2) NOT NULL,
    "applied_to_balance" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "credited_by_supplier" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMP(3),
    "cancellation_reason" VARCHAR(200),

    CONSTRAINT "purchase_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_cost_layers" (
    "id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "source" "CostLayerSource" NOT NULL,
    "purchase_receipt_line_id" UUID,
    "original_quantity" DECIMAL(14,3) NOT NULL,
    "remaining_quantity" DECIMAL(14,3) NOT NULL,
    "original_value" DECIMAL(14,2) NOT NULL,
    "remaining_value" DECIMAL(14,2) NOT NULL,
    "layer_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_cost_layers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_cost_layer_consumptions" (
    "id" UUID NOT NULL,
    "layer_id" UUID NOT NULL,
    "inventory_valuation_id" UUID NOT NULL,
    "quantity" DECIMAL(14,3) NOT NULL,
    "value" DECIMAL(14,2) NOT NULL,
    "restored_at" TIMESTAMP(3),

    CONSTRAINT "inventory_cost_layer_consumptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_cost_adjustments" (
    "id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "import_cost_capitalization_line_id" UUID,
    "amount" DECIMAL(14,2) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_cost_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_opening_valuations" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "status" "DocumentLifecycleStatus" NOT NULL DEFAULT 'DRAFT',
    "accounting_date" DATE NOT NULL,
    "recognition" "OpeningRecognition" NOT NULL,
    "inventory_account_id" UUID,
    "counterpart_account_id" UUID,
    "notes" VARCHAR(300),
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMP(3),

    CONSTRAINT "inventory_opening_valuations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_opening_valuation_lines" (
    "id" UUID NOT NULL,
    "opening_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "quantity" DECIMAL(14,3) NOT NULL,
    "unit_cost" DECIMAL(18,6) NOT NULL,
    "total_value" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "inventory_opening_valuation_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_valuation_method_changes" (
    "id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "from_method" "InventoryValuationMethod",
    "to_method" "InventoryValuationMethod",
    "effective_date" DATE NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "quantity_at_cut" DECIMAL(14,3) NOT NULL,
    "value_at_cut" DECIMAL(14,2) NOT NULL,
    "authorized_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_valuation_method_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_adjustment_requests" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "status" "InventoryAdjustmentRequestStatus" NOT NULL DEFAULT 'REQUESTED',
    "product_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,
    "is_increase" BOOLEAN NOT NULL,
    "quantity" DECIMAL(14,3) NOT NULL,
    "declared_unit_cost" DECIMAL(18,6),
    "reason" VARCHAR(300) NOT NULL,
    "requested_by_user_id" UUID NOT NULL,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_by_user_id" UUID,
    "resolved_at" TIMESTAMP(3),
    "resolution_note" VARCHAR(300),
    "inventory_movement_id" UUID,

    CONSTRAINT "inventory_adjustment_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "import_expense_category_policies" (
    "category" "ImportExpenseCategory" NOT NULL,
    "treatment" "ImportCostTreatment" NOT NULL,
    "updated_by_user_id" UUID NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_expense_category_policies_pkey" PRIMARY KEY ("category")
);

-- CreateTable
CREATE TABLE "import_cost_capitalizations" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "status" "DocumentLifecycleStatus" NOT NULL DEFAULT 'CONFIRMED',
    "import_operation_id" UUID NOT NULL,
    "accounting_date" DATE NOT NULL,
    "capitalized_total" DECIMAL(14,2) NOT NULL,
    "regularized_total" DECIMAL(14,2) NOT NULL,
    "period_expense_total" DECIMAL(14,2) NOT NULL,
    "idempotency_key" VARCHAR(100),
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversed_at" TIMESTAMP(3),
    "reversal_reason" VARCHAR(200),

    CONSTRAINT "import_cost_capitalizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "import_cost_capitalization_lines" (
    "id" UUID NOT NULL,
    "capitalization_id" UUID NOT NULL,
    "allocation_id" UUID NOT NULL,
    "purchase_receipt_line_id" UUID NOT NULL,
    "treatment" "ImportCostTreatment" NOT NULL,
    "attributable_amount" DECIMAL(14,2) NOT NULL,
    "to_inventory" DECIMAL(14,2) NOT NULL,
    "to_cost_of_sales" DECIMAL(14,2) NOT NULL,
    "to_period_expense" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "import_cost_capitalization_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fixed_asset_categories" (
    "id" UUID NOT NULL,
    "code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "asset_account_id" UUID NOT NULL,
    "accumulated_account_id" UUID NOT NULL,
    "expense_account_id" UUID NOT NULL,
    "default_method" "DepreciationMethod",
    "default_useful_life_months" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fixed_asset_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fixed_assets" (
    "id" UUID NOT NULL,
    "code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(150) NOT NULL,
    "status" "FixedAssetStatus" NOT NULL DEFAULT 'DRAFT',
    "category_id" UUID NOT NULL,
    "purchase_invoice_line_id" UUID,
    "acquisition_date" DATE NOT NULL,
    "in_service_date" DATE NOT NULL,
    "acquisition_cost" DECIMAL(14,2) NOT NULL,
    "residual_value" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "useful_life_months" INTEGER NOT NULL,
    "method" "DepreciationMethod" NOT NULL,
    "declining_rate" DECIMAL(8,4),
    "opening_recognition" "OpeningRecognition",
    "opening_accumulated" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "tax_useful_life_months" INTEGER,
    "tax_depreciation_rate" DECIMAL(8,4),
    "accumulated_depreciation" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fixed_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "depreciation_runs" (
    "id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "status" "FxRevaluationStatus" NOT NULL DEFAULT 'POSTED',
    "total_amount" DECIMAL(14,2) NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversed_at" TIMESTAMP(3),

    CONSTRAINT "depreciation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "depreciation_lines" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "depreciation_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fixed_asset_disposals" (
    "id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "disposal_date" DATE NOT NULL,
    "sale_price" DECIMAL(14,2) NOT NULL,
    "carrying_amount" DECIMAL(14,2) NOT NULL,
    "gain_loss" DECIMAL(14,2) NOT NULL,
    "reason" VARCHAR(200) NOT NULL,
    "settlement_account_id" UUID,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fixed_asset_disposals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fx_revaluation_runs" (
    "id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "status" "FxRevaluationStatus" NOT NULL DEFAULT 'POSTED',
    "valuation_date" DATE NOT NULL,
    "net_difference" DECIMAL(14,2) NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversed_at" TIMESTAMP(3),

    CONSTRAINT "fx_revaluation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fx_revaluation_lines" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "item_kind" VARCHAR(30) NOT NULL,
    "item_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "currency_code" VARCHAR(3) NOT NULL,
    "foreign_balance" DECIMAL(14,2) NOT NULL,
    "carrying_base" DECIMAL(14,2) NOT NULL,
    "closing_rate" DECIMAL(18,8) NOT NULL,
    "revalued_base" DECIMAL(14,2) NOT NULL,
    "difference" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "fx_revaluation_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "control_exceptions" (
    "id" UUID NOT NULL,
    "control" "ControlKind" NOT NULL,
    "reference_key" VARCHAR(120) NOT NULL,
    "category" VARCHAR(40) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "period_id" UUID,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "control_exceptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "exchange_rates_currency_code_rate_date_idx" ON "exchange_rates"("currency_code", "rate_date");

-- CreateIndex
CREATE UNIQUE INDEX "exchange_rates_rate_date_currency_code_key" ON "exchange_rates"("rate_date", "currency_code");

-- CreateIndex
CREATE UNIQUE INDEX "financial_accounts_code_key" ON "financial_accounts"("code");

-- CreateIndex
CREATE UNIQUE INDEX "financial_accounts_account_id_key" ON "financial_accounts"("account_id");

-- CreateIndex
CREATE INDEX "financial_accounts_type_status_idx" ON "financial_accounts"("type", "status");

-- CreateIndex
CREATE INDEX "financial_accounts_custodian_user_id_idx" ON "financial_accounts"("custodian_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "treasury_transactions_number_key" ON "treasury_transactions"("number");

-- CreateIndex
CREATE INDEX "treasury_transactions_financial_account_id_transaction_date_idx" ON "treasury_transactions"("financial_account_id", "transaction_date");

-- CreateIndex
CREATE INDEX "treasury_transactions_counter_account_id_transaction_date_idx" ON "treasury_transactions"("counter_account_id", "transaction_date");

-- CreateIndex
CREATE UNIQUE INDEX "treasury_transactions_created_by_user_id_idempotency_key_key" ON "treasury_transactions"("created_by_user_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "bank_statements_financial_account_id_file_hash_key" ON "bank_statements"("financial_account_id", "file_hash");

-- CreateIndex
CREATE INDEX "bank_statement_lines_statement_id_status_idx" ON "bank_statement_lines"("statement_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "bank_statement_lines_statement_id_line_number_key" ON "bank_statement_lines"("statement_id", "line_number");

-- CreateIndex
CREATE INDEX "bank_reconciliation_matches_statement_line_id_idx" ON "bank_reconciliation_matches"("statement_line_id");

-- CreateIndex
CREATE INDEX "bank_reconciliation_matches_source_kind_source_id_idx" ON "bank_reconciliation_matches"("source_kind", "source_id");

-- CreateIndex
CREATE UNIQUE INDEX "customer_advances_number_key" ON "customer_advances"("number");

-- CreateIndex
CREATE UNIQUE INDEX "customer_advances_source_sales_adjustment_id_key" ON "customer_advances"("source_sales_adjustment_id");

-- CreateIndex
CREATE INDEX "customer_advances_customer_id_status_idx" ON "customer_advances"("customer_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "customer_advances_created_by_user_id_idempotency_key_key" ON "customer_advances"("created_by_user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "customer_advance_refunds_advance_id_idx" ON "customer_advance_refunds"("advance_id");

-- CreateIndex
CREATE UNIQUE INDEX "sales_adjustments_number_key" ON "sales_adjustments"("number");

-- CreateIndex
CREATE INDEX "sales_adjustments_sale_id_status_idx" ON "sales_adjustments"("sale_id", "status");

-- CreateIndex
CREATE INDEX "sales_adjustment_lines_adjustment_id_idx" ON "sales_adjustment_lines"("adjustment_id");

-- CreateIndex
CREATE INDEX "sales_adjustment_lines_sale_item_id_idx" ON "sales_adjustment_lines"("sale_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_terms_code_key" ON "payment_terms"("code");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_installments_purchase_invoice_id_number_key" ON "purchase_installments"("purchase_invoice_id", "number");

-- CreateIndex
CREATE UNIQUE INDEX "expense_categories_code_key" ON "expense_categories"("code");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_advances_number_key" ON "supplier_advances"("number");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_advances_source_purchase_adjustment_id_key" ON "supplier_advances"("source_purchase_adjustment_id");

-- CreateIndex
CREATE INDEX "supplier_advances_supplier_id_status_idx" ON "supplier_advances"("supplier_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_advances_created_by_user_id_idempotency_key_key" ON "supplier_advances"("created_by_user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "supplier_advance_refunds_advance_id_idx" ON "supplier_advance_refunds"("advance_id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_adjustments_number_key" ON "purchase_adjustments"("number");

-- CreateIndex
CREATE INDEX "purchase_adjustments_purchase_invoice_id_status_idx" ON "purchase_adjustments"("purchase_invoice_id", "status");

-- CreateIndex
CREATE INDEX "inventory_cost_layers_product_id_layer_date_id_idx" ON "inventory_cost_layers"("product_id", "layer_date", "id");

-- CreateIndex
CREATE INDEX "inventory_cost_layer_consumptions_inventory_valuation_id_idx" ON "inventory_cost_layer_consumptions"("inventory_valuation_id");

-- CreateIndex
CREATE INDEX "inventory_cost_layer_consumptions_layer_id_idx" ON "inventory_cost_layer_consumptions"("layer_id");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_cost_adjustments_import_cost_capitalization_line__key" ON "inventory_cost_adjustments"("import_cost_capitalization_line_id");

-- CreateIndex
CREATE INDEX "inventory_cost_adjustments_product_id_idx" ON "inventory_cost_adjustments"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_opening_valuations_number_key" ON "inventory_opening_valuations"("number");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_opening_valuation_lines_opening_id_product_id_key" ON "inventory_opening_valuation_lines"("opening_id", "product_id");

-- CreateIndex
CREATE INDEX "inventory_valuation_method_changes_product_id_created_at_idx" ON "inventory_valuation_method_changes"("product_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_adjustment_requests_number_key" ON "inventory_adjustment_requests"("number");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_adjustment_requests_inventory_movement_id_key" ON "inventory_adjustment_requests"("inventory_movement_id");

-- CreateIndex
CREATE INDEX "inventory_adjustment_requests_status_requested_at_idx" ON "inventory_adjustment_requests"("status", "requested_at");

-- CreateIndex
CREATE UNIQUE INDEX "import_cost_capitalizations_number_key" ON "import_cost_capitalizations"("number");

-- CreateIndex
CREATE INDEX "import_cost_capitalizations_import_operation_id_status_idx" ON "import_cost_capitalizations"("import_operation_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "import_cost_capitalizations_import_operation_id_idempotency_key" ON "import_cost_capitalizations"("import_operation_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "import_cost_capitalization_lines_allocation_id_purchase_rec_idx" ON "import_cost_capitalization_lines"("allocation_id", "purchase_receipt_line_id");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_asset_categories_code_key" ON "fixed_asset_categories"("code");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_assets_code_key" ON "fixed_assets"("code");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_assets_purchase_invoice_line_id_key" ON "fixed_assets"("purchase_invoice_line_id");

-- CreateIndex
CREATE INDEX "fixed_assets_status_category_id_idx" ON "fixed_assets"("status", "category_id");

-- CreateIndex
CREATE INDEX "depreciation_runs_period_id_status_idx" ON "depreciation_runs"("period_id", "status");

-- CreateIndex
CREATE INDEX "depreciation_lines_asset_id_period_id_idx" ON "depreciation_lines"("asset_id", "period_id");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_asset_disposals_asset_id_key" ON "fixed_asset_disposals"("asset_id");

-- CreateIndex
CREATE INDEX "fx_revaluation_runs_period_id_status_idx" ON "fx_revaluation_runs"("period_id", "status");

-- CreateIndex
CREATE INDEX "fx_revaluation_lines_run_id_idx" ON "fx_revaluation_lines"("run_id");

-- CreateIndex
CREATE UNIQUE INDEX "control_exceptions_control_reference_key_key" ON "control_exceptions"("control", "reference_key");

-- CreateIndex
CREATE INDEX "payments_financial_account_id_paid_at_idx" ON "payments"("financial_account_id", "paid_at");

-- AddForeignKey
ALTER TABLE "categories" ADD CONSTRAINT "categories_inventory_account_id_fkey" FOREIGN KEY ("inventory_account_id") REFERENCES "chart_of_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_valuations" ADD CONSTRAINT "inventory_valuations_opening_line_id_fkey" FOREIGN KEY ("opening_line_id") REFERENCES "inventory_opening_valuation_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_valuations" ADD CONSTRAINT "inventory_valuations_adjustment_request_id_fkey" FOREIGN KEY ("adjustment_request_id") REFERENCES "inventory_adjustment_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_invoices" ADD CONSTRAINT "purchase_invoices_payment_term_id_fkey" FOREIGN KEY ("payment_term_id") REFERENCES "payment_terms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_invoices" ADD CONSTRAINT "purchase_invoices_immediate_financial_account_id_fkey" FOREIGN KEY ("immediate_financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_invoice_lines" ADD CONSTRAINT "purchase_invoice_lines_expense_category_id_fkey" FOREIGN KEY ("expense_category_id") REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_financial_account_id_fkey" FOREIGN KEY ("financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_supplier_advance_id_fkey" FOREIGN KEY ("supplier_advance_id") REFERENCES "supplier_advances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_purchase_adjustment_id_fkey" FOREIGN KEY ("purchase_adjustment_id") REFERENCES "purchase_adjustments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_financial_account_id_fkey" FOREIGN KEY ("financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_customer_advance_id_fkey" FOREIGN KEY ("customer_advance_id") REFERENCES "customer_advances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_sales_adjustment_id_fkey" FOREIGN KEY ("sales_adjustment_id") REFERENCES "sales_adjustments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_methods" ADD CONSTRAINT "payment_methods_default_financial_account_id_fkey" FOREIGN KEY ("default_financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exchange_rates" ADD CONSTRAINT "exchange_rates_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "chart_of_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_custodian_user_id_fkey" FOREIGN KEY ("custodian_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "treasury_transactions" ADD CONSTRAINT "treasury_transactions_financial_account_id_fkey" FOREIGN KEY ("financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "treasury_transactions" ADD CONSTRAINT "treasury_transactions_counter_account_id_fkey" FOREIGN KEY ("counter_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "treasury_transactions" ADD CONSTRAINT "treasury_transactions_counterpart_account_id_fkey" FOREIGN KEY ("counterpart_account_id") REFERENCES "chart_of_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "treasury_transactions" ADD CONSTRAINT "treasury_transactions_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_statements" ADD CONSTRAINT "bank_statements_financial_account_id_fkey" FOREIGN KEY ("financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_statements" ADD CONSTRAINT "bank_statements_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_statement_lines" ADD CONSTRAINT "bank_statement_lines_statement_id_fkey" FOREIGN KEY ("statement_id") REFERENCES "bank_statements"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_reconciliation_matches" ADD CONSTRAINT "bank_reconciliation_matches_statement_line_id_fkey" FOREIGN KEY ("statement_line_id") REFERENCES "bank_statement_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_reconciliation_matches" ADD CONSTRAINT "bank_reconciliation_matches_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_payment_method_id_fkey" FOREIGN KEY ("payment_method_id") REFERENCES "payment_methods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_financial_account_id_fkey" FOREIGN KEY ("financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_source_sales_adjustment_id_fkey" FOREIGN KEY ("source_sales_adjustment_id") REFERENCES "sales_adjustments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_advance_refunds" ADD CONSTRAINT "customer_advance_refunds_advance_id_fkey" FOREIGN KEY ("advance_id") REFERENCES "customer_advances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_advance_refunds" ADD CONSTRAINT "customer_advance_refunds_payment_method_id_fkey" FOREIGN KEY ("payment_method_id") REFERENCES "payment_methods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_advance_refunds" ADD CONSTRAINT "customer_advance_refunds_financial_account_id_fkey" FOREIGN KEY ("financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_advance_refunds" ADD CONSTRAINT "customer_advance_refunds_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_adjustments" ADD CONSTRAINT "sales_adjustments_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_adjustments" ADD CONSTRAINT "sales_adjustments_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_adjustment_lines" ADD CONSTRAINT "sales_adjustment_lines_adjustment_id_fkey" FOREIGN KEY ("adjustment_id") REFERENCES "sales_adjustments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_adjustment_lines" ADD CONSTRAINT "sales_adjustment_lines_sale_item_id_fkey" FOREIGN KEY ("sale_item_id") REFERENCES "sale_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_adjustment_lines" ADD CONSTRAINT "sales_adjustment_lines_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "warehouse_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_installments" ADD CONSTRAINT "purchase_installments_purchase_invoice_id_fkey" FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_categories" ADD CONSTRAINT "expense_categories_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "chart_of_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_advances" ADD CONSTRAINT "supplier_advances_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_advances" ADD CONSTRAINT "supplier_advances_payment_method_id_fkey" FOREIGN KEY ("payment_method_id") REFERENCES "payment_methods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_advances" ADD CONSTRAINT "supplier_advances_financial_account_id_fkey" FOREIGN KEY ("financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_advances" ADD CONSTRAINT "supplier_advances_source_purchase_adjustment_id_fkey" FOREIGN KEY ("source_purchase_adjustment_id") REFERENCES "purchase_adjustments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_advances" ADD CONSTRAINT "supplier_advances_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_advance_refunds" ADD CONSTRAINT "supplier_advance_refunds_advance_id_fkey" FOREIGN KEY ("advance_id") REFERENCES "supplier_advances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_advance_refunds" ADD CONSTRAINT "supplier_advance_refunds_payment_method_id_fkey" FOREIGN KEY ("payment_method_id") REFERENCES "payment_methods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_advance_refunds" ADD CONSTRAINT "supplier_advance_refunds_financial_account_id_fkey" FOREIGN KEY ("financial_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_advance_refunds" ADD CONSTRAINT "supplier_advance_refunds_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_adjustments" ADD CONSTRAINT "purchase_adjustments_purchase_invoice_id_fkey" FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_adjustments" ADD CONSTRAINT "purchase_adjustments_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_cost_layers" ADD CONSTRAINT "inventory_cost_layers_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_cost_layers" ADD CONSTRAINT "inventory_cost_layers_purchase_receipt_line_id_fkey" FOREIGN KEY ("purchase_receipt_line_id") REFERENCES "purchase_receipt_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_cost_layer_consumptions" ADD CONSTRAINT "inventory_cost_layer_consumptions_layer_id_fkey" FOREIGN KEY ("layer_id") REFERENCES "inventory_cost_layers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_cost_layer_consumptions" ADD CONSTRAINT "inventory_cost_layer_consumptions_inventory_valuation_id_fkey" FOREIGN KEY ("inventory_valuation_id") REFERENCES "inventory_valuations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_cost_adjustments" ADD CONSTRAINT "inventory_cost_adjustments_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_cost_adjustments" ADD CONSTRAINT "inventory_cost_adjustments_import_cost_capitalization_line_fkey" FOREIGN KEY ("import_cost_capitalization_line_id") REFERENCES "import_cost_capitalization_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_opening_valuations" ADD CONSTRAINT "inventory_opening_valuations_inventory_account_id_fkey" FOREIGN KEY ("inventory_account_id") REFERENCES "chart_of_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_opening_valuations" ADD CONSTRAINT "inventory_opening_valuations_counterpart_account_id_fkey" FOREIGN KEY ("counterpart_account_id") REFERENCES "chart_of_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_opening_valuations" ADD CONSTRAINT "inventory_opening_valuations_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_opening_valuation_lines" ADD CONSTRAINT "inventory_opening_valuation_lines_opening_id_fkey" FOREIGN KEY ("opening_id") REFERENCES "inventory_opening_valuations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_opening_valuation_lines" ADD CONSTRAINT "inventory_opening_valuation_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_valuation_method_changes" ADD CONSTRAINT "inventory_valuation_method_changes_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_valuation_method_changes" ADD CONSTRAINT "inventory_valuation_method_changes_authorized_by_user_id_fkey" FOREIGN KEY ("authorized_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_adjustment_requests" ADD CONSTRAINT "inventory_adjustment_requests_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_adjustment_requests" ADD CONSTRAINT "inventory_adjustment_requests_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "warehouse_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_adjustment_requests" ADD CONSTRAINT "inventory_adjustment_requests_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_expense_category_policies" ADD CONSTRAINT "import_expense_category_policies_updated_by_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_cost_capitalizations" ADD CONSTRAINT "import_cost_capitalizations_import_operation_id_fkey" FOREIGN KEY ("import_operation_id") REFERENCES "import_operations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_cost_capitalizations" ADD CONSTRAINT "import_cost_capitalizations_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_cost_capitalization_lines" ADD CONSTRAINT "import_cost_capitalization_lines_capitalization_id_fkey" FOREIGN KEY ("capitalization_id") REFERENCES "import_cost_capitalizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_cost_capitalization_lines" ADD CONSTRAINT "import_cost_capitalization_lines_allocation_id_fkey" FOREIGN KEY ("allocation_id") REFERENCES "import_expense_allocations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_cost_capitalization_lines" ADD CONSTRAINT "import_cost_capitalization_lines_purchase_receipt_line_id_fkey" FOREIGN KEY ("purchase_receipt_line_id") REFERENCES "purchase_receipt_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_asset_categories" ADD CONSTRAINT "fixed_asset_categories_asset_account_id_fkey" FOREIGN KEY ("asset_account_id") REFERENCES "chart_of_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_asset_categories" ADD CONSTRAINT "fixed_asset_categories_accumulated_account_id_fkey" FOREIGN KEY ("accumulated_account_id") REFERENCES "chart_of_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_asset_categories" ADD CONSTRAINT "fixed_asset_categories_expense_account_id_fkey" FOREIGN KEY ("expense_account_id") REFERENCES "chart_of_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "fixed_asset_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_purchase_invoice_line_id_fkey" FOREIGN KEY ("purchase_invoice_line_id") REFERENCES "purchase_invoice_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "depreciation_runs" ADD CONSTRAINT "depreciation_runs_period_id_fkey" FOREIGN KEY ("period_id") REFERENCES "accounting_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "depreciation_runs" ADD CONSTRAINT "depreciation_runs_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "depreciation_lines" ADD CONSTRAINT "depreciation_lines_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "depreciation_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "depreciation_lines" ADD CONSTRAINT "depreciation_lines_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "fixed_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_asset_disposals" ADD CONSTRAINT "fixed_asset_disposals_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "fixed_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_asset_disposals" ADD CONSTRAINT "fixed_asset_disposals_settlement_account_id_fkey" FOREIGN KEY ("settlement_account_id") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_asset_disposals" ADD CONSTRAINT "fixed_asset_disposals_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fx_revaluation_runs" ADD CONSTRAINT "fx_revaluation_runs_period_id_fkey" FOREIGN KEY ("period_id") REFERENCES "accounting_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fx_revaluation_runs" ADD CONSTRAINT "fx_revaluation_runs_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fx_revaluation_lines" ADD CONSTRAINT "fx_revaluation_lines_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "fx_revaluation_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "control_exceptions" ADD CONSTRAINT "control_exceptions_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- ======================================================================
-- Reglas de integridad escritas a mano (el DSL de Prisma no las expresa)
-- ======================================================================

-- Valorización: ahora admite saldo inicial (sin movimiento físico) y ajustes aprobados.
ALTER TABLE "inventory_valuations" DROP CONSTRAINT "inventory_valuations_source_reference_consistency";
ALTER TABLE "inventory_valuations" ADD CONSTRAINT "inventory_valuations_source_reference_consistency" CHECK (
    ("source_type" = 'PURCHASE_RECEIPT' AND "purchase_receipt_line_id" IS NOT NULL AND "sale_item_id" IS NULL AND "opening_line_id" IS NULL AND "adjustment_request_id" IS NULL)
    OR ("source_type" = 'SALE' AND "sale_item_id" IS NOT NULL AND "purchase_receipt_line_id" IS NULL AND "opening_line_id" IS NULL AND "adjustment_request_id" IS NULL)
    OR ("source_type" = 'OPENING' AND "opening_line_id" IS NOT NULL AND "purchase_receipt_line_id" IS NULL AND "sale_item_id" IS NULL AND "adjustment_request_id" IS NULL)
    OR ("source_type" IN ('ADJUSTMENT_IN', 'ADJUSTMENT_OUT') AND "adjustment_request_id" IS NOT NULL AND "purchase_receipt_line_id" IS NULL AND "sale_item_id" IS NULL AND "opening_line_id" IS NULL)
);
ALTER TABLE "inventory_valuations" ADD CONSTRAINT "inventory_valuations_movement_required" CHECK (
    "inventory_movement_id" IS NOT NULL OR "source_type" = 'OPENING'
);

-- Cuentas financieras
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_seller_fund_custodian" CHECK (
    ("type" = 'SELLER_FUND' AND "custodian_user_id" IS NOT NULL) OR "type" <> 'SELLER_FUND'
);
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_collections_scope" CHECK (
    "receives_collections" = false OR "type" = 'SELLER_FUND'
);

-- Tesorería
ALTER TABLE "treasury_transactions" ADD CONSTRAINT "treasury_transactions_amounts" CHECK (
    "amount" > 0 AND "base_amount" > 0 AND ("counter_amount" IS NULL OR "counter_amount" > 0) AND ("counter_base_amount" IS NULL OR "counter_base_amount" > 0)
);
ALTER TABLE "treasury_transactions" ADD CONSTRAINT "treasury_transactions_counter_shape" CHECK (
    ("type" IN ('TRANSFER', 'SELLER_REMITTANCE') AND "counter_account_id" IS NOT NULL AND "counter_amount" IS NOT NULL AND "counter_account_id" <> "financial_account_id")
    OR ("type" NOT IN ('TRANSFER', 'SELLER_REMITTANCE') AND "counter_account_id" IS NULL AND "counter_amount" IS NULL)
);
ALTER TABLE "treasury_transactions" ADD CONSTRAINT "treasury_transactions_opening_shape" CHECK (
    ("type" = 'OPENING_BALANCE' AND "recognition" IS NOT NULL AND ("recognition" <> 'POST_NEW' OR "counterpart_account_id" IS NOT NULL))
    OR ("type" <> 'OPENING_BALANCE' AND "recognition" IS NULL)
);
ALTER TABLE "treasury_transactions" ADD CONSTRAINT "treasury_transactions_counterpart_required" CHECK (
    "type" NOT IN ('BANK_INTEREST_INCOME', 'OTHER_INCOME', 'OTHER_EXPENSE') OR "counterpart_account_id" IS NOT NULL
);

-- Pagos: la moneda original es todo-o-nada
ALTER TABLE "payments" ADD CONSTRAINT "payments_original_currency_all_or_nothing" CHECK (
    ("original_amount" IS NULL AND "original_currency_code" IS NULL AND "exchange_rate" IS NULL)
    OR ("original_amount" > 0 AND "original_currency_code" IS NOT NULL AND "exchange_rate" > 0)
);
ALTER TABLE "payments" ADD CONSTRAINT "payments_single_credit_source" CHECK (
    NOT ("customer_advance_id" IS NOT NULL AND "sales_adjustment_id" IS NOT NULL)
);

-- Anticipos
ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_amounts" CHECK (
    "amount" > 0 AND "tax_amount" >= 0 AND "tax_amount" < "amount"
);
ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_tax_voucher" CHECK (
    "tax_mode" <> 'TAX_ON_RECEIPT' OR ("fiscal_voucher_reference" IS NOT NULL AND "tax_amount" > 0)
);
ALTER TABLE "customer_advance_refunds" ADD CONSTRAINT "customer_advance_refunds_amount" CHECK ("amount" > 0);
ALTER TABLE "supplier_advances" ADD CONSTRAINT "supplier_advances_amounts" CHECK ("amount" > 0 AND "exchange_rate" > 0 AND "base_amount" > 0);
ALTER TABLE "supplier_advance_refunds" ADD CONSTRAINT "supplier_advance_refunds_amount" CHECK ("amount" > 0 AND "base_amount" > 0);

-- Ajustes
ALTER TABLE "sales_adjustments" ADD CONSTRAINT "sales_adjustments_amounts" CHECK (
    "net_amount" >= 0 AND "tax_amount" >= 0 AND "total_amount" = "net_amount" + "tax_amount" AND "total_amount" > 0
    AND "applied_to_balance" >= 0 AND "credited_to_customer" >= 0 AND "applied_to_balance" + "credited_to_customer" <= "total_amount"
);
ALTER TABLE "sales_adjustment_lines" ADD CONSTRAINT "sales_adjustment_lines_amounts" CHECK ("quantity" > 0 AND "net_amount" >= 0);
ALTER TABLE "purchase_adjustments" ADD CONSTRAINT "purchase_adjustments_amounts" CHECK (
    "net_amount" >= 0 AND "tax_amount" >= 0 AND "total_amount" = "net_amount" + "tax_amount" AND "total_amount" > 0
    AND "applied_to_balance" >= 0 AND "credited_by_supplier" >= 0 AND "applied_to_balance" + "credited_by_supplier" <= "total_amount"
);

-- Cuotas
ALTER TABLE "purchase_installments" ADD CONSTRAINT "purchase_installments_amount" CHECK ("amount" > 0 AND "number" > 0);
ALTER TABLE "payment_terms" ADD CONSTRAINT "payment_terms_days" CHECK ("days" >= 0);

-- Capas FIFO
ALTER TABLE "inventory_cost_layers" ADD CONSTRAINT "inventory_cost_layers_quantities" CHECK (
    "original_quantity" > 0 AND "remaining_quantity" >= 0 AND "remaining_quantity" <= "original_quantity"
    AND "original_value" >= 0 AND "remaining_value" >= 0
);
ALTER TABLE "inventory_cost_layer_consumptions" ADD CONSTRAINT "inventory_cost_layer_consumptions_amounts" CHECK ("quantity" > 0 AND "value" >= 0);
ALTER TABLE "inventory_opening_valuation_lines" ADD CONSTRAINT "inventory_opening_valuation_lines_amounts" CHECK ("quantity" > 0 AND "unit_cost" >= 0 AND "total_value" >= 0);
ALTER TABLE "inventory_adjustment_requests" ADD CONSTRAINT "inventory_adjustment_requests_quantity" CHECK ("quantity" > 0 AND ("declared_unit_cost" IS NULL OR "declared_unit_cost" >= 0));

-- Capitalización de importaciones: reparto exacto y sin importes negativos
ALTER TABLE "import_cost_capitalization_lines" ADD CONSTRAINT "import_cost_capitalization_lines_split" CHECK (
    "attributable_amount" >= 0 AND "to_inventory" >= 0 AND "to_cost_of_sales" >= 0 AND "to_period_expense" >= 0
    AND "to_inventory" + "to_cost_of_sales" + "to_period_expense" = "attributable_amount"
);

-- Activos fijos
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_amounts" CHECK (
    "acquisition_cost" > 0 AND "residual_value" >= 0 AND "residual_value" <= "acquisition_cost" AND "useful_life_months" > 0
    AND "accumulated_depreciation" >= 0 AND "accumulated_depreciation" <= "acquisition_cost" - "residual_value"
);
ALTER TABLE "depreciation_lines" ADD CONSTRAINT "depreciation_lines_amount" CHECK ("amount" >= 0);
-- Una sola depreciación activa por activo y periodo.
CREATE UNIQUE INDEX "depreciation_lines_one_active_per_asset_period" ON "depreciation_lines" ("asset_id", "period_id") WHERE "active" = true;
CREATE UNIQUE INDEX "fx_revaluation_runs_one_posted_per_period" ON "fx_revaluation_runs" ("period_id") WHERE "status" = 'POSTED';
CREATE UNIQUE INDEX "depreciation_runs_one_posted_per_period" ON "depreciation_runs" ("period_id") WHERE "status" = 'POSTED';

-- Un solo registro activo de ajuste por línea de venta no es necesario; la validación de cantidades vive en el servicio.
ALTER TABLE "exchange_rates" ADD CONSTRAINT "exchange_rates_positive" CHECK ("rate" > 0);
ALTER TABLE "fx_revaluation_lines" ADD CONSTRAINT "fx_revaluation_lines_rate" CHECK ("closing_rate" > 0);

-- Métodos de pago internos de sistema (aplicación de anticipos y de ajustes). No se pueden usar
-- para cobrar ni administrar: `active=false` e `is_system=true`.
INSERT INTO "payment_methods" ("id", "code", "name", "active", "requires_reference", "affects_cash_drawer", "accounting_destination", "sort_order", "is_system", "created_at", "updated_at") VALUES
  (gen_random_uuid(), 'ADVANCE_APPLICATION', 'Aplicación de anticipo de cliente', false, false, false, 'CUSTOMER_ADVANCE', 900, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SALES_ADJUSTMENT_CREDIT', 'Ajuste comercial interno', false, false, false, 'SALES_ADJUSTMENT', 901, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'SUPPLIER_ADVANCE_APPLICATION', 'Aplicación de anticipo a proveedor', false, false, false, 'SUPPLIER_ADVANCE', 902, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'PURCHASE_ADJUSTMENT_CREDIT', 'Ajuste de compra interno', false, false, false, 'PURCHASE_ADJUSTMENT', 903, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;
