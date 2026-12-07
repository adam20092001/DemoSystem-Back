# Defectos conocidos pendientes

Última actualización: 2026-12-07. Siguen sin corregir **BUG-07** y **BUG-08**; LIM-01 y LIM-02 son limitaciones aceptadas.

## BUG-07 — Interés bancario sin contrapartida responde 500

- **Dónde:** `POST /treasury/transactions` con `type=BANK_INTEREST_INCOME` y sin `counterpartAccountId`.
- **Qué ocurre:** el servicio prevé usar la clave `BANK_INTEREST_INCOME`, pero la restricción `treasury_transactions_counterpart_required` de la base exige contrapartida para ese tipo: la operación falla con 500.
- **Mientras tanto:** enviar `counterpartAccountId`.

## BUG-08 — El orden de las líneas de una factura de compra no es estable

- **Dónde:** `src/purchase-invoices/mappers/purchase-invoice.mapper.ts` ordena por `createdAt` e `id`.
- **Qué ocurre:** las líneas creadas juntas comparten `createdAt` y el desempate es un UUID aleatorio, así que pueden volver en otro orden. Provoca una intermitencia en `test/r7-purchase-categories-terms.e2e-spec.ts`.
- **Registro:** en la regresión del 2026-12-07 (R6, R7 y BUG-01 a BUG-06) el resultado fue **76 de 77**: falló el primer caso de esa suite, al recibir las líneas en orden inverso. La suite sola pasó 4 de 4. No se corrigió.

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
