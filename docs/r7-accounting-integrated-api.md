# R7 — Contabilidad integrada (Nivel 2): contrato de la API

Prefijo `/api/v1`. Autenticación por cookie HttpOnly; el rol activo decide el acceso (doble capa: `@Roles` + guardia de servicio). Errores con el contrato de R4 (`code`, `kind`, `errors[]`). Todo asiento nuevo lo postea `AccountingEngine`; ninguna cuenta contable está codificada en servicios: las claves de asignación se configuran en `PATCH /chart-of-accounts/system-keys/:key` y, sin ellas, la operación responde **409 `ACCOUNTING_MAPPING_MISSING`** con las claves faltantes.

## Claves nuevas del motor (16, sin mapeo sembrado)
`CUSTOMER_ADVANCES`, `SALES_RETURNS`, `SUPPLIER_ADVANCES`, `PURCHASE_RETURNS_AND_DISCOUNTS`, `PURCHASE_IMPORT_COST_CLEARING`, `IMPORT_PERIOD_EXPENSE`, `MERCHANDISE_IN_TRANSIT` (guía), `INVENTORY_ADJUSTMENT_LOSS/GAIN`, `BANK_FEES_EXPENSE`, `BANK_INTEREST_INCOME`, `FX_UNREALIZED_GAIN/LOSS`, `FIXED_ASSET_DISPOSAL_GAIN/LOSS`, `CASH_OVER_SHORT`. Las cuentas de cuentas financieras, categorías de activos y categorías de gasto se configuran en su propia entidad.

## Parámetros y valorización — `valuation-admin`
| Ruta | Roles | Descripción |
|---|---|---|
| `GET/PUT settings` | lee ADMIN/ACCOUNTANT/MANAGEMENT; escribe ADMIN/ACCOUNTANT | `advanceTaxMode` (`DEFER_TO_SALE`/`TAX_ON_RECEIPT`/null), `defaultValuationMethod`, `materialityAmount` |
| `PATCH products/:id/method` | ADMIN/ACCOUNTANT | Asigna/cambia el método con candado: con historial exige `reason` (≥10), conciliación previa (stock físico = cantidad valorizada), fecha de corte no futura; nunca recalcula costos históricos ni permite quitar el método |
| `GET unvalued`, `GET products/:id/kardex?from&to` | lectura contable | Existencias sin valorizar; kardex valorizado |
| `GET/POST openings`, `POST openings/:id/confirm` | ADMIN/ACCOUNTANT | Saldo inicial valorizado. `recognition=LINK_EXISTING` solo vincula y concilia con el asiento de apertura (409 `OPENING_ENTRY_NOT_FOUND` si no existe); `POST_NEW` genera el asiento con la contrapartida autorizada |
| `GET/POST adjustments`, `POST adjustments/:id/approve|reject` | solicita ADMIN/ACCOUNTANT/WAREHOUSE; aprueba ADMIN/ACCOUNTANT | Ajustes de inventario con aprobación: mueve stock, valoriza (FIFO/promedio) y postea pérdida/ganancia |

FIFO: `InventoryCostLayer` (capas) y `InventoryCostLayerConsumption`; las anulaciones restituyen las capas exactas. El promedio ponderado incluye los costos adicionales capitalizados.

## Importaciones — `import-capitalization`
`GET/PUT policies[/:category]` (política por categoría: `CAPITALIZABLE`/`PERIOD_EXPENSE`/`RECOVERABLE_TAX`; escribe el contador) · `GET operations/:id/preview` · `POST operations/:id/capitalize` (`Idempotency-Key`; ADMIN/ACCOUNTANT/PURCHASING) · `GET operations/:id` · `GET operations/:id/cost-summary` · `POST :id/reverse`. Sin política, factura de gasto sin confirmar/en otra moneda o producto sin valorizar: la fila queda bloqueada (`problems[]`) y **no** se capitaliza. La parte ya consumida se regulariza contra `COST_OF_GOODS_SOLD`. La factura de gastos usa el propósito `IMPORT_COST`.

## Tesorería — `treasury`
Cuentas (`BANK`/`CASH`/`PETTY_CASH`/`SELLER_FUND`), libro unificado (vista sobre cobros, pagos, anticipos y movimientos propios), estado de cuenta, movimientos (`OPENING_BALANCE`, `TRANSFER`, `SELLER_REMITTANCE`, `BANK_FEE`, `BANK_INTEREST_INCOME`, `OTHER_INCOME`, `OTHER_EXPENSE`), extractos CSV/XLSX (`statements/preview` e importación con `file` multipart; columnas `fecha, descripcion, referencia, monto`; hash anti-duplicados), conciliación manual asistida (`lines/:id/suggestions|matches|ignore`, `DELETE matches/:id`), `accounts/:id/bank-reconciliation`, `seller-funds`, `reconciliation`. El vendedor ve solo su fondo y los movimientos que él registró.

Cobros: `PaymentEngine` resuelve la cuenta financiera (explícita > fondo del cobrador con `receivesCollections` > por defecto del método > cuentas de sistema `CASH`/`BANK`). `POST /sales/:id/payments` acepta `financialAccountId`, `originalAmount`, `originalCurrencyCode`, `exchangeRate` (el `amount` debe ser el equivalente funcional exacto).

## Cuentas por cobrar — `receivables`
> `aging`, `customers/:id/statement`, `due-date` y la importación de extractos cambiaron después de R7: ver `bugfix-receivables-and-imports-api.md`.
> El estado de cuenta del proveedor, las conciliaciones y los permisos del contador cambiaron después: ver `bugfix-statement-controls-permissions-api.md`.

`advances` (alta, `apply`, `refund`, `cancel`), `adjustments` (borrador → `confirm`/`cancel`; documento interno, **no** nota de crédito electrónica; 409 con comprobante aceptado), `PATCH sales/:id/due-date`, `aging`, `customers/:id/statement`, `reconciliation`. Los anticipos exigen `advanceTaxMode`; con `TAX_ON_RECEIPT` exigen `fiscalVoucherReference` (R7 no emite comprobantes) y no pueden devolverse. La aplicación y su anulación pasan por `PaymentEngine` (métodos de sistema `ADVANCE_APPLICATION`, `SALES_ADJUSTMENT_CREDIT`).

## Cuentas por pagar y gastos — `payables`
`payment-terms`, `expense-categories`, `expense-report`, `invoices/:id/installments`, `invoices/:id/pay-immediately`, `advances` (alta, `apply`, `refund`, `cancel`), `adjustments` (descuento recibido), `suppliers/:id/statement`, **`ledger-reconciliation`** (auxiliar vs. Libro Mayor por cuentas históricas, con desglose por origen: compras, pagos/anticipos/ajustes, revaluación cambiaria y asientos manuales; complementa la verificación documental `GET /accounts-payable/reconciliation`).

## Moneda extranjera — `fx`
`rates` (inmutable una vez usado), `revaluations/preview|POST|:id/reverse`, `balances`. La diferencia no realizada se registra en `FX_REVALUATION`, exige revertir la anterior y se reversa el primer día del periodo siguiente.

## Activos fijos — `fixed-assets`
Categorías (cuentas y parámetros del contador), activos (compra de origen u opening `LINK_EXISTING`/`POST_NEW`), `depreciation/preview|POST|:id/reverse`, `:id/dispose`, `pending-purchases`, `reconciliation`. Sin tasas ni vidas útiles predeterminadas; campos tributarios solo reservados.

## Conciliaciones y cierre — `accounting-controls`
`GET summary` (6 controles: CxC, CxP, existencias, tesorería, activos fijos, costos de importación) y `POST exceptions` (solo diferencias ≤ materialidad, con categoría y motivo ≥30). El checklist de cierre mensual muestra diferencias y procesos pendientes (depreciación, revaluación, extractos) como advertencias; el **anual bloquea** diferencias sin explicación o materiales (D-12).

## Asientos manuales sobre cuentas de control (D-07)
`POST /accounting/manual-entries/:id/post` acepta `controlAccountReason` (obligatorio, ≥20) si el asiento toca CxC/CxP/anticipos/bancos/existencias/activos fijos; el asiento queda con `touchesControlAccount=true`.

## Devoluciones y carga masiva (cierre de R7)
- `POST /receivables/adjustments` (tipo `RETURN`, `returnToStock=true`) y `/confirm`: ahora también para productos **valorizados** (reingreso al costo original; revierte costo de ventas). `/cancel` retira el stock y revierte valorización y asiento. 409 `RETURN_WITHOUT_ORIGINAL_COST` si la venta no registró costo.
- `purchase-returns`: `GET /`, `GET /receipts/:id/lines` (recibido, devuelto, disponible), `POST /` (`Idempotency-Key`), `POST /:id/cancel`, `POST /:id/settle` (regularización financiera con importe definido por el usuario; el IGV no se automatiza), `POST /settlements/:paymentId/cancel`. Roles: ADMIN/ACCOUNTANT/PURCHASING; lectura además MANAGEMENT.
- `valuation-admin/openings/template` (XLSX), `openings/import/preview` y `openings/import` (multipart `file` + `accountingDate`, `recognition`, `inventoryAccountId`, `counterpartAccountId`, `previewHash`). Columnas: `sku`, `ubicacion` (opcional), `cantidad`, `costo_unitario`.
- Clave nueva `SUPPLIER_RETURNS_CLEARING`; fuentes contables nuevas `PURCHASE_RETURN`; fuentes de valorización `SALE_RETURN` y `SUPPLIER_RETURN`.

## Cierre definitivo: categoría de gasto y condición de pago en compras
- **Línea de factura de compra** (`POST/PATCH /purchase-invoices`): `expenseCategoryId` (opcional, UUID de `payables/expense-categories`). Solo con `purchasePurpose=OPERATING_EXPENSE` y concepto libre (sin `productId`): otro destino → 409 `EXPENSE_CATEGORY_PURPOSE_MISMATCH`; bien de catálogo → 409 `EXPENSE_CATEGORY_CATALOG_GOOD`; inexistente → 400; inactiva → 409 `EXPENSE_CATEGORY_INACTIVE` (también al confirmar). La cuenta de la categoría es el débito del asiento automático (en lugar de `PURCHASE_OPERATING_EXPENSE`); las líneas sin categoría conservan el comportamiento anterior. La respuesta incluye `expenseCategoryId`, `expenseCategoryCode` y `expenseCategoryName` (congelados). `payables/expense-report` agrupa por el nombre congelado y deja «Sin categoría» para lo histórico.
- **Cabecera**: `paymentTermId` (opcional; `null` en `PATCH` la retira y conserva el vencimiento). El vencimiento = `issueDate` + días de la condición; enviar `dueDate`/`paymentTermsDays` contradictorios → 409 `PAYMENT_TERM_DUE_DATE_MISMATCH` / `PAYMENT_TERM_DAYS_MISMATCH`; condición inactiva → 409 `PAYMENT_TERM_INACTIVE`. La respuesta incluye `paymentTermId`, `paymentTermCode`, `paymentTermName` y `paymentTermsDays` (congelados: editar la condición después no altera la compra). Cambiar `issueDate` recalcula el vencimiento con los días congelados. Vencimiento anterior a la emisión → 409 `DUE_DATE_BEFORE_ISSUE`.
- **Cuotas** (`PUT payables/invoices/:id/installments`): ninguna cuota puede vencer antes de la emisión (409 `INSTALLMENT_BEFORE_ISSUE`); si la compra tiene cuotas, editar total/emisión o confirmar exige que sigan sumando el total (409 `INSTALLMENTS_INCONSISTENT`; retirar las cuotas con `installments: []`).
- Migración `20261204000000_r7_purchase_expense_category_and_payment_term_snapshots`: 4 columnas nullable (aditiva).
