-- R7 (cierre): valores de enum para devoluciones valorizadas y a proveedores.
ALTER TYPE "AccountingSourceType" ADD VALUE 'PURCHASE_RETURN';
ALTER TYPE "AccountingSystemKey" ADD VALUE 'SUPPLIER_RETURNS_CLEARING';
ALTER TYPE "InventoryValuationSourceType" ADD VALUE 'SALE_RETURN';
ALTER TYPE "InventoryValuationSourceType" ADD VALUE 'SUPPLIER_RETURN';
