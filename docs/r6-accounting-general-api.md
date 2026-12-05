# R6 — Contabilidad general (Nivel 1): contrato de API

Plan y decisiones: [r6-accounting-general-plan.md](r6-accounting-general-plan.md). Todos los endpoints cuelgan de `/api/v1`, usan cookie HttpOnly y el contrato de errores R4 (`code`, `kind`, `errors[]`; R6 añade `details` para datos estructurados).

## Roles
| Acción | ADMIN | ACCOUNTANT | MANAGEMENT | Otros |
|---|---|---|---|---|
| Leer (plan, claves, periodos, ejercicios, integridad, estados, libros) | sí | sí | sí | 403 |
| Plan de cuentas, clasificación, claves, importaciones, catálogos, códigos legados | sí | sí | no | 403 |
| Desasignar claves **centrales** | sí | no | no | 403 |
| Periodos mensuales, cierre/apertura de ejercicio, saldos iniciales, ajustes | sí | sí | no | 403 |
| Reabrir un **ejercicio** | sí | no | no | 403 |

## Cambios de contrato (frontend actualizado en la misma entrega)
- `PATCH /chart-of-accounts/system-keys/:systemKey`: **`reason` obligatorio**; valida tipo de cuenta compatible; responde la cuenta + `previousHolder`.
- `POST /accounting/periods/:id/reopen`: **`reason` obligatorio**; solo con ejercicio abierto y en orden inverso.
- `POST /accounting/periods/:id/close`: acepta `{ acknowledgeWarnings }`; cronológico y con lista de verificación; **diciembre responde 409 `USE_ANNUAL_CLOSE`** (se cierra con el cierre anual).
- `POST /chart-of-accounts`, `PATCH /chart-of-accounts/:id`: `statementSection`, `cashFlowCategory`, `normalBalance` (+ `reason` al reclasificar una cuenta con movimiento). Respuestas incluyen además `origin`, `catalogVersion`, `legacyCode`. `normalBalance` ahora es **persistido** (una correctora puede ser contraria a su tipo).
- Asientos manuales: `entryKind` (`STANDARD|ADJUSTMENT|REGULARIZATION`) y `relatedEntryId`. `OPENING` y `CLOSING_*` solo los generan sus flujos.
- Errores de clave sin asignar en ventas, cobros y compras: **500 → 409 `ACCOUNTING_MAPPING_MISSING`** con `details.missingKeys`.
- Mayor (`GET /accounting/reports/ledger`): `consolidated`, `excludeClosingEntries`. Balance de comprobación: `excludeClosingEntries`. `AccountingSourceType` suma `OPENING`, `CLOSING_RESULT`, `CLOSING_TRANSFER`.

## Endpoints nuevos
**Claves:** `GET /chart-of-accounts/system-keys` (18 claves con estado/impacto), `POST /chart-of-accounts/system-keys/:systemKey/unassign` `{reason}`.
**Catálogos:** `GET /chart-of-accounts/catalogs`, `POST …/catalogs/:version/preview|install` (`{previewHash}`; 409 `CATALOG_PREVIEW_STALE`). Incluye `PCGE-2019-L3` (PCGE Modificado 2019, Resolución 002-2019-EF/30; elementos 0 a 8: 82 cuentas y 322 subcuentas de hasta 3 dígitos; fuente `cdn.www.gob.pe/.../PCGE_2019.pdf`, checksum verificado al leer). Nunca se instala solo ni sobre bases existentes sin acción explícita; agrupadoras nacen activas y las cuentas de movimiento **inactivas y sin clasificar** (pendientes). Ver `src/accounting/catalogs/README.md`.
**Códigos legados:** `POST /chart-of-accounts/legacy-codes/preview|apply` (`{mappings:[{accountId,targetCode}], reason}`).
**Importación del plan:** `GET …/import/template`, `POST …/import/preview` (multipart `file`, `mode`), `POST …/import/confirm` (`{batchId}`; 409 `IMPORT_BATCH_EXPIRED`).
**Periodos:** `GET /accounting/periods/:id/close-checklist`, `GET …/:id/events`.
**Ejercicios:** `GET|POST /accounting/fiscal-years`, `GET …/:id`, `…/:id/close-checklist`, `…/:id/result-preview`, `POST …/:id/close` (`{acknowledgeWarnings}`), `POST …/:id/reopen` (`{reason}`, solo ADMIN).
**Saldos iniciales:** `GET /accounting/opening-balances`, `…/template`, `POST …/preview` (multipart), `…/confirm`, `…/revert`.
**Desactivación masiva:** `POST /chart-of-accounts/bulk-deactivate/preview` (`{origin?, catalogVersion?, accountIds?}` → `eligible[]`, `blocked[]` con motivo, `previewHash`) y `…/confirm` (`+ previewHash, reason`; 409 `BULK_PREVIEW_STALE`). Protege cuentas con movimientos/borradores, claves del motor, destinos de reclasificación y jerarquías con hijas activas fuera de la selección.
**Parámetros:** `GET|PATCH /accounting/settings` (clasificación de intereses; sin valor por defecto), `PUT|DELETE /accounting/cash-flow-classifications/:entryId` (el flujo devuelve `unclassifiedEntries` para clasificar por asiento).
**Integridad:** `GET /accounting/integrity/check` (solo lectura).
**Estados:** `GET /accounting/reports/{balance-sheet,income-statement,cash-flow,equity-changes}` y `…/export.xlsx`.

## Clasificación (regla de negocio)
- **Cuenta de movimiento nueva** (`POST /chart-of-accounts`, importación, o volverla postable): `statementSection` **obligatoria** (400 `STATEMENT_SECTION_REQUIRED`); `NONE` = no corresponde a un estado (cuentas de orden u otras). Las agrupadoras no la requieren.
- **Activar** una cuenta de movimiento sin sección (origen distinto de `LEGACY_SYSTEM`): 409 `CLASSIFICATION_REQUIRED`.
- **Históricas sin clasificar** siguen accesibles; aparecen «Pendiente de clasificar» y los estados las listan (`INCOMPLETE`). Nada se asigna ni se modifica automáticamente.
- Tipo `MEMO` (cuentas de orden / saldos intermedios, p. ej. elemento 8 del PCGE): no participa en los estados.

## Decisiones sobre los elementos 0, 8 y 9 del PCGE (validación del contador pendiente)
- **Elemento 8 ≠ elemento 0.** El elemento 8 son *saldos intermediarios de gestión y determinación del resultado*; el elemento 0 son *cuentas de orden* (compromisos y contingencias que no afectan patrimonio ni resultados).
- **80–85** (margen comercial … resultado antes de participaciones e impuestos): tipo `MEMO`, sección `NONE` (no se presentan en los estados; no se barren en el cierre).
- **88 Impuesto a la renta (881 corriente, 882 diferido):** `EXPENSE`. El PCGE 2019 la define como el gasto del impuesto; por eso entra al resultado, al estado de resultados (sección `INCOME_TAX`, a asignar por el contador) y al barrido del cierre anual. **No existe la cuenta 87**: «participaciones de los trabajadores» pertenecía al plan anterior y el PCGE 2019 no la incluye.
- **89 Determinación del resultado (891 utilidad, 892 pérdida):** `EQUITY` (el PCGE la integra al patrimonio y la traslada a la 59). Es el destino natural de `INCOME_SUMMARY`; `RETAINED_EARNINGS` apunta a la 59x. El cierre anual genera exactamente ese flujo (resultado → resumen → resultados acumulados). Solo una cuenta puede sostener cada clave: el contador elige 891, 892 u otra.
- **Correctoras:** naturaleza acreedora en 19, 29, 36 y 39 (activo); deudora en 502, 512, 592 y 892 (patrimonio); 74 `CONTRA_REVENUE`; 69 `COST`. El signo en los estados lo fija la sección, no la naturaleza de la cuenta.
- **Elemento 0 (cuentas de orden):** el Capítulo II no las enumera; se toman de la nomenclatura oficial del Capítulo III: 01–04 (deudoras, la 04 es la contrapartida) y 06–09 (acreedoras, la 09 es la contrapartida). Tipo `MEMO`, sección `NONE`.
- **Elemento 9** (contabilidad analítica): **no se incluye**; el PCGE deja su desarrollo a criterio de cada entidad.

## Códigos de error estables
`ACCOUNTING_MAPPING_MISSING`, `PERIOD_CLOSED`, `FISCAL_YEAR_CLOSED`, `PERIOD_ORDER_VIOLATION`, `FISCAL_YEAR_ORDER_VIOLATION`, `USE_ANNUAL_CLOSE`, `CLOSE_CHECKLIST_BLOCKED`, `CLOSE_CHECKLIST_WARNINGS_UNACKNOWLEDGED`, `IMPORT_BATCH_EXPIRED`, `IMPORT_VALIDATION_FAILED`, `OPENING_ALREADY_EXISTS`, `OPENING_NOT_REVERTIBLE`, `ACCOUNT_CLASSIFICATION_LOCKED`, `ACCOUNT_CODE_CONFLICT`, `CATALOG_PREVIEW_STALE`, `SYSTEM_KEY_TYPE_INCOMPATIBLE`, `SYSTEM_KEY_NOT_ASSIGNED`, `REASON_REQUIRED`, `STATEMENT_SECTION_REQUIRED`, `CLASSIFICATION_REQUIRED`, `BULK_PREVIEW_STALE`, `CATALOG_CHECKSUM_MISMATCH`.

## Reglas de los estados (informe de gestión; sin validez fiscal)
- OPENING = saldo inicial, nunca movimiento; `CLOSING_*` (y sus reversiones) nunca son movimiento operativo; el balance acumula todo.
- El signo de una cuenta lo fija la **sección**: una correctora queda negativa dentro de su sección.
- Cuenta sin sección con saldo/movimiento → `status=INCOMPLETE` con las cuentas listadas; nunca se inventa un número.
- Flujo de efectivo: atribución por asiento (solo asientos con línea de efectivo; una compra financiada con deuda no aparece); override por asiento; intereses según `accounting/settings` (sin configurar y con movimientos → `INCOMPLETE`).
- Antes del cierre anual la utilidad se muestra como línea calculada; después del cierre vale 0 (ya está en resultados acumulados).

## Migraciones (41–43; no aplicadas a `pos_db` ni `pos_db_test`)
`20261201000000_r6_accounting_enum_values`, `20261201000100_r6_accounting_general_structure`, `20261201000200_r6_accounting_integrity_triggers`. Triggers: partida doble al COMMIT, líneas selladas (`line_count`), inmutabilidad (UPDATE/DELETE/TRUNCATE), periodo/ejercicio cerrado (con `FOR SHARE`). Solo aplican a filas nuevas.
