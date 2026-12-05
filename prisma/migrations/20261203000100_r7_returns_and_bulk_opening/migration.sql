-- R7 (cierre): devoluciones a proveedores, consumo devuelto de capas FIFO y carga masiva de saldos iniciales. Aditiva.
-- AlterEnum

-- AlterEnum

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.



-- AlterTable
ALTER TABLE "inventory_cost_layer_consumptions" ADD COLUMN     "returned_quantity" DECIMAL(14,3) NOT NULL DEFAULT 0,
ADD COLUMN     "returned_value" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "inventory_opening_valuations" ADD COLUMN     "source_file_hash" VARCHAR(64);

-- AlterTable
ALTER TABLE "inventory_valuations" ADD COLUMN     "purchase_return_line_id" UUID,
ADD COLUMN     "sales_adjustment_line_id" UUID;

-- AlterTable
ALTER TABLE "supplier_payments" ADD COLUMN     "purchase_return_id" UUID;

-- CreateTable
CREATE TABLE "purchase_returns" (
    "id" UUID NOT NULL,
    "number" VARCHAR(30) NOT NULL,
    "status" "DocumentLifecycleStatus" NOT NULL DEFAULT 'CONFIRMED',
    "purchase_invoice_id" UUID NOT NULL,
    "purchase_receipt_id" UUID NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "total_cost" DECIMAL(14,2) NOT NULL,
    "idempotency_key" VARCHAR(100),
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMP(3),
    "cancellation_reason" VARCHAR(200),

    CONSTRAINT "purchase_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "purchase_return_lines" (
    "id" UUID NOT NULL,
    "return_id" UUID NOT NULL,
    "purchase_receipt_line_id" UUID NOT NULL,
    "quantity" DECIMAL(14,3) NOT NULL,
    "cost_amount" DECIMAL(14,2) NOT NULL,
    "location_id" UUID NOT NULL,

    CONSTRAINT "purchase_return_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "purchase_returns_number_key" ON "purchase_returns"("number");

-- CreateIndex
CREATE INDEX "purchase_returns_purchase_invoice_id_status_idx" ON "purchase_returns"("purchase_invoice_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_returns_created_by_user_id_idempotency_key_key" ON "purchase_returns"("created_by_user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "purchase_return_lines_return_id_idx" ON "purchase_return_lines"("return_id");

-- CreateIndex
CREATE INDEX "purchase_return_lines_purchase_receipt_line_id_idx" ON "purchase_return_lines"("purchase_receipt_line_id");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_opening_valuations_source_file_hash_key" ON "inventory_opening_valuations"("source_file_hash");

-- AddForeignKey
ALTER TABLE "inventory_valuations" ADD CONSTRAINT "inventory_valuations_sales_adjustment_line_id_fkey" FOREIGN KEY ("sales_adjustment_line_id") REFERENCES "sales_adjustment_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_valuations" ADD CONSTRAINT "inventory_valuations_purchase_return_line_id_fkey" FOREIGN KEY ("purchase_return_line_id") REFERENCES "purchase_return_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_purchase_return_id_fkey" FOREIGN KEY ("purchase_return_id") REFERENCES "purchase_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_purchase_invoice_id_fkey" FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_purchase_receipt_id_fkey" FOREIGN KEY ("purchase_receipt_id") REFERENCES "purchase_receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_return_lines" ADD CONSTRAINT "purchase_return_lines_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "purchase_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_return_lines" ADD CONSTRAINT "purchase_return_lines_purchase_receipt_line_id_fkey" FOREIGN KEY ("purchase_receipt_line_id") REFERENCES "purchase_receipt_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_return_lines" ADD CONSTRAINT "purchase_return_lines_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "warehouse_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- Valorización: nuevas fuentes (devolución de venta y devolución a proveedor).
ALTER TABLE "inventory_valuations" DROP CONSTRAINT "inventory_valuations_source_reference_consistency";
ALTER TABLE "inventory_valuations" ADD CONSTRAINT "inventory_valuations_source_reference_consistency" CHECK (
    ("source_type" = 'PURCHASE_RECEIPT' AND "purchase_receipt_line_id" IS NOT NULL AND "sale_item_id" IS NULL AND "opening_line_id" IS NULL AND "adjustment_request_id" IS NULL AND "sales_adjustment_line_id" IS NULL AND "purchase_return_line_id" IS NULL)
    OR ("source_type" = 'SALE' AND "sale_item_id" IS NOT NULL AND "purchase_receipt_line_id" IS NULL AND "opening_line_id" IS NULL AND "adjustment_request_id" IS NULL AND "sales_adjustment_line_id" IS NULL AND "purchase_return_line_id" IS NULL)
    OR ("source_type" = 'OPENING' AND "opening_line_id" IS NOT NULL AND "purchase_receipt_line_id" IS NULL AND "sale_item_id" IS NULL AND "adjustment_request_id" IS NULL AND "sales_adjustment_line_id" IS NULL AND "purchase_return_line_id" IS NULL)
    OR ("source_type" IN ('ADJUSTMENT_IN', 'ADJUSTMENT_OUT') AND "adjustment_request_id" IS NOT NULL AND "purchase_receipt_line_id" IS NULL AND "sale_item_id" IS NULL AND "opening_line_id" IS NULL AND "sales_adjustment_line_id" IS NULL AND "purchase_return_line_id" IS NULL)
    OR ("source_type" = 'SALE_RETURN' AND "sales_adjustment_line_id" IS NOT NULL AND "purchase_receipt_line_id" IS NULL AND "sale_item_id" IS NULL AND "opening_line_id" IS NULL AND "adjustment_request_id" IS NULL AND "purchase_return_line_id" IS NULL)
    OR ("source_type" = 'SUPPLIER_RETURN' AND "purchase_return_line_id" IS NOT NULL AND "purchase_receipt_line_id" IS NULL AND "sale_item_id" IS NULL AND "opening_line_id" IS NULL AND "adjustment_request_id" IS NULL AND "sales_adjustment_line_id" IS NULL)
);
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_total" CHECK ("total_cost" >= 0);
ALTER TABLE "purchase_return_lines" ADD CONSTRAINT "purchase_return_lines_amounts" CHECK ("quantity" > 0 AND "cost_amount" >= 0);
ALTER TABLE "inventory_cost_layer_consumptions" ADD CONSTRAINT "inventory_cost_layer_consumptions_returned" CHECK ("returned_quantity" >= 0 AND "returned_quantity" <= "quantity" AND "returned_value" >= 0 AND "returned_value" <= "value");

-- CreateTable
CREATE TABLE "inventory_cost_layer_returns" (
    "id" UUID NOT NULL,
    "valuation_id" UUID NOT NULL,
    "layer_id" UUID NOT NULL,
    "consumption_id" UUID,
    "quantity" DECIMAL(14,3) NOT NULL,
    "value" DECIMAL(14,2) NOT NULL,
    "reversed_at" TIMESTAMP(3),

    CONSTRAINT "inventory_cost_layer_returns_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "inventory_cost_layer_returns_valuation_id_idx" ON "inventory_cost_layer_returns"("valuation_id");

-- AddForeignKey
ALTER TABLE "inventory_cost_layer_returns" ADD CONSTRAINT "inventory_cost_layer_returns_valuation_id_fkey" FOREIGN KEY ("valuation_id") REFERENCES "inventory_valuations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_cost_layer_returns" ADD CONSTRAINT "inventory_cost_layer_returns_layer_id_fkey" FOREIGN KEY ("layer_id") REFERENCES "inventory_cost_layers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_cost_layer_returns" ADD CONSTRAINT "inventory_cost_layer_returns_consumption_id_fkey" FOREIGN KEY ("consumption_id") REFERENCES "inventory_cost_layer_consumptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "inventory_cost_layer_returns" ADD CONSTRAINT "inventory_cost_layer_returns_amounts" CHECK ("quantity" > 0 AND "value" >= 0);
