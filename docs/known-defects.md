# Defectos conocidos pendientes

Última actualización: 2026-12-07. No quedan defectos numerados pendientes; LIM-01 y LIM-02 son limitaciones aceptadas.

## LIM-01 — Extractos bancarios importados antes de la corrección de importes

- **Qué ocurre:** un extracto importado con el lector anterior puede tener montos mal leídos (`1,50` como `150`; en CSV, `1.500` como `1.5` o `1,50` sin comillas como `1`). No se detectan ni se corrigen automáticamente.
- **Efecto:** los montos guardados afectan las sugerencias y el resultado de la conciliación bancaria de esa cuenta.
- **No hay vía para eliminar un extracto.** Reimportar el archivo corregido no se detecta como duplicado (la huella depende de los importes), así que las líneas quedarían dos veces; solo pueden marcarse como ignoradas una a una.
- **Cómo revisarlo:** comparar los montos de cada extracto con el archivo original del banco.
- **Aperturas:** el mismo lector anterior pudo afectar saldos iniciales ya contabilizados; esos sí pueden revertirse antes del primer cierre.

## LIM-02 — Anticipos de clientes: el código difiere de la matriz de R7

La matriz (`r7-accounting-integrated-plan.md` §10) indica que `ACCOUNTANT` solo **lee** los anticipos de clientes. El sistema le permite crearlos, devolverlos y anularlos. Se conserva por decisión del propietario (2026-12-07).

## Corregidos

- **BUG-03** (estado de cuenta del proveedor con facturas anuladas sin reversión): corregido el 2026-12-07; ver `bugfix-statement-controls-permissions-api.md`.
- **BUG-04** (conciliaciones de cierre con saldos actuales): corregido el 2026-12-07 en los seis controles. Incluye la fecha del libro de tesorería, que adelantaba un día los movimientos de la tarde.
- **BUG-05** (`ACCOUNTANT` sin acceso a la antigüedad ni al estado de cuenta del cliente): corregido el 2026-12-07 con un alcance de lectura propio de esos dos reportes (`receivableReportScopeWhere`).
- **BUG-06** (`ACCOUNTANT` recibía 404 al operar sobre ventas en cuentas por cobrar): resuelto el 2026-12-07 conforme a la matriz de R7: recibe 403 y no se ampliaron permisos.
- **BUG-07** (interés bancario sin contrapartida respondía 500): corregido el 2026-12-07; la contrapartida es la cuenta asignada a `BANK_INTEREST_INCOME`.
- **BUG-08** (las líneas de una factura de compra podían no respetar el orden de captura): corregido el 2026-12-07 con la columna `position` (migración 49). Cada factura se leía siempre en el mismo orden, pero ese orden podía diferir del capturado. Las facturas anteriores conservan el suyo. Era la causa del 76/77 en la regresión de BUG-03, BUG-04 y BUG-06.
