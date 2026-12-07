-- BUG-08: orden de captura de las lineas de factura de compra.
-- Aditiva y sin relleno: las lineas historicas quedan en NULL y conservan su
-- orden actual (created_at, id).
ALTER TABLE "purchase_invoice_lines" ADD COLUMN "position" INTEGER;
