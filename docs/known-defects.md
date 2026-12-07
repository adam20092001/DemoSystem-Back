# Defectos conocidos pendientes

Registrados el 2026-12-07 durante la corrección de BUG-01 y BUG-02. Identificados por revisión de código; **BUG-03, BUG-04 y BUG-06 siguen sin corregir**.

## BUG-03 — Estado de cuenta del proveedor suma facturas anuladas

- **Dónde:** `supplierStatement()` en `src/accounting-integrated/payables.service.ts` (`GET /payables/suppliers/:id/statement`).
- **Qué ocurre:** incluye facturas `CONFIRMED` y `CANCELLED` como cargo `FACTURA`, pero no genera ningún evento de anulación de la factura. El saldo final queda inflado por cada factura anulada.
- **Relacionado:** mezcla fechas (`issueDate`, `paymentDate`) con instantes (`cancelledAt`) y no permite elegir intervalo ni fecha de corte.

## BUG-04 — La conciliación del cierre compara saldos actuales

- **Dónde:** `computeControls()` en `src/accounting-integrated/controls.calculator.ts`, usada por el resumen de controles y el checklist de cierre.
- **Qué ocurre:** compara el auxiliar y el Libro Mayor **a hoy**, no al final del periodo que se está cerrando. Los movimientos posteriores al periodo influyen en las diferencias que se muestran.

## BUG-06 — `ACCOUNTANT` no puede operar sobre ventas en cuentas por cobrar

- **Dónde:** `canOperateSale()` en `src/sales/sale-access.policy.ts`, usada por `applyAdvance()`, `createAdjustment()` y `setDueDate()` de `src/accounting-integrated/receivables.service.ts`.
- **Qué ocurre:** las rutas admiten `ACCOUNTANT`, pero la política de operación no contempla ese rol: responden 404 «Venta no encontrada».
- **Por qué no se corrigió:** BUG-05 autorizó solo lectura. Requiere decidir si el contador debe tener estas escrituras.

## LIM-01 — Extractos bancarios importados antes de la corrección de importes

- **Qué ocurre:** un extracto importado con el lector anterior puede tener montos mal leídos (`1,50` como `150`; en CSV, `1.500` como `1.5` o `1,50` sin comillas como `1`). No se detectan ni se corrigen automáticamente.
- **Efecto:** los montos guardados afectan las sugerencias y el resultado de la conciliación bancaria de esa cuenta.
- **No hay vía para eliminar un extracto.** Reimportar el archivo corregido no se detecta como duplicado (la huella depende de los importes), así que las líneas quedarían dos veces; solo pueden marcarse como ignoradas una a una.
- **Cómo revisarlo:** comparar los montos de cada extracto con el archivo original del banco.
- **Aperturas:** el mismo lector anterior pudo afectar saldos iniciales ya contabilizados; esos sí pueden revertirse antes del primer cierre.

## Corregidos

- **BUG-05** (`ACCOUNTANT` sin acceso a la antigüedad ni al estado de cuenta del cliente): corregido el 2026-12-07 con un alcance de lectura propio de esos dos reportes (`receivableReportScopeWhere`).
