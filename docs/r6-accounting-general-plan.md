# R6 — Nivel 1: Contabilidad general — Plan definitivo de implementación

> Documento único de referencia entre sesiones (consolida auditoría, plan original y revisión contra el código).
> Estado: **plan aprobado en lo funcional (D1–D10), pendiente de autorización de implementación.** No se ha modificado código, esquema ni bases de datos.
> Ramas previstas: `feat/r6-accounting-general` en `DemoSystem-Back` y en `DemoSystem-Front`. Un único PR por repositorio, commits lógicos por bloque. Sin commit/push sin autorización.
> Referencias de estado: backend `main` 830b8c9 (R5, 40 migraciones); frontend `main` 3d85071.

---

## 0. Decisiones aprobadas (D1–D10) y su forma final

| # | Decisión | Forma final en este plan |
|---|---|---|
| D1 | PCGE oficial MEF hasta subcuentas de 3 dígitos; el modelo admite 4, 5+ dígitos | Catálogo versionado en el repo, con procedencia y checksum. `code` ya es `VarChar(20)`: no requiere cambio de ancho |
| D2 | Libro continuo, sin duplicar saldos por aperturas anuales; mecanismo de saldos iniciales | `OPENING` único de incorporación; apertura anual = crear el siguiente ejercicio y verificar |
| D3 | Adecuación controlada de códigos legados, conservando `accountId`, trazabilidad y código anterior | Operación dedicada con mapeo **explícito** (nunca asumido); ver §A4 |
| D4 | Cuentas **postables** nuevas inactivas; agrupadoras utilizables | Agrupadoras `ACTIVE` (el servicio exige padre `ACTIVE`); hojas postables `INACTIVE`. Cuentas existentes intactas |
| D5 | Cierre mensual cronológico, ejercicios parciales, periodos históricos | Ver §C4; relación explícita diciembre ↔ cierre anual |
| D6 | `INCOME_SUMMARY` y `RETAINED_EARNINGS`; registro cubre las 18 claves | 16 + 2 = **18** |
| D7 | Clasificación de intereses configurable | Parámetro `AccountingSettings`; ver §D3 |
| D8 | Matriz de permisos de ACCOUNTANT; claves centrales protegidas | Ver §6 |
| D9 | Motivo obligatorio en reaperturas, reasignaciones y operaciones sensibles; actualizar el frontend a la vez | Ver §6 y §7 |
| D10 | Ejercicio = año calendario | `FiscalYear.year`; 12 periodos |

---

## 1. Resultado de la revisión contra el código: cambios respecto al plan original

Hallazgos verificados en el código real (no en memoria). Los marcados **[CRÍTICO]** habrían producido un defecto de integridad si se implementaba el plan original tal cual.

### 1.1 Correcciones de hecho
1. **16 claves, no 17** (ya reconocido): `CASH, BANK, ACCOUNTS_RECEIVABLE, VAT_PAYABLE, SALES_REVENUE, DISCOUNTS, ACCOUNTS_PAYABLE, VAT_RECEIVABLE, 5×PURCHASE_*, COST_OF_GOODS_SOLD, FX_GAIN_REALIZED, FX_LOSS_REALIZED`. R6 agrega 2 → 18.
2. **Son 30 las suites E2E que borran/actualizan asientos, no 10.** Lista por `grep` de `accountingEntry|accountingEntryLine|accountingPeriod .(update|delete|deleteMany)` en `test/`: 30 archivos más `test/helpers/purchasing-cleanup.ts`. El helper de pruebas debe ser **central** (un único módulo) y migrar los 30.
3. **La tabla se llama `chart_of_accounts` (modelo `Account`)**, no `accounts`. Las claves de la tabla de asientos son `accounting_entries`/`accounting_entry_lines`.
4. **`AccountingSourceType` ya tiene 7 valores** (`SALE, PAYMENT, MANUAL, PURCHASE, PURCHASE_RECEIPT, SUPPLIER_PAYMENT, COGS`), no 4. El índice único parcial `accounting_entries_one_original_per_source` (migración `20260816032150`) aplica a todos.
5. **`AccountType` ya incluye `CONTRA_REVENUE` y `COST`**; `accountNormalBalance()` (en `account-hierarchy.utils.ts`) deriva la naturaleza del tipo. Una cuenta correctora de activo (depreciación) o de patrimonio **no** es expresable hoy → el campo explícito `normalBalance` es necesario (confirmado).
6. **No existe ningún endpoint que liste las 16 claves** (frontend: `automaticKeys` local en `chart-of-accounts.page.ts`; `accounting.model.ts` duplica el union type). Confirmado. R6 crea el endpoint y el frontend lo consume.
7. **Frontend**: las páginas de contabilidad son pequeñas y planas (`accounting-periods.page.ts` 73 líneas, `accounting-reports.page.ts` 101, `chart-of-accounts.page.ts` 168, `accounting.service.ts` 74). El cambio de periodos envía `{}` (`changePeriodStatus`) → debe pasar a enviar `reason`. Rutas en `app.routes.ts` líneas 33–37 con `roleGuard` ADMIN/MANAGEMENT/ACCOUNTANT. El frontend usa pnpm; ya existe `DateInputComponent`, `saveDownload`, `requestErrorMessage`, `displayAccountingAmount`.

### 1.2 Defectos del plan original corregidos
| # | Defecto | Corrección |
|---|---|---|
| C1 **[CRÍTICO]** | **`prisma/seed.ts` hace `upsert` por `systemKey` con `update: { code, name, type }`** (líneas ~476–482). Tras adecuar códigos legados (D3), reejecutar el seed **revertiría `CASH` a su código anterior** (o chocaría con el único de `code`). | El seed pasa a `update: {}` para las 6 cuentas (crea solo si no existe titular de la clave). Prueba de regresión: renombrar → reseed → código intacto. |
| C2 **[CRÍTICO]** | Trigger de periodo cerrado en `BEFORE INSERT` sin lock = carrera cierre vs. posteo (correcciones 1 y 2 del encargo). | El trigger toma `SELECT … FOR SHARE` sobre `accounting_periods` y `fiscal_years`; el cierre toma `FOR UPDATE`. **Orden global de locks: ejercicio → periodo → (numeración)**. El motor toma `FiscalYear FOR SHARE` *antes* del `UPDATE … RETURNING` del periodo (evita deadlock ejercicio↔periodo entre posteo y cierre anual). |
| C3 **[CRÍTICO]** | "Inmutabilidad" con triggers `BEFORE UPDATE/DELETE/TRUNCATE` **no impide agregar líneas después** a un asiento ya contabilizado (requisito 1). | Columna `accounting_entries.line_count` (NULL en histórico). Trigger `BEFORE INSERT` en líneas: la entrada debe tener `line_count` no nulo y las líneas existentes `< line_count`. Trigger diferido: al COMMIT, `count(lines) = line_count`, `ΣDebe = ΣHaber`, `line_count ≥ 2`. Histórico (NULL) queda sellado: ninguna inserción. Se descarta el truco `xmin = txid_current()` (falla con subtransacciones/savepoints). El motor pasa `lineCount` en sus 7 sitios de creación mediante un único helper compartido. |
| C4 **[CRÍTICO]** | La reversión de un asiento de cierre usa hoy el `postedAt = ahora` del instante de reversión → caería en el periodo **actual**, no en diciembre del ejercicio cerrado, y el trigger de ejercicio cerrado la rechazaría. | `reverseOriginalForSource` acepta `accountingDate` explícita; para `CLOSING_*` se usa la fecha del original. La reversión de cierre **solo** ocurre dentro de la reapertura de ejercicio (ADMIN), que primero reabre ejercicio y diciembre. La reversión hereda `entryKind` del original. |
| C5 **[CRÍTICO]** | Con asientos de cierre únicos por `(sourceType, sourceId)`, un segundo cierre tras reapertura violaría el índice único (requisito 3) y la solución "quitar la restricción" está prohibida. | `FiscalYearCloseCycle` (historial de ciclos: `cycleNumber`, abierto/cerrado/revertido, quién, cuándo, motivo). `sourceId` de `CLOSING_RESULT`/`CLOSING_TRANSFER` = **id del ciclo**, no del ejercicio. Cada ciclo tiene su propio par ORIGINAL/REVERSAL; el índice único sigue intacto. Unicidad de ciclo vigente: índice único parcial `(fiscal_year_id) WHERE status='CLOSED'`. |
| C6 | "Excluir `OPENING` del Estado de resultados" produce inconsistencia con el balance en ejercicios parciales (requisito 5). | Regla única **OPENING = saldo inicial, nunca movimiento** en los 4 estados (ver §D0). |
| C7 | Flujo por variación de cuentas (indirecto puro) muestra una compra financiada con deuda como inversión **y** financiación ficticias (requisito 7). | Atribución **por asiento**: solo los asientos con línea en cuenta de efectivo generan flujo; categoría tomada de las contrapartidas; override explícito por asiento; presentación indirecta conciliada con la atribución directa; diferencia → `INCOMPLETE`. Ver §D3. |
| C8 | Signo de cuentas correctoras: el plan lo derivaba de la naturaleza de la cuenta. | El signo se deriva de la **naturaleza de la sección**: monto = (D−H) si la sección es deudora, (H−D) si acreedora. Una correctora queda negativa dentro de su sección sin lógica especial. |
| C9 | Periodos: faltaba la regla de gaps y de abrir periodos antiguos tras cerrar otros. | Ver §C4: no se puede **crear** un periodo anterior al último `CLOSED` (salvo ejercicio `ONBOARDING`), y el cierre exige que todo periodo existente anterior esté `CLOSED`. |
| C10 | "Resultado del ejercicio como línea calculada" en el balance mezcla ejercicios previos no cerrados con el actual. | Se separan dos líneas: *Resultado del ejercicio* (ejercicio del corte) y *Resultados de ejercicios anteriores no cerrados* (si existen). Después del cierre ambas valen 0. |
| C11 | El plan no definía el comportamiento de cuentas postables que reciben hijas. | Ver §A1: crear hija bajo cuenta postable sin historial ni clave → conversión explícita a agrupadora (con motivo y auditoría); con historial/clave → 409. |
| C12 | Se asumía que desasignar/reasignar claves del motor es seguro. | Validación cruzada: una clave **obligatoria** sin titular activo bloquea el posteo (409 `ACCOUNTING_MAPPING_MISSING`); `unassign` de claves centrales es solo ADMIN (ver §6). |
| C13 | `ACCOUNTANT` no podía ser "rol activo por defecto" (defecto histórico de A4.1, ya corregido). | Sin cambio: **no se modifican las reglas de selección del rol activo** (restricción del encargo). Las pruebas de ACCOUNTANT usan usuario cuyo único rol sea ACCOUNTANT. |
| C14 | Inconsistencia: el plan permitía `DEFAULT` posteos manuales con `entryKind` libre. | `entryKind` en borradores manuales solo `STANDARD`/`ADJUSTMENT`/`REGULARIZATION`; `OPENING` y `CLOSING_*` solo por sus flujos. CHECK en BD según `sourceType`. |

---

## 2. Funcionalidades existentes que se reutilizan (no duplicar)

| Necesidad | Se reutiliza |
|---|---|
| Único escritor de asientos | `AccountingEngine` (`src/accounting/accounting.engine.ts`): se **extiende**, no se duplica. Nuevos métodos: `postOpeningEntry`, `postClosingEntry`, y rutas de reversión con fecha explícita. Reutiliza `incrementJournalNumber()` y `resolveOpenPeriodIdForExplicitDate()` |
| Cuadre débito = crédito | `assertLinesBalanced()` / `assertManualDraftLinesBalanced()` |
| Asientos manuales (borrador → posteo → reversión) | `ManualJournalEntriesService` (para `ADJUSTMENT`, `REGULARIZATION` y borrador de `OPENING`), con el lock `FOR UPDATE` del borrador ya existente |
| Periodos | `AccountingPeriodsService` (se amplía: checklist, eventos, motivo, cronología) |
| Plan de cuentas, jerarquía, `reassignSystemKey()` | `ChartOfAccountsService` (se amplía) y `account-hierarchy.utils.ts` |
| Reportes REPEATABLE READ | patrón de `AccountingReportsService` (A3); misma transacción de snapshot |
| Excel | `ExcelExportService`, `ExcelColumn`, `sanitizeExcelString`, `MAX_EXPORT_ROWS=20000`, `EXPORT_PAGE_SIZE=100` (sin cambios); dependencia `exceljs` ya instalada |
| Validación de contenido de archivo | patrón de `PurchaseInvoiceAttachmentsModule` (R5: firma + estructura) para `.xlsx` |
| Contrato de errores por campo | `src/common/errors/error-contract.ts` (R4): `kind`, `errors[]`, códigos estables |
| Auditoría con whitelist de metadata | `AuditService` + `audit-action.enum.ts` (se agregan acciones y claves de metadata) |
| Locks advisory | patrón `pg_advisory_xact_lock` ya usado (SIRE DEMO, transferencias) |
| Fixtures de pruebas | `test/helpers/*` (`stock-fixtures`, `purchasing-cleanup`, guard `e2e-database-target`) |
| Frontend | `AccountingService`, `DateInputComponent`, `saveDownload`, `requestErrorMessage`, `roleGuard`, estilos `commercial-page.shared.scss` / `accounting.page.scss`, patrón de pestañas de `accounting-reports.page.ts` |

---

## 3. Alcance definitivo del Nivel 1

**Backend y frontend, ambos dentro de esta entrega:**

1. **Plan contable y catálogo PCGE** (instalación versionada, clasificación, jerarquía, activación).
2. **Importación masiva** de plan de cuentas y de saldos iniciales (Excel, preview/confirm).
3. **Clasificación y naturaleza contable** (`normalBalance`, `statementSection`, `cashFlowCategory`, `origin`, `legacyCode`, `catalogVersion`).
4. **Asignaciones automáticas** (18 claves): listado, reasignación con motivo, desasignación, validación de compatibilidad, errores 409 en vez de 500.
5. **Integridad del motor** (triggers en PostgreSQL, verificador histórico de solo lectura, helper de pruebas).
6. **Ejercicios contables** (`FiscalYear`), saldos iniciales y asiento de apertura.
7. **Ajustes y regularizaciones** (`entryKind`, `relatedEntryId`).
8. **Cierre y reapertura mensual y anual** con checklist, historial de eventos y ciclos.
9. **Mejoras al Libro Diario, Libro Mayor (consolidado) y Balance de comprobación.**
10. **Estados financieros**: situación financiera, resultados, flujo de efectivo, cambios en el patrimonio, con Excel.
11. **Permisos y auditoría.**
12. **Frontend Angular** equivalente a cada punto (ver §8).

**Fuera de alcance (Nivel 2/3):** FIFO, capitalización de importaciones, tesorería avanzada, notas de crédito, activos fijos/depreciación automática, IGV mensual/PDT, PLE, SIRE real, multimoneda de estados, revaluación, asientos anuales de apertura (D2), consolidación de empresas, validez fiscal. Los estados se rotulan **«Informe de gestión — no es un estado financiero certificado ni declaración tributaria»**.

---

## 4. Modelo de datos (migraciones 41–43, todas aditivas)

Las 40 migraciones históricas no se tocan. Se editan a mano donde Prisma no expresa el SQL. Se prueban **solo** en PostgreSQL descartable; **no** se aplican a `pos_db` ni `pos_db_test` sin autorización.

### Migración 41 — valores de enum (aparte por limitación de PostgreSQL, mismo caso que R1)
- `AccountingSystemKey` += `INCOME_SUMMARY`, `RETAINED_EARNINGS`.
- `AccountingSourceType` += `OPENING`, `CLOSING_RESULT`, `CLOSING_TRANSFER`.
- `RoleName` sin cambios.

### Migración 42 — estructura y backfill
**`Account` (`chart_of_accounts`) — columnas nuevas:**
| Columna | Notas |
|---|---|
| `normal_balance` `DEBIT/CREDIT` | backfill con la regla actual `accountNormalBalance(type)`; luego `NOT NULL` |
| `statement_section` (enum de 18 valores del plan original) | nullable; sin clasificar ≠ inventada |
| `cash_flow_category` (`CASH_EQUIVALENT, OPERATING, INVESTING, FINANCING, NON_CASH_ADJUSTMENT, NONE`) | nullable |
| `origin` (`LEGACY_SYSTEM, PCGE_STANDARD, COMPANY_IMPORT, MANUAL`) | backfill: las 6 sembradas `LEGACY_SYSTEM`, el resto `MANUAL` |
| `catalog_version` | nullable |
| `legacy_code` | nullable; se llena solo por la operación de adecuación |
| índice por `(origin)` y `(statement_section)` | |

**Tablas nuevas:**
- `fiscal_years` — `year` único, `status OPEN/CLOSED`, `origin NORMAL/ONBOARDING`, `ledger_start_date` (nullable, solo ONBOARDING), `opening_entry_id` único nullable, auditoría de quién/cuándo abrió/cerró/reabrió.
- `fiscal_year_close_cycles` — `fiscal_year_id`, `cycle_number`, `status CLOSED/REVERSED`, `closed_at/by`, `reverted_at/by`, `reopen_reason`; índice único `(fiscal_year_id, cycle_number)` y único parcial `(fiscal_year_id) WHERE status='CLOSED'`.
- `accounting_period_events` — historial `OPENED/CLOSED/REOPENED`, motivo, usuario, instante, checklist (JSON) al cerrar.
- `account_catalog_installs` — versión, checksum, usuario, conteos, hash de preview.
- `account_import_batches` — tipo (`CHART`/`OPENING`), filas validadas (JSON), `sha256`, usuario, `expires_at` (30 min), estado.
- `account_code_changes` — `account_id`, código anterior/nuevo, motivo, usuario, instante (**nunca se borra**).
- `cash_flow_classifications` — `entry_id` único, categoría, motivo, usuario (override por asiento).
- `accounting_settings` — fila única: `cashFlowInterestPaid`, `cashFlowInterestReceived` (`OPERATING/FINANCING/INVESTING`), `ledgerStartDate` opcional.

**Columnas nuevas en tablas existentes:**
- `accounting_periods.fiscal_year_id` (backfill desde `year`; se crea `FiscalYear OPEN` por cada año con periodos).
- `accounting_entries.entry_kind` (`STANDARD, OPENING, ADJUSTMENT, REGULARIZATION, CLOSING_RESULT, CLOSING_TRANSFER`; backfill `STANDARD`), `related_entry_id` nullable (self-FK Restrict), `line_count` nullable.
- `manual_journal_drafts.entry_kind` (solo `STANDARD/ADJUSTMENT/REGULARIZATION/OPENING`) y `related_entry_id`.
- CHECK: `entry_kind` consistente con `source_type`; `OPENING` solo `source_type='OPENING'`; `CLOSING_*` solo con su `source_type`; `related_entry_id` ≠ id propio.

### Migración 43 — funciones y triggers (separada para poder revertirla sola)
1. **Cuadre (diferido):** `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED` sobre `INSERT` de `accounting_entry_lines` **y** de `accounting_entries`: al COMMIT, `line_count ≥ 2`, `count = line_count`, `ΣDebe = ΣHaber` (patrón ya probado en R2-ACT).
2. **Sellado de líneas:** `BEFORE INSERT` en líneas: entrada con `line_count` no nulo y líneas actuales `< line_count`.
3. **Inmutabilidad:** `BEFORE UPDATE OR DELETE` por fila y `BEFORE TRUNCATE` (por sentencia) en ambas tablas. **Sin bypass por GUC ni por rol.**
4. **Periodo/ejercicio cerrado:** `BEFORE INSERT` en `accounting_entries`: `FOR SHARE` sobre ejercicio y periodo; ambos `OPEN`; mes/año de `accounting_date` = los del periodo.
5. No se valida cuenta activa en BD (una reversión legítima puede apuntar a una cuenta desactivada).
6. **Los triggers no validan filas históricas**; la migración nunca falla por datos sucios.

Rollback: 41/42 son aditivas; la 43 se revierte eliminando triggers y funciones sin pérdida de datos.

---

## 5. Diseño por bloque

Orden técnico de ejecución (una sola entrega; no hay entregas intermedias).

### R6-0 — Base y seguridad de pruebas
- Helper **central** `test/helpers/accounting-history.ts`: `purgeAccountingHistory(prisma)` ejecuta `ALTER TABLE … DISABLE TRIGGER` / `DELETE` / `ENABLE TRIGGER` en **una transacción** y solo si pasa el guard `e2e-database-target` (base de pruebas). Migrar los 30 archivos y `purchasing-cleanup.ts`. `maxWorkers: 1` ya garantiza serialidad (el `DISABLE TRIGGER` toma lock fuerte).
- **Verificador de integridad histórica** de solo lectura (`GET /accounting/integrity/check` y `npm run accounting:integrity-check`): asientos descuadrados, <2 líneas, fecha fuera de su periodo, huecos/duplicados de numeración, reversiones que no invierten exactamente, cuentas postables con hijas, `postedAt` posterior al cierre del periodo. **Nunca corrige.** Se ejecuta contra `pos_db` solo en modo lectura **antes** de cualquier despliegue; los hallazgos van al informe final.
- Corrección del seed (**C1**).

### R6-A — Plan contable
**A1 Clasificación.** Campos de §4. `POST/PATCH /chart-of-accounts` aceptan `statementSection`, `cashFlowCategory`, `normalBalance` (solo `MANUAL`/importación). Toda cuenta postable **nueva** exige sección y naturaleza. Cambiar `type`, `normalBalance` o `statementSection` → 409 si la cuenta tiene movimiento en un ejercicio cerrado. Compatibilidad `type`↔`normalBalance` validada, con excepción explícita de correctoras (naturaleza contraria a la de su sección, declarada como `isContra` derivado). Hija bajo cuenta postable: ver C11.

**A2 Asignaciones del motor.** `ACCOUNTING_SYSTEM_KEY_REGISTRY` en código (18 entradas: etiqueta, evento que la usa, tipos compatibles, obligatoria, **central**). Prueba que exige cobertura exacta del enum Prisma. `GET /chart-of-accounts/system-keys` (estado completo), `PATCH …/:systemKey` (motivo obligatorio, compatibilidad de tipo, devuelve titular anterior; hoy lo suelta en silencio), `POST …/:systemKey/unassign` (motivo, auditoría). Centrales (solo ADMIN para desasignar): `CASH, BANK, ACCOUNTS_RECEIVABLE, VAT_PAYABLE, SALES_REVENUE, DISCOUNTS, ACCOUNTS_PAYABLE, VAT_RECEIVABLE, COST_OF_GOODS_SOLD`. Errores del motor: `resolveAccounts`/`requireAccount` pasan de 500 a 409 `ACCOUNTING_MAPPING_MISSING` con `missingKeys[]`; 500 solo para invariantes realmente rotos (original inexistente al revertir, etc.).

**A3 Catálogo PCGE.** Fuente: PCGE oficial MEF. **Primer paso de implementación:** obtener la versión oficial vigente, registrar versión, URL y fecha de procedencia, y fijar `sha256` del archivo de catálogo (`src/accounting/catalogs/pcge-<version>.json`). **No se inventan códigos ni denominaciones**; lo que el documento oficial no defina queda fuera. Flujo `preview` → `install` (el `install` recibe el hash del preview y falla si el estado cambió). Nunca sobrescribe: idéntico se omite; distinto se reporta como conflicto. Elementos (1 dígito) y cuentas (2) agrupadoras `ACTIVE`; subcuentas (3) hojas `INACTIVE` y postables (D4). `GET /chart-of-accounts/catalogs`, `POST …/catalogs/:version/preview|install`. **No se instala automáticamente** ni modifica asignaciones históricas (requisito 10).

**A4 Adecuación de códigos legados (D3).** Operación `POST /chart-of-accounts/legacy-codes/preview|apply` con **mapeo explícito** `[{systemKey|accountId, targetCode}]` enviado por ACCOUNTANT/ADMIN; el sistema **no** propone ni asume la correspondencia definitiva (ni la de IMDIMAQ). Reglas: se conserva `accountId` y todo el historial; el código anterior pasa a `legacyCode` y a `account_code_changes`; el destino no puede existir ya, salvo que el catálogo aún no esté instalado para ese código; cuenta con `systemKey` sigue siendo su titular. Motivo obligatorio, auditoría `ACCOUNT_CODE_ADAPTED`. Debe ejecutarse **antes** de instalar el catálogo (para no duplicar códigos). Verificación: el historial exportado de un asiento antiguo conserva su `accountId`; el Libro Diario muestra el código vigente y `legacyCode` como referencia.

**A5 Importación de plan (Excel).** Plantilla descargable (hoja de instrucciones), `.xlsx` validado por contenido, ≤ 2 MB y ≤ 5.000 filas, fórmulas rechazadas. `preview` valida duplicados (archivo/BD), padre existente o presente y **no postable**, prefijo de código coherente con el padre para códigos PCGE, compatibilidad tipo/naturaleza/sección/flujo, nivel máximo, formato. Lote en `account_import_batches` (30 min, sha256). `confirm` revalida bajo `pg_advisory_xact_lock`, una sola transacción, todo o nada. Modos: `CREATE_ONLY` (defecto) y `UPDATE_NON_HISTORICAL` (nombre/clasificación solo de cuentas sin movimiento). Desactivación en lote de cuentas estándar sin uso, con preview. Nunca elimina. Errores con `errors[]` por fila/columna (contrato R4).

### R6-B — Integridad en PostgreSQL
Migración 43 (§4) + cambios en el motor (`lineCount`, lock de ejercicio previo al `UPDATE` del periodo). Se **conservan sin cambio**: reversiones por asiento independiente, numeración con `UPDATE … RETURNING`, índice único de original por fuente, atomicidad en el `tx` del llamador. Pruebas PostgreSQL indispensables en §9.

### R6-C — Ciclo contable
**C1 Ejercicios.** `FiscalYear` por año calendario (D10). `GET/POST /accounting/fiscal-years`, detalle, `…/close-checklist`, `…/close`, `…/reopen`. `AccountingPeriod.fiscalYearId`.

**C2 Tipos de asiento.** `entryKind` + `relatedEntryId` (regularización vinculable a un asiento de otro ejercicio). Un asiento en ejercicio cerrado → 409 `FISCAL_YEAR_CLOSED`; en periodo cerrado → 409 `PERIOD_CLOSED`.

**C3 Saldos iniciales y apertura (D2).** Plantilla Excel y preview/confirm (cuenta, debe, haber) que crea un borrador `OPENING` contabilizado por el flujo manual. Reglas: Debe = Haber; solo postables; clases 1–5 por defecto, resultados solo si se declara arranque a mitad de año; fecha = día anterior a `ledgerStartDate`; **un único `OPENING`** vigente (`fiscal_years.opening_entry_id` único + lock advisory); reversible solo antes del primer cierre. Empresa con movimientos previos (caso `pos_db`): ejercicio `ONBOARDING` que permite fechar la apertura en un periodo anterior al primer movimiento (se crea explícitamente; `ledgerStartDate` queda registrada). Sin apertura, los reportes se marcan **«ejercicio parcial / sin saldos iniciales»**. "Apertura del ejercicio siguiente" = crear el siguiente `FiscalYear` y sus 12 periodos y **verificar** que su saldo inicial calculado (libro continuo) coincide con el cierre; no se generan asientos anuales de arrastre.

**C4 Cierre y reapertura mensual (D5).**
- Cronológico: para cerrar el mes M deben estar `CLOSED` **todos los periodos existentes anteriores a M del mismo libro** (periodos previos a `ledgerStartDate` se ignoran). Además no se puede **crear** un periodo anterior al último `CLOSED` (salvo ONBOARDING).
- `GET /accounting/periods/:id/close-checklist`. **Bloqueantes:** borradores manuales fechados en el periodo; hallazgos de integridad del periodo; periodos anteriores `OPEN`; en diciembre, cuentas con movimiento sin clasificar. **Advertencias (requieren confirmación explícita):** facturas de compra en borrador con fecha contable en el mes; cuentas con saldo contrario a su naturaleza; claves del motor sin asignar. El "cierre operativo" es solo esta lista informativa; no bloquea módulos comerciales.
- `POST close` repite las validaciones **bajo lock** (ejercicio → periodo) y registra `AccountingPeriodEvent` con el checklist.
- `POST reopen` exige `reason` (cambio de contrato, D9), registra evento y auditoría, y **solo** se permite si el ejercicio está `OPEN` y no existen periodos posteriores `CLOSED` (reapertura en orden inverso).

**C5 Cierre anual y diciembre.** Relación explícita: **diciembre permanece `OPEN` mientras el ejercicio está en proceso de cierre**; el cierre anual lo cierra al final. Transacción única bajo `FiscalYear FOR UPDATE`:
1. Verifica 11 periodos previos `CLOSED` y diciembre `OPEN` (cierre mensual de diciembre queda **absorbido** por el anual; `POST periods/:id/close` sobre diciembre responde 409 indicando usar el cierre anual, salvo que el ejercicio no vaya a cerrarse todavía —se permite cerrar diciembre solo si pasa el checklist y luego el anual lo verifica `CLOSED`; ver nota de decisión X1).
2. Sin borradores del año, sin hallazgos de integridad, sin cuentas de resultado sin clasificar con saldo.
3. Crea un `FiscalYearCloseCycle` y genera `CLOSING_RESULT` (salda ingresos y gastos/costos contra `INCOME_SUMMARY`) y `CLOSING_TRANSFER` (`INCOME_SUMMARY` → `RETAINED_EARNINGS`), vía `AccountingEngine`, fecha 31/12, `sourceId` = id del ciclo (**C5**).
4. Cierra diciembre y el ejercicio; evento y auditoría.
Vista previa del resultado antes de cerrar (sin asientos). Reapertura de ejercicio (**solo ADMIN, solo el último cerrado, con motivo**): reabre ejercicio y diciembre, revierte `CLOSING_TRANSFER` y luego `CLOSING_RESULT` con fecha del original (C4), marca el ciclo `REVERSED`; un nuevo cierre crea el ciclo N+1. Si se reabre un ejercicio y existen ejercicios posteriores con apertura/actividad, se **informa** y no se bloquea (el libro es continuo); sus saldos de balance no cambian porque el cierre solo mueve cuentas de resultado.

### R6-D — Libros y estados financieros
**D0 Reglas comunes (resuelven correcciones 4, 5, 6, 8):**
- Todo sale de `AccountingEntryLine` ya contabilizado, en `REPEATABLE READ`. Excel reutiliza la infraestructura común.
- **OPENING = saldo inicial, nunca movimiento.** Para un rango `[from,to]`: *saldo inicial* = líneas con fecha `< from` ∪ líneas `OPENING` con fecha `≤ to`; *movimientos* = líneas del rango con `entryKind ∉ {OPENING, CLOSING_RESULT, CLOSING_TRANSFER}` (las reversiones de cierre heredan el tipo y se excluyen igual; las demás reversiones **sí** se muestran).
- Balance de situación a una fecha: acumulado de **todo** hasta el corte (incluye cierres y sus reversiones).
- Signo por **naturaleza de la sección** (C8); jerarquía solo por **hojas postables** y totales por árbol, sin doble conteo (el verificador de integridad garantiza que no haya postables con hijas).
- Cuentas sin sección con saldo → el estado se marca `INCOMPLETE` y las lista; nunca se adivina.
- Rótulo permanente: informe de gestión, no certificado ni tributario. Se informa `ledgerStartDate`/ejercicio parcial.

**D1 Libros.** Mayor: parámetro `consolidated` (CTE recursiva de subárbol; muestra total consolidado y detalle por descendiente), filtro por `entryKind`, `excludeClosingEntries`. Balance de comprobación: roll-up por nivel, filtro por ejercicio, `excludeClosingEntries`, validación hojas = roll-up, saldo inicial acumulado (incluye OPENING). Diario: `entryKind` (aditivo). Parámetros nuevos opcionales; el comportamiento por defecto de A3 no cambia (la decisión provisional de A3.2 "saldo directo" se conserva como valor por defecto).

**D2 Situación financiera y resultados.** Situación: corte y fecha comparativa opcional; secciones corriente/no corriente, patrimonio; líneas *Resultado del ejercicio* y *Resultados de ejercicios anteriores no cerrados* (C10); valida Activo = Pasivo + Patrimonio. Limitación documentada: reclasificación de parte corriente de deuda de largo plazo mediante asiento manual `ADJUSTMENT`. Resultados por función: rango, comparativo (año/periodo anterior, variación absoluta y %), ventas → costo de ventas → utilidad bruta → gastos de venta/administración → operativa → financieros → otros → impuesto → neto. Conciliación: neto = línea de resultado del balance (ejercicio del corte) = columna de resultado del patrimonio = Σ ingresos − gastos del balance de comprobación. Memo explícito *«Resultado acumulado previo incorporado por saldos iniciales»* cuando el ejercicio es parcial.

**D3 Flujo de efectivo (C7).**
- Atribución **por asiento**: solo los asientos con línea en cuenta `CASH_EQUIVALENT` producen flujo; la categoría sale de las contrapartidas (por `cashFlowCategory` de cuenta); si las contrapartidas mezclan categorías se reparte por importe de línea; `cash_flow_classifications` permite override explícito por asiento (auditado, solo en periodo abierto).
- Una adquisición financiada directamente con deuda **no** tiene línea de efectivo ⇒ no aparece (sin entradas/salidas ficticias). Se lista aparte como *«operaciones sin movimiento de efectivo detectadas»* (activo/pasivo no corriente sin efectivo) para revisión del contador.
- Presentación indirecta (resultado neto + ajustes no monetarios + variaciones de capital de trabajo) conciliada contra la atribución directa de operación; la diferencia no explicada → fila *«Sin conciliar / sin clasificar»* y estado `INCOMPLETE`. Total del flujo = variación de cuentas de efectivo (por construcción, partida doble). Efectivo inicial = saldo inicial (D0).
- Intereses (D7): `accounting_settings.cashFlowInterestPaid/Received` (por defecto **sin valor** → `INCOMPLETE` con aviso "defina clasificación de intereses" si existen movimientos en cuentas financieras sin categoría propia); **no se impone** una política. Sin efecto de tipo de cambio sobre efectivo (N2).

**D4 Cambios en el patrimonio.** Columnas: capital, reservas, resultados acumulados, resultado del ejercicio, otros. Filas: saldo inicial (D0), resultado del ejercicio, traslado del resultado (`CLOSING_TRANSFER`), aumentos y disminuciones **por dirección** (no se etiquetan «aportes»/«dividendos»: el sistema no registra esa intención), saldo final. Conciliación con el patrimonio del balance. Aportes/reservas/distribuciones se registran como asientos manuales `ADJUSTMENT`.

**D5 Excel.** Los 4 estados + mayor consolidado/balance mejorado: filas completas filtradas, `MAX_EXPORT_ROWS`, protección de fórmulas, mismo cálculo que la vista (sin recomputar por página).

---

## 6. Permisos (D8, D9)

| Acción | ADMIN | ACCOUNTANT | MANAGEMENT | Otros (SELLER/WAREHOUSE/PURCHASING) |
|---|---|---|---|---|
| Leer plan, claves, periodos, ejercicios, integridad, 4 estados, libros | sí | sí | sí | 403 |
| Crear/editar cuentas, clasificar, activar/desactivar | sí | sí | no | 403 |
| Instalar catálogo, importar plan, adecuar códigos legados | sí | sí | no | 403 |
| Reasignar claves (con motivo) | sí | sí | no | 403 |
| Desasignar claves no centrales (con motivo) | sí | sí | no | 403 |
| Desasignar claves **centrales** | sí | **no** | no | 403 |
| Importar y contabilizar saldos iniciales | sí | sí | no | 403 |
| Ajustes y regularizaciones (asientos manuales) | sí | sí | no | 403 |
| Clasificar flujo por asiento; configurar intereses | sí | sí | no | 403 |
| Cerrar/reabrir periodo mensual (reapertura con motivo) | sí | sí | no | 403 |
| Cerrar ejercicio | sí | sí | no | 403 |
| Reabrir ejercicio | sí | **no** | no | 403 |

`ACCOUNTANT` nunca recibe usuarios, configuración general, credenciales ni módulos comerciales. Se ampliará `MUTATE_ROLES` en `chart-of-accounts.controller.ts` y `accounting-periods.controller.ts` (hoy `[ADMIN]`), con doble capa de guard en los servicios. Las reglas de selección del rol activo **no se modifican**. La auditoría registra siempre al usuario real.

Acciones de auditoría nuevas (metadata sin PII ni importes sensibles; whitelist en `AuditService`): `ACCOUNT_SYSTEM_KEY_UNASSIGNED`, `ACCOUNT_CODE_ADAPTED`, `ACCOUNT_CATALOG_INSTALLED`, `ACCOUNT_IMPORT_CONFIRMED`, `ACCOUNT_RECLASSIFIED`, `OPENING_ENTRY_POSTED`, `FISCAL_YEAR_OPENED/CLOSED/REOPENED`, `CASH_FLOW_CLASSIFIED`, `ACCOUNTING_SETTINGS_UPDATED`; y las existentes de periodo ganan `reason`.

---

## 7. Contratos y endpoints

**Cambian (retrocompatibles salvo lo indicado):**
- `PATCH /chart-of-accounts/system-keys/:systemKey` → exige `reason`; responde titular anterior. **Cambio de contrato (D9).**
- `POST /accounting/periods/:id/reopen` → exige `reason`. **Cambio de contrato (D9).** `POST …/close` acepta `acknowledgedWarnings[]`.
- `POST/PATCH /chart-of-accounts`, `POST/PATCH /accounting/manual-entries` (campos aditivos: clasificación, `entryKind`, `relatedEntryId`).
- `GET /accounting/entries*`, Diario, Mayor, Balance (campos/parámetros aditivos).
- Errores de mapeo en ventas, cobros y compras: 500 → 409 `ACCOUNTING_MAPPING_MISSING`.

**Nuevos (≈ 38):** claves (listado, `unassign`), catálogos (listar/preview/install), códigos legados (preview/apply), plan (plantilla, preview, consulta de lote, confirmar, desactivación en lote), integridad (`GET /accounting/integrity/check`), ejercicios (listar/crear/detalle/checklist/close/reopen), `periods/:id/close-checklist`, saldos iniciales (plantilla/preview/confirmar), `accounting/settings` (GET/PATCH), clasificación de flujo por asiento, y reportes `balance-sheet`, `income-statement`, `cash-flow`, `equity-changes` con su `.xlsx`.

**Códigos de error estables:** `ACCOUNTING_MAPPING_MISSING`, `PERIOD_CLOSED`, `FISCAL_YEAR_CLOSED`, `PERIOD_ORDER_VIOLATION`, `CLOSE_CHECKLIST_BLOCKED`, `IMPORT_BATCH_EXPIRED`, `IMPORT_VALIDATION_FAILED`, `OPENING_ALREADY_EXISTS`, `ACCOUNT_CLASSIFICATION_LOCKED`, `ACCOUNT_CODE_CONFLICT`, `CATALOG_PREVIEW_STALE`.

Documentos de contrato: `docs/r6-accounting-general-api.md` (se crea durante la implementación) y actualización de `CLAUDE.md` (§4 mód. 12, §5 ACCOUNTANT, §7, §11 incluyendo el conteo de migraciones: 40 hoy → 43, y las 18 claves).

---

## 8. Alcance de frontend (Angular, repo `DemoSystem-Front`)

Mantiene el diseño, navegación y estilo existentes (`commercial-page.shared.scss`, `accounting.page.scss`, patrón de pestañas de reportes, `DateInputComponent`). No se rediseñan pantallas ajenas. Todo se integra en esta misma entrega.

| Área | Cambio |
|---|---|
| `accounting.model.ts` / `accounting.service.ts` | Tipos y métodos de los contratos nuevos; **`AccountingSystemKey` y listado de claves pasan a venir del endpoint** (se elimina la lista local `automaticKeys`); nuevos `AccountingSourceType` y `entryKind` |
| `chart-of-accounts.page` | Campos de clasificación; panel de asignaciones de las 18 claves con estado/impacto/motivo; reasignar y desasignar con modal de motivo; importación (plantilla, preview con errores por fila, confirmar); instalación de catálogo; adecuación de códigos legados |
| `accounting-periods.page` | Checklist de cierre (bloqueantes/advertencias/confirmación), modal de **motivo en reapertura** (cambio de contrato D9), historial de eventos |
| Nueva `fiscal-years.page` | Ejercicios, checklist, vista previa del resultado, cierre/reapertura anual, saldos iniciales (importación preview/confirm) |
| `manual-journals.page` | Tipo de asiento (`ADJUSTMENT`/`REGULARIZATION`) y vínculo a asiento relacionado |
| `accounting-reports.page` | Mayor consolidado, filtros por tipo/ejercicio, excluir cierres; **nuevas pestañas**: Situación financiera, Resultados, Flujo de efectivo, Cambios en el patrimonio, con estado `INCOMPLETE`/ejercicio parcial visible, comparativos y exportación Excel |
| Configuración contable | Clasificación de intereses (D7) |
| `app.routes.ts` y menú | Rutas nuevas con `roleGuard` según §6 (ADMIN solo para reabrir ejercicio; botones ocultos por rol **sin sustituir** la autorización del backend) |
| Pruebas | Specs unitarias de servicios, validaciones y componentes con lógica nueva; `pnpm build` |

---

## 9. Estrategia de pruebas (focalizada, proporcional al riesgo)

No se ejecutan suites completas por defecto ni dos veces seguidas. Bases **descartables** aisladas; no se aplican migraciones a `pos_db`/`pos_db_test`.

- **Unitarias (nuevas/modificadas):** cobertura exacta del registro de claves vs. enum; validador de importación y de saldos iniciales; normalización/jerarquía de códigos; compatibilidad tipo/naturaleza/sección; signo por sección (correctoras); constructor de asientos de cierre; cálculo de cada estado (incluye OPENING, cierre y reversión de cierre); atribución de flujo; reglas de periodo cronológico.
- **PostgreSQL indispensables:** migraciones 41–43 sobre base limpia y sobre base con datos históricos sintéticos (backfill, sin deriva); triggers: descuadre al COMMIT, asiento sin líneas, línea añadida a asiento sellado/histórico, `UPDATE`/`DELETE`/`TRUNCATE` rechazados, periodo y ejercicio cerrados; **concurrencia real**: cierre vs. posteo, cierre anual vs. posteo, dos cierres, doble importación, doble cierre anual, posteo vs. reapertura; verificador sobre datos sucios inyectados (no modifica nada); seed re-ejecutado tras adecuación (C1).
- **E2E focalizadas:** catálogo (instalar 2 veces = sin cambios), importación (preview no escribe, expiración, duplicados, jerarquía), adecuación de códigos con historial intacto, claves (reasignar/desasignar/compatibilidad/409 con `missingKeys`), saldos iniciales (incluida empresa con movimientos previos), ciclo completo (cierre mensual → reapertura con motivo → cierre anual → ejercicio siguiente → reapertura anual → **segundo cierre** → reversión entre ejercicios y regularización), **conciliación de los 4 estados** (A = P + Pt; resultado igual en balance/resultados/patrimonio; flujo = variación de efectivo; compra financiada excluida; cuenta sin clasificar ⇒ `INCOMPLETE`), Excel, RBAC por rol/endpoint.
- **Regresión dirigida** (solo lo que usa el motor): ventas, cobros, anulaciones, compras, recepciones, pagos a proveedor, COGS, importaciones, asientos manuales, SIRE DEMO, periodos y reportes A3, PURCHASING. Se adaptan solo fixtures/limpieza incompatibles (helper central), sin desactivar protecciones en producción.
- **Calidad:** `build` backend y frontend, `lint:check` de archivos afectados, `pnpm build`/tests del frontend afectados.

---

## 10. Compatibilidad histórica y migración a `pos_db` (no se aplica sin autorización)

- Todo aditivo: las 6 cuentas de sistema reciben backfill determinista (`normalBalance`, `origin=LEGACY_SYSTEM`); el resto queda sin clasificar hasta que el contador clasifique o importe su plan.
- Periodos existentes se asignan a `FiscalYear` por año (abiertos). Reportes A3 conservan su comportamiento por defecto.
- Los triggers aplican solo hacia adelante; el histórico se revisa con el verificador, sin corregirse.
- Orden de despliegue futuro: respaldo `pg_dump` → ensayo en clon → verificador de integridad sobre `pos_db` → migraciones 41, 42, 43 → backend → frontend. Un backend anterior contra la base migrada sigue funcionando hasta la 43; con la 43 aplicada, solo el backend R6 (que informa `lineCount`) puede postear.
- Comentarios de código obsoletos a corregir de paso (solo texto): `inventory-valuation.controller.ts:52` y los comentarios de `schema.prisma` sobre un "futuro AccountingEngine (Bloque B)".

---

## 11. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| 30 suites E2E que borran asientos se rompen con la inmutabilidad | Helper central + guard de base de pruebas; migración mecánica de las 30; sin bypass en producción |
| Triggers diferidos y `line_count`: omisión en algún sitio de creación del motor | Un único helper de creación; prueba que recorre los 7 sitios; la BD rechaza en COMMIT cualquier omisión |
| Deadlock ejercicio↔periodo | Orden global ejercicio → periodo documentado y verificado con pruebas de concurrencia |
| Seed revierte códigos adecuados | C1 + prueba de regresión |
| Datos históricos sucios en `pos_db` | Verificador de solo lectura previo; triggers no validan el pasado |
| Cambios de contrato (`reason` obligatorio) | Frontend actualizado en la misma entrega; documentado |
| Estados con cuentas sin clasificar | `INCOMPLETE` explícito, nunca un número inventado |
| ACCOUNTANT desasigna una clave y rompe ventas | Centrales solo ADMIN; 409 controlado en vez de 500 |
| Criterios contables (corriente/no corriente, flujo, función del gasto) | Marcados para validación del contador; configurable donde es posible |
| PR muy grande | Commits lógicos por bloque; documentación de contrato por bloque |
| Estados sin validez fiscal | Rotulado permanente |

---

## 12. Decisiones adicionales que requieren aprobación

Solo las que cambian comportamiento visible y no estaban cubiertas por D1–D10:

- **X1. Cierre mensual de diciembre vs. cierre anual.** Propuesta: diciembre se puede cerrar mensualmente solo después de pasar el checklist, pero el ejercicio solo se cierra con el cierre anual, que exige diciembre `OPEN` para inyectar los asientos de cierre. Por tanto, **si ya se cerró diciembre mensualmente, el cierre anual primero lo reabre automáticamente (con evento y motivo "cierre anual")** dentro de la misma transacción. Alternativa: prohibir el cierre mensual de diciembre (solo el anual). **Recomiendo la alternativa de prohibirlo** (más simple, sin reaperturas implícitas): `POST periods/:id/close` de diciembre → 409 "use el cierre anual".
- **X2. Reapertura de ejercicio con ejercicios posteriores existentes:** se permite solo si los ejercicios posteriores están `OPEN` sin cierre; si existe uno posterior `CLOSED`, se exige reabrir primero en orden inverso. (Coherente con "solo el último cerrado".)
- **X3. Parámetro de intereses sin valor por defecto** (el estado queda `INCOMPLETE` hasta que el contador lo defina), conforme a D7.

Si no hay objeción, se implementa con X1 = prohibir cierre mensual de diciembre, X2 y X3 como se indican.

## 13. Decisiones para validar con el contador (no bloquean la implementación)

- Subcuenta PCGE correspondiente a cada una de las 18 claves y a las 6 cuentas legadas (`CASH`, `BANK`, `AR`, `VAT`, `SALES`, `DISCOUNTS`).
- Tratamiento de descuentos (ingreso neto o cuenta aparte).
- Sección corriente/no corriente, función del gasto y categoría de flujo por cuenta.
- Cuentas de determinación del resultado (`INCOME_SUMMARY`) y de resultados acumulados (`RETAINED_EARNINGS`).
- Ejercicio parcial y arranque a mitad de año; fecha de inicio del libro de IMDIMAQ.
- Clasificación de intereses y reclasificación de la parte corriente de deudas largas.
- Versión oficial del PCGE a instalar y política de actualización.

---

## 14. Orden de ejecución (técnico, continuo, una sola entrega)

1. R6-0: helper central + migración de las 30 suites, verificador de integridad, seed (C1).
2. R6-A1/A2: clasificación, registro de 18 claves, endpoint de estado, 500→409 (+ migraciones 41/42).
3. R6-A3/A4/A5: catálogo (tras obtener PCGE oficial), adecuación de códigos, importación.
4. R6-B: migración 43 + cambios del motor (`lineCount`, orden de locks).
5. R6-C: ejercicios, `entryKind`, saldos iniciales, checklist, cierre/reapertura mensual y anual.
6. R6-D: libros (D1) → situación y resultados (D2) → patrimonio (D4) → flujo (D3) → Excel.
7. Frontend por área en paralelo a cada bloque de backend (contratos integrados al terminar cada bloque).
8. Documentación (`docs/r6-accounting-general-api.md`, `CLAUDE.md`), pruebas focalizadas y calidad, informe final (funcionalidades, migraciones, endpoints, pruebas, compatibilidad, permisos, riesgos, estado Git, decisiones para el contador).

---

## 15. Addendum de cierre (catálogo y clasificación)
- Catálogo `PCGE-2019-L3` incorporado (ver `docs/r6-accounting-general-api.md`, «Decisiones sobre los elementos 0, 8 y 9»).
- Clasificación obligatoria en cuentas de movimiento nuevas (`NONE` para cuentas de orden); las históricas sin clasificar quedan «pendientes».
- Tipo `MEMO` para cuentas de orden y saldos intermedios. Desactivación masiva con vista previa. Interfaces Angular completas.
