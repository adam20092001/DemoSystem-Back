-- R7 (cierre): instantáneas aditivas para conservar en el historial de la compra la condición de pago y la
-- categoría de gasto aplicadas, aunque después se renombre o desactive su configuración. Solo columnas
-- NULLABLE nuevas: las facturas históricas quedan sin condición ni categoría (NULL) y no se reescribe ninguna fila.
ALTER TABLE "purchase_invoices"
  ADD COLUMN "payment_term_code_snapshot" VARCHAR(30),
  ADD COLUMN "payment_term_name_snapshot" VARCHAR(80);

ALTER TABLE "purchase_invoice_lines"
  ADD COLUMN "expense_category_code_snapshot" VARCHAR(30),
  ADD COLUMN "expense_category_name_snapshot" VARCHAR(100);
