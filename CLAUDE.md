# CLAUDE.md

Contexto permanente para Claude Code en este repositorio.
Leer este archivo completo antes de proponer o escribir código.

---

## 1. Qué es este repositorio

Backend (y **solo** backend) de un sistema web interno de **Punto de Venta y Gestión Comercial**.

- No contiene frontend. No generar componentes de UI aquí.
- Expone una **API REST** consumida por un cliente web separado.
- La fuente funcional de verdad es el documento maestro (ver sección 10).

---

## 2. Stack obligatorio

| Área | Tecnología |
|---|---|
| Framework | NestJS |
| Lenguaje | TypeScript |
| Base de datos | PostgreSQL |
| ORM | Prisma |
| API | REST |
| Documentación API | Swagger / OpenAPI |
| Autenticación | JWT en **cookie HttpOnly** |
| Contenedores | Docker + Docker Compose |
| Pruebas | Jest |

No introducir tecnologías fuera de esta lista sin autorización explícita
(nada de GraphQL, Redis, colas, ORMs alternativos, gateways, etc.).

---

## 3. Arquitectura

- **Monolito modular**: un solo despliegue, módulos NestJS bien delimitados.
- **Clean Architecture ligera**: separación clara entre capa HTTP, capa de negocio y acceso a datos.
- **Sin microservicios.**
- **Sin sobreingeniería**: no abstraer lo que aún no tiene un segundo caso de uso real.

Estructura esperada por módulo:

```
src/
  modules/
    <module>/
      <module>.module.ts
      <module>.controller.ts       # HTTP: rutas, guards, Swagger
      <module>.service.ts          # reglas de negocio, transacciones
      dto/                         # DTOs de entrada/salida + class-validator
      entities/                    # tipos de dominio / mapeos
  common/                          # guards, decorators, filters, interceptors, pipes
  database/                        # PrismaService y módulo
  config/                          # configuración y validación de variables de entorno
```

Reglas de capas:

- El **controller** no contiene lógica de negocio: valida, autoriza y delega.
- El **service** concentra reglas, invariantes y transacciones.
- **Prisma solo se usa desde la capa de servicios/repositorios**, nunca desde controllers.
- Toda entrada se valida con DTOs (`class-validator` + `ValidationPipe` global con `whitelist`).

---

## 4. Módulos del MVP

1. **Autenticación** — login, logout, refresh, sesión por cookie HttpOnly.
2. **Usuarios y roles** — alta, edición, activación/desactivación, asignación de rol.
3. **Dashboard** — métricas agregadas de ventas, cobranzas y stock. Las secciones comerciales (sales/collections/quotes/receivables) están restringidas por propiedad del vendedor desde P6-E2 (ver §6 "Propiedad y autorización por vendedor" y §11).
4. **Categorías** — clasificación de productos.
5. **Unidades** — unidades de medida.
6. **Productos** — bienes inventariables y servicios no inventariables.
7. **Inventario** — movimientos de stock (entradas, salidas, ajustes) y saldo actual. Cada producto inventariable tiene su propio umbral configurable (`stockMinimum`, por defecto 3 unidades en productos nuevos desde NR-04); `GET /inventory/low-stock` expone los productos en o por debajo de su umbral con una clasificación derivada `stockStatus` (`NORMAL`/`LOW_STOCK`/`OUT_OF_STOCK`, nunca persistida). No genera correos ni notificaciones automáticas, ni bloquea ninguna venta.
8. **Clientes** — incluye el cliente especial **Público general**.
9. **Cotizaciones** — propuestas comerciales, sin efecto sobre stock. Desde R2 se calculan con precios finales (IGV incluido); ver §6 "Precios e IGV".
10. **Ventas / POS** — registro y confirmación de ventas. Desde R1, la confirmación (directa o desde cotización) admite un pago inicial único (`payment`) o un lote de 1 a 10 pagos iniciales (`payments[]`), excluyentes entre sí y registrados en la misma transacción que la venta.
11. **Pagos** — cobros aplicados a ventas, control de saldo pendiente. El método de pago (`method`) es un código dinámico administrado por ADMIN (`PaymentMethodsModule`, `GET/POST/PATCH /api/v1/payment-methods`), no un enum fijo: cada `Payment` resuelve y snapshotea el método (código, nombre, si afecta caja) en el instante del cobro, así que un método renombrado o desactivado después nunca altera pagos ya registrados. Baseline inicial: `CASH`/`CARD`/`TRANSFER`/`YAPE`/`PLIN` activos; `BANK_TRANSFER`/`BANK_DEPOSIT`/`DIGITAL_WALLET`/`OTHER` inactivos (preservados solo por historial). Solo un método `active` puede usarse en un cobro nuevo; `requiresReference` también es configuración por método, no una regla fija por código. Desde NR-01, los 5 métodos activos nacen con `requiresReference=false` en el baseline (`prisma/seed.ts`): la referencia es opcional por defecto en todos ellos, sin dejar de ser editable por ADMIN vía `PATCH /payment-methods/:id` (ver §11).
12. **Contabilidad básica** — asientos derivados de ventas, pagos y anulaciones, agrupados en **periodos contables mensuales** (`AccountingPeriod`, Fase A2.1) con ciclo de vida OPEN/CLOSED, **fecha contable** propia por asiento (`AccountingEntry.accountingDate`, zona America/Lima, Fase A2.2) y **numeración secuencial** sin huecos dentro de cada periodo (`AccountingEntry.journalNumber`, Fase A2.3). Sobre esa base, tres **reportes contables de solo lectura** (Fase A3, ver §11): Libro Diario, Libro Mayor (por cuenta) y Balance de comprobación, con exportación a Excel — ninguno constituye un libro electrónico con validez fiscal SUNAT. Desde la Fase A4 (ver §11) existen además **asientos manuales**: borradores (`ManualJournalDraft`, ciclo DRAFT→POSTED, nunca una fila de `AccountingEntry` mientras no se contabilizan) creados/editados/contabilizados/revertidos por ADMIN o por el rol dedicado `ACCOUNTANT` (ver §5) vía `/api/v1/accounting/manual-entries*`, siempre posteados a través del mismo `AccountingEngine` que ya posteaba SALE/PAYMENT. El cliente aprobó además (Fase A0, ver §11) un alcance de ROADMAP mucho mayor para este módulo (PCGE —cuyo plan de cuentas jerárquico ya existe desde la Fase A1, ver §11—, compras y cuentas por pagar, multimoneda) — aprobación de dirección estratégica, no autorización para implementar todavía salvo lo ya descrito arriba. Ver §11 para el detalle y §7 para lo que sigue expresamente fuera de alcance mientras no se apruebe cada capacidad puntual.
13. **Reportes** — ventas, cobranzas, inventario, cuentas por cobrar. Los 5 reportes operativos de venta/cobranza/cotización (R2/R3/R4/R8/R9) están restringidos por propiedad del vendedor desde P6-E1 (ver §6 y §11).
14. **Configuración y correlativos** — parámetros del sistema y series de documentos.
15. **Auditoría** — registro de acciones críticas.
16. **Facturación electrónica (demostración)** — emisión de FACTURA/BOLETA sobre ventas confirmadas mediante una abstracción de proveedor (`ElectronicInvoicingProvider`), con `MockElectronicInvoicingProvider` como única implementación existente. Un documento `ACCEPTED` por el proveedor MOCK no tiene validez fiscal ante SUNAT (ver §7). Series fiscales (`FiscalSeries`) separadas de los correlativos comerciales (`DocumentSequence`).
17. **Caja / arqueo de caja — RETIRADO** (decisión del cliente, rama `feat/remove-cash-sessions`). El módulo operativo `CashSessionsModule` y sus 7 endpoints (`/api/v1/cash-sessions/*`) ya no existen: no hay apertura, cierre, arqueo ni aprobación/rechazo de descuadres. Los cobros se registran directamente (ver §6 "Cobros"). Se conservan en el esquema, solo por historial, las tablas `cash_sessions` y `cash_session_payment_method_summaries`, el enum `CashSessionStatus`, la columna nullable `Payment.cashSessionId` (vínculos antiguos intactos) y las acciones de auditoría `CASH_SESSION_*`.
18. **Proveedores** (Fase A5.1) — maestro de datos de proveedor (`SuppliersModule`, `/api/v1/suppliers*`): alta, edición, activación/desactivación (borrado lógico), con prevención de duplicados reforzada en base de datos (documento normalizado mayúsculas/espacios). Sin ningún vínculo todavía a Compras/Cuentas por pagar más allá de la validación de existencia+estado `ACTIVE` que usa el módulo 19.
19. **Facturas de compra** (Fase A5.2a) — documento universal de compra (`PurchaseInvoicesModule`, `/api/v1/purchase-invoices*`) con ciclo de vida DRAFT→CONFIRMED→CANCELLED, líneas mixtas (bienes de catálogo, bienes/servicios libres) y contabilización vía el mismo `AccountingEngine`. Ver §11 para el detalle completo — en particular, qué queda bloqueado mientras ADMIN no configure los mapeos contables correspondientes. **Nunca** mueve inventario ni registra pagos a proveedor en esta fase (eso depende de una futura Fase A5.2b/A5.3, no iniciada).

20. **SIRE DEMO** (S1–S3, solo demostración) — `SireDemoModule` (`/api/v1/sire-demo*`, 8 rutas): previsualización de documentos RVIE/RCE, archivo de ejemplo, carga/listado/descarte de propuestas DEMO_V1, conciliación y exportación a Excel. **Sin comunicación con SUNAT ni validez fiscal.** Apagado por defecto (ver §11 "SIRE DEMO").

21. **Almacenes y ubicaciones** (R2-A1, integrada en `main` vía PR #53; **R2-ACT implementado en la rama `feat/r2-act-stock-location-activation`, sin commit y NO aplicado a `pos_db` ni `pos_db_test`**) — catálogo administrativo (`WarehousesModule`, `/api/v1/warehouses*`, 12 rutas): almacenes y ubicaciones con códigos normalizados y únicos, almacén principal `MAIN` y ubicación técnica `DEFAULT` en cada almacén. ADMIN administra; ADMIN, WAREHOUSE, MANAGEMENT y SELLER leen; PURCHASING y ACCOUNTANT reciben 403. El **catálogo** no mueve stock (R2-A1); el inventario por ubicación lo mantiene `StockMovementEngine` desde R2-ACT, solo sobre `MAIN/DEFAULT` (ver §6 y §11 "R2-A1" / "R2-ACT").

---

## 5. Roles

- `ADMIN` — acceso total, configuración y usuarios. Sin restricción de propiedad en ningún módulo.
- `SELLER` — cotizaciones, ventas, pagos, clientes, comprobantes electrónicos y reportes/dashboard comerciales, pero **restringido a sus propios registros** (`Sale.sellerId`/`Quote.sellerId`) desde P1–P6-E2 (ver §6 "Propiedad y autorización por vendedor" y §11). No tiene acceso a Contabilidad básica ni a Auditoría.
- `WAREHOUSE` — productos, categorías, unidades, inventario. En el Dashboard conserva únicamente la sección `lowStock`; el resto de indicadores comerciales permanece oculto (nunca se calculan para este rol). Sin acceso a Ventas, Cotizaciones, Pagos, Cuentas por cobrar, Comprobantes ni Reportes. Desde R1 es además **responsable de la recepción física de mercadería** de compras: identifica las facturas CONFIRMED pendientes (`GET /api/v1/purchase-receiving/invoices*`), registra la recepción (`POST /api/v1/purchase-invoices/:id/receipts`) y lee las recepciones — **siempre sin información financiera** (ver `PURCHASING` y §11 "R1"). Nunca crea/edita/confirma/anula facturas, nunca anula recepciones, nunca registra pagos, y `GET /purchase-invoices*` sigue cerrado para este rol.
- `MANAGEMENT` — dashboard y reportes (lectura y análisis), con **alcance global sin restricción de propiedad** en todos los módulos de lectura (ventas, cotizaciones, pagos, cuentas por cobrar, comprobantes, reportes, dashboard, Contabilidad básica, Auditoría). Desde la Fase A5.2a lee también facturas de compra (`/api/v1/purchase-invoices*`, solo lectura). **Nunca** adquiere permisos de escritura: no registra ni anula pagos, no emite ni reintenta comprobantes, no modifica ventas ni cotizaciones, no crea ni edita facturas de compra, no recibe mercadería ni anula recepciones (ver §11, cierre P6-E4 y Fase A5.2a). **Única excepción de escritura, aprobada por el propietario en R1:** `MANAGEMENT` **confirma y anula facturas de compra** (`POST /api/v1/purchase-invoices/:id/confirm` y `/cancel`) — nada más; la auditoría registra siempre al usuario real que ejecutó la acción.
- `ACCOUNTANT` (Fase A4.1) — lectura contable global (plan de cuentas, periodos, asientos, reportes/exportaciones) igual que `MANAGEMENT`, **más** administración completa del ciclo de vida de asientos manuales: crear/editar borradores, contabilizar y revertir (`/api/v1/accounting/manual-entries*`). Desde la Fase A5.2a lee también facturas de compra (`/api/v1/purchase-invoices*`, solo lectura — nunca crea, edita, confirma ni anula una; desde R1 la escritura la reparten ADMIN/PURCHASING —crear y editar DRAFT— y ADMIN/MANAGEMENT —confirmar y anular—, ver la matriz de compras más abajo). Desde SIRE DEMO también carga/descarta propuestas (`/api/v1/sire-demo*`). Sin acceso a ningún otro módulo fuera de estos (ventas, inventario, usuarios, configuración, etc. responden 403).
- `PURCHASING` (R1, ampliado en **R3**) — rol de **Compras e Importaciones completas**. **Opera:** proveedores (lee, crea y edita; **no** activa ni desactiva), facturas de compra (lee, crea, edita en DRAFT, **confirma y anula**), recepciones de mercadería (lee con importes, **registra y anula**; también las vistas `purchase-receiving`), Cuentas por pagar y **pagos a proveedores** (lee, registra y anula, incluidos reportes y exportaciones), y todo el módulo de **Importaciones** (operaciones, embarques, gastos, distribución de gastos, vínculos importación–recepción, reportes y exportaciones; lee y escribe). **Lecturas auxiliares:** productos, categorías, unidades, `GET /configuration/pos`, almacenes y ubicaciones (`GET /warehouses*`) y métodos de pago activos (`GET /payment-methods`). Todas las reglas de estado, cantidades, saldos, idempotencia y auditoría (usuario real) se mantienen idénticas. **Nunca:** activa/desactiva proveedores, administra usuarios/roles/configuración/credenciales, inventario manual ni transferencias (ni lectura de movimientos/stock), almacenes/ubicaciones/métodos de pago (solo lectura), contabilidad, auditoría, ventas, cotizaciones, clientes ni cobros (todo responde 403). Un usuario cuyo único rol es `PURCHASING` inicia sesión con ese rol (está en `DEFAULT_ACTIVE_ROLE_ORDER`); la autorización usa solo el rol activo.

**Matriz de compras (R1, actualizada por R3 en las columnas `PURCHASING`):**

| Acción | ADMIN | MANAGEMENT | PURCHASING | WAREHOUSE | ACCOUNTANT |
|---|---|---|---|---|---|
| Leer factura de compra completa | sí | sí | sí | no | sí |
| Crear / editar DRAFT | sí | no | sí | no | no |
| Confirmar / anular factura | sí | sí | **sí (R3)** | no | no |
| Registrar recepción física | sí | no | **sí (R3)** | sí | no |
| Leer recepciones | sí (completa) | sí (completa) | sí (completa) | sí (**sin importes**) | sí (completa) |
| Vistas `purchase-receiving` | sí | sí | **sí (R3)** | sí | sí |
| Anular recepción | sí | no | **sí (R3)** | no | no |
| Crear/editar proveedor | sí | no | sí | no | no |
| Activar/desactivar proveedor | sí | no | no | no | no |
| Leer Cuentas por pagar | sí | sí | sí | no | sí |
| Pagos a proveedores | sí | lectura | **lectura y escritura (R3)** | no | lectura |
| Importaciones (operaciones, embarques, gastos, distribución, vínculos, reportes) | sí | lectura | **lectura y escritura (R3)** | no | lectura |

La autorización se resuelve **siempre en el backend** mediante guards y decoradores de rol.
El frontend puede ocultar opciones, pero eso **no** cuenta como control de acceso.

---

## 6. Reglas críticas de negocio

Estas reglas son invariantes del sistema. Cualquier implementación que las contradiga es incorrecta.

**Stock e inventario**
- La **cotización no descuenta stock**.
- La **venta confirmada sí descuenta stock**.
- **No se permite stock negativo**: si no hay stock suficiente, la operación falla.
- El stock **solo cambia mediante movimientos de inventario**; nunca por escritura directa del saldo.
- Los **servicios no inventariables no descuentan stock**.
- **Stock por ubicación (R2-ACT, en la rama `feat/r2-act-stock-location-activation`; aún no integrada ni aplicada a ninguna base existente):** `Product.stockCurrent` sigue siendo la cantidad **consolidada** que exponen la API, los reportes y la validación de ventas, y `StockMovementEngine` el **único escritor** del stock. Invariante: `stockCurrent = Σ StockBalance.quantity` por producto, verificada **al COMMIT** por triggers diferidos de base de datos (no se desactivan en pruebas). Toda operación usa `MAIN/DEFAULT` (la selección de ubicación es R2-B); los movimientos **nuevos** persisten `locationId`/`locationPreviousStock`/`locationNewStock` (CHECK `NOT VALID`); los históricos conservan NULL y nunca se reescriben. La insuficiencia se evalúa también por ubicación. Orden global de bloqueos: documento → Warehouse `FOR SHARE` → Location `FOR SHARE` → Product `FOR UPDATE` (ascendente por `productId`) → saldo; el motor nunca usa `FOR UPDATE` sobre almacén/ubicación. Mientras R2-ACT no se despliegue, `main` conserva el estado R2-A1 (`StockBalance` vacía y sin uso).

**Ventas, clientes y pagos**
- Una **venta con deuda no puede usar al cliente Público general** (ese cliente solo admite ventas pagadas al contado).
- Un **pago no puede superar el saldo pendiente** de la venta.
- Las **ventas confirmadas no se editan**: se **anulan**.
- Los **pagos no se editan**: se **anulan con motivo** obligatorio.
- La **anulación de una venta debe revertir stock y contabilidad**.
- **Pagos iniciales (R1)**: `payment` y `payments[]` son excluyentes (enviar ambos → 400); `payments[]` admite de 1 a 10 elementos (`MAX_INITIAL_PAYMENTS`), con métodos repetidos. Todo el lote pasa por `PaymentEngine` en la misma transacción que confirma la venta y en el orden recibido: si un pago falla, no se confirma nada. La suma no puede superar el total (409); Público general o cliente bloqueado exigen que la suma salde el total.

**Precios e IGV (R2)**
- El `salePrice` del catálogo es el **precio final al cliente** (IGV incluido cuando el IGV está activo). Nunca se suma IGV encima.
- Cada `Quote`, `Sale` y `ElectronicDocument` guarda `pricesIncludeTax` (snapshot, sin `@default`): `true` en documentos nuevos; `false` en todo documento previo a R2 (semántica histórica: líneas antes de impuesto, IGV sumado a nivel de documento).
- Cálculo con precios finales (`calculateTaxInclusiveTotals`, `Prisma.Decimal`, HALF_UP a 2 decimales): `total = Σ lineTotal − descuento al cliente`; `taxableBase = ROUND(total / (1 + tasa/100), 2)`; `taxAmount = total − taxableBase` (residual); `discountAmount` persistido = descuento al cliente sin IGV. Las CHECK de base de datos no cambian.
- El descuento enviado al crear/editar es el **descuento al cliente** sobre el precio final; sus límites (≤ total de ítems y ≤ `maxDiscountPercent`) se evalúan sobre ese importe.
- **Documentos históricos**: sus montos nunca se reescriben ni se reinterpretan. Una cotización histórica solo admite ediciones no comerciales (vigencia, notas); cambiar ítems o descuento responde 409. La conversión de cotización a venta copia `pricesIncludeTax` y los montos tal cual.
- Los detalles de cotización, venta y comprobante exponen campos aditivos derivados: `pricesIncludeTax`, `itemsTotal`, `customerDiscountAmount` y `taxableBase`.

**Documentos y datos**
- Los **correlativos se generan en el backend, dentro de una transacción** (nunca en el cliente, nunca fuera de transacción).
- Se guardan **snapshots del producto** (código, nombre, precio, unidad, impuestos) en cotizaciones y ventas: los cambios posteriores del catálogo no alteran documentos emitidos.
- **No se eliminan físicamente** registros con historial; se desactivan o anulan (borrado lógico).

**Cobros (sin Caja)**
- Un **`Payment` se registra directamente, sin sesión de caja**: no existe apertura, cierre ni arqueo, y la ausencia de caja nunca produce 409. No se crean sesiones automáticas ni ficticias.
- `PaymentEngine.register()` sigue siendo el único escritor de `Payment`: resuelve el método dinámico en la misma transacción (inexistente → 404, inactivo → 409), aplica `requiresReference` del método, snapshotea código/nombre/`affectsCashDrawer` y postea el asiento ORIGINAL según `accountingDestination` (CASH/BANK). La anulación postea el REVERSAL.
- El sobrepago sigue bloqueado bajo `Sale FOR UPDATE`; los pagos iniciales de R1 siguen siendo atómicos con la venta.
- `createdByUserId` y la auditoría `PAYMENT_REGISTERED` identifican al usuario autenticado que cobra (puede diferir del `sellerId` de la venta).
- Los pagos nuevos quedan con `cashSessionId = NULL`; los pagos históricos conservan su vínculo y siguen siendo legibles y anulables. Las cajas históricas no se recalculan ni modifican.
- `affectsCashDrawer` se conserva por compatibilidad como atributo del método y snapshot histórico; ya no controla ninguna caja.

**Transversales**
- Los **roles y permisos se validan desde el backend**.
- Las **operaciones críticas usan transacciones** (`prisma.$transaction`): venta, anulación, pago, correlativo, movimiento de inventario, asiento contable.
- Las **acciones críticas generan auditoría** (quién, qué, cuándo, sobre qué entidad).
- Los **asientos contables deben cuadrar**: total debe = total haber; si no cuadra, la transacción se revierte.

**Propiedad y autorización por vendedor (P1–P6-E2)**
- La identidad y el rol del solicitante salen **siempre** del rol **ACTIVO** revalidado en vivo por `JwtAuthGuard` (KAN-18) en cada petición — nunca de un dato enviado por el cliente (body/query/headers) ni confiado solo porque el JWT esté firmado.
- `Sale.sellerId` define la propiedad comercial de una **venta**. `Quote.sellerId` define la propiedad de una **cotización**. Una venta confirmada desde cotización hereda el `sellerId` de la cotización original, nunca el del actor que la convierte.
- `Payment.createdByUserId` identifica **quién registró el cobro**, nunca al propietario de la venta cobrada: el alcance de un pago siempre se decide por `Payment → Sale.sellerId`. Un ADMIN puede cobrar la venta de un SELLER y ese cobro sí pertenece al dashboard/reportes/listado de ese SELLER; un cobro histórico que un SELLER haya registrado sobre una venta ajena nunca aparece en lo que ese SELLER puede ver.
- Las policies puras `src/sales/sale-access.policy.ts` (`Sale.sellerId`) y `src/quotes/quote-access.policy.ts` (`Quote.sellerId`) son la única fuente de estas reglas; no existe una tercera policy — los módulos que necesitan alcance por venta (Pagos, Cuentas por cobrar, Comprobantes, Reportes, Dashboard) reutilizan la de Ventas a través de la relación hacia `Sale`, nunca duplican el criterio.
- En listados, reportes y agregaciones, el alcance se aplica **dentro** de la consulta Prisma/SQL (en el `WHERE`, antes de `GROUP BY`/`SUM`/`COUNT`/`aggregate()`/`take`) — nunca calculando un resultado global para filtrarlo o restarle algo después.
- Un filtro opcional enviado por el cliente (por ejemplo `sellerId` en los reportes) se combina con el alcance obligatorio mediante **AND**, nunca lo sustituye ni lo amplía con OR: un `sellerId` ajeno produce un resultado vacío, no los datos de otro vendedor.
- Donde el endpoint opera sobre un **recurso único** (detalle, impresión, entrega/observación de venta, operaciones de cotización, emisión de comprobante), una referencia ajena responde el **mismo HTTP 404** que una inexistente, con idéntico mensaje — nunca 403 (que revelaría que el recurso existe). Esto NO aplica a los endpoints de **listado o agregación** (pagos, cuentas por cobrar, reportes, dashboard): ahí el registro ajeno simplemente queda excluido del conjunto o del cálculo, sin ningún error.
- Una operación denegada por propiedad **no produce ningún efecto persistente**: no crea ni modifica filas, no consume correlativos ni numeración fiscal, no genera auditoría de éxito.
- La **atribución comercial** (`sellerId`, quién es dueño del documento) y el **actor de auditoría** (`actorUserId`/`createdByUserId`, quién ejecutó la acción) son conceptos distintos: la auditoría siempre registra al actor real, incluso cuando ADMIN opera sobre una venta de un SELLER.
- ADMIN y MANAGEMENT consultan sin esta restricción (alcance global) en todos los módulos listados en §5; MANAGEMENT nunca la combina con permisos de escritura. WAREHOUSE no participa de este requerimiento (sin acceso a los módulos comerciales afectados).
- Detalle módulo por módulo, cronología de bloques (P1–P6-E2) y decisiones todavía pendientes: ver §11.

---

## 7. Fuera del alcance del MVP

No implementar, ni preparar abstracciones anticipadas para:

- Alquileres
- Facturación electrónica SUNAT **real** (PSE, XML/UBL, CDR, firma digital, certificado, QR, notas de crédito/débito, conciliación con proveedor externo). La demostración con proveedor MOCK sí existe (ver §4, módulo 16) y no debe confundirse con esto.
- Compras y proveedores completos
- Kardex valorizado
- Multi-almacén **operativo** (stock por almacén/ubicación en ventas, compras, recepciones y transferencias), salvo lo expresamente aprobado en la nota «Stock por ubicación» siguiente
- Multi-moneda
- CRM avanzado
- Ecommerce
- Aplicación móvil
- Integraciones externas

Si una tarea parece requerir algo de esta lista, **detenerse y consultar** antes de implementar.

> **Nota (Fase A0, ver §11):** el cliente aprobó un roadmap de Contabilidad empresarial (PCGE, periodos, libros, compras/cuentas por pagar, multimoneda) que algún día alcanzará varios puntos de esta lista (Compras y proveedores, Kardex valorizado, Multi-moneda). Esa aprobación es de **dirección estratégica**, no de implementación: cada capacidad sigue fuera de alcance hasta que se apruebe puntualmente y se implemente en una fase dedicada. Un futuro módulo de Importaciones (no iniciado) dependerá de esa base contable. Facturación electrónica SUNAT real, Alquileres, CRM avanzado, Ecommerce, Aplicación móvil e Integraciones externas no forman parte de este roadmap y siguen fuera de alcance sin excepción.

> **Nota (Stock por ubicación, ver §11):** el cliente aprobó por etapas el stock por almacén y ubicación. Nombre de trabajo: «R2-A1/ACT/B/C» (almacenes y ubicaciones; **no confundir** con el requerimiento histórico «R2 — Precios e IGV» de §6). **R2-A1** (estructura EXPAND y catálogos de almacenes y ubicaciones) está **integrada en `main`** (PR #53). **R2-ACT** (migración de las existencias y activación del stock por ubicación) está implementada en la rama `feat/r2-act-stock-location-activation` (**sin commit, no integrada y no aplicada a `pos_db`/`pos_db_test`**). **R2-B** (selección de ubicación en inventario, recepciones y ventas) y **R2-C** (transferencias) **siguen pendientes y fuera de alcance** hasta aprobarse e implementarse cada una en su propia fase. Mientras R2-ACT no se despliegue, `Product.stockCurrent` es la única cantidad operativa consolidada; después, sigue siendo la consolidada y los saldos por ubicación son internos.

---

## 8. Convenciones

**Idioma**
- Código, tablas, campos, variables, DTOs y endpoints: **en inglés**.
- Documentación funcional, comentarios de negocio y mensajes al usuario: **en español**.

**Nomenclatura**
- Tablas/modelos Prisma: `PascalCase` singular (`Product`, `SaleItem`).
- Columnas y campos: `camelCase` en Prisma; mapear a `snake_case` en BD si se define así en el schema (mantener el criterio elegido de forma uniforme).
- Endpoints REST: sustantivos en plural en inglés (`/products`, `/sales/:id/payments`).
- Enums en `UPPER_SNAKE_CASE` (`ADMIN`, `SALE_CONFIRMED`).

**TypeScript**
- **No usar `any`** salvo justificación escrita en comentario.
- Tipar explícitamente los retornos públicos de servicios y controllers.
- Respetar ESLint y Prettier del repositorio (`npm run lint`, `npm run format`).

**Seguridad y configuración**
- **No almacenar secretos en Git.**
- Toda configuración mediante **variables de entorno**, validadas al arrancar.
- Mantener **`.env.example`** actualizado; **`.env` nunca se sube** (debe estar en `.gitignore`).
- JWT en cookie **HttpOnly**, `secure` en producción, `sameSite` adecuado; no exponer el token al JavaScript del cliente.
- Contraseñas con hash (bcrypt/argon2). Nunca en texto plano, nunca en logs.

**Base de datos**
- Todo cambio de esquema pasa por **migraciones Prisma** (`prisma migrate dev` / `deploy`).
- No editar la base de datos a mano ni usar `db push` en flujos con datos reales.

**API**
- **Swagger siempre actualizado**: decorar controllers y DTOs (`@ApiTags`, `@ApiOperation`, `@ApiResponse`, `@ApiProperty`).
- Respuestas de error consistentes vía filtro de excepciones global.

**Pruebas**
- Jest. **Cada regla crítica de la sección 6 debe tener prueba** (unitaria o e2e).
- Priorizar: stock negativo, cotización sin descuento de stock, pago mayor al saldo, Público general con deuda, reversión por anulación, unicidad de correlativos, cuadre de asientos.

---

## 9. Flujo de trabajo con Claude Code

1. **Antes de implementar un módulo, presentar un plan y esperar aprobación.**
   El plan debe incluir: modelos Prisma, endpoints, DTOs, reglas aplicadas, transacciones y pruebas previstas.
2. **No hacer commits ni push sin autorización explícita.**
3. No modificar archivos fuera del alcance solicitado.
4. Ante ambigüedad funcional, consultar el documento maestro; si persiste la duda, preguntar antes de asumir.
5. Cambios acotados y revisables; evitar refactors masivos no solicitados.
6. **Navegadores y automatización visual (regla permanente).**
   - No abrir navegadores ni ejecutar automatizaciones visuales mediante Playwright, Puppeteer, Chrome DevTools o herramientas similares, salvo autorización expresa del usuario.
   - Validar el código mediante compilación, TypeScript, consultas HTTP y pruebas automatizadas focalizadas.
   - No ejecutar suites completas de pruebas innecesariamente.
   - Las pruebas visuales y funcionales manuales las realizará el usuario cuando corresponda.

---

## 10. Fuente funcional

Documento maestro del proyecto:

```
docs/Documento_Maestro_POS_Gestion_Comercial_MVP.docx
```

> Es la referencia funcional oficial; ante conflicto entre este CLAUDE.md y el documento,
> prevalece el documento maestro y debe actualizarse este archivo.

---

## 11. Estado actual del repositorio

Los 16 módulos base de la sección 4 están implementados, incluida la
autenticación multi-rol (KAN-18: un usuario puede tener varios roles
asignados; la sesión elige uno activo) y la facturación electrónica de
demostración (Fase 11, proveedor MOCK). Prisma, Swagger, Docker Compose,
`.env.example` y el esquema completo existen y están en uso. El módulo 17
(Caja) fue una incorporación post-MVP posterior, hoy retirada funcionalmente
(detalle más abajo).

El repositorio está en **Fase 12 (estabilización de demo)**: auditoría de
todo lo anterior, mejoras de tooling de bajo riesgo (`lint:check`, reset
seguro de la base de pruebas) y datos/documentación de demostración
opcionales — sin nuevas reglas de negocio ni módulos nuevos. Ver
[README.md](README.md) para la puesta en marcha y el flujo de demostración
recomendado.

Sobre esa base estabilizada, el Ticket C post-MVP (rama `feat/payment-methods`)
convirtió el método de pago de un enum fijo a administración dinámica por
ADMIN (`PaymentMethodsModule` + `PaymentEngine`, ver §4 punto 11): migración
EXPAND, API de administración y migración CONTRACT que retira el enum y la
columna antiguos. Los 9 métodos baseline y el comportamiento de cobro/anulación
existente se preservan sin cambios funcionales para el resto del dominio.

El Ticket B post-MVP (rama `feat/cash-sessions`, 4 bloques + estabilización)
agregó el módulo de caja (`CashSessionsModule`, ver §4 punto 17): persistencia
(migración `20260903225735_add_cash_sessions`, aditiva, `Payment.cashSessionId`
nullable), apertura/lectura, el flujo completo de cierre/descuadre/aprobación/
rechazo, y finalmente la integración obligatoria con `PaymentEngine.register()`
(todo `Payment` nuevo exige la caja `OPEN` del cobrador; se vincula
automáticamente). Máquina de 3 estados exacta: `OPEN` → `CLOSED` (sin
descuadre) o `OPEN` → `PENDING_APPROVAL` → `CLOSED`/`OPEN` (aprobación/rechazo
de un descuadre) — nunca `REJECTED`/`CANCELLED`/`APPROVED` como estado, ni
reapertura desde `CLOSED`. **Este módulo fue retirado después** (ver
"Eliminación de Caja" más abajo); el párrafo se mantiene solo para explicar el
origen de las tablas históricas.

Requerimientos post-MVP integrados en `main` después de Caja:

- **R3** (PR #19) — `GET /api/v1/users/lookup` (roles activos `ADMIN`,
  `SELLER`, `MANAGEMENT`): identidad mínima (`id`, `username`, `firstName`,
  `lastName`, `status`) de todos los usuarios, incluidos inactivos/bloqueados,
  sin paginación y sin email/roles, para alimentar los filtros backend ya
  existentes de vendedor (`sellerId` en ventas, cotizaciones, cuentas por
  cobrar y reportes) y de cobrador (`createdByUserId` en pagos y en el reporte
  de pagos por método).
- **R1** (PR #20) — pagos iniciales múltiples (`payments[]`) al confirmar una
  venta directa o desde cotización; ver §4 punto 10 y §6.
- **R2** (PR #21) — precios de catálogo con IGV incluido, snapshot
  `pricesIncludeTax`, impresos y reporte de ventas por producto
  (`totalSold` = importe de línea al cliente antes del descuento de documento,
  con la tasa congelada de cada venta histórica); ver §6 "Precios e IGV".
  Migración `20261012020000_add_prices_include_tax_snapshot` (aditiva; filas
  históricas en `false`, sin DEFAULT final). La aplicación actual **requiere**
  esta migración aplicada antes de arrancar.

**Eliminación de Caja** (rama `feat/remove-cash-sessions`, bloques C1–C4, por
decisión del cliente):

- C1: `PaymentEngine` ya no exige, bloquea ni vincula una `CashSession`;
  `PaymentsModule` ya no importa `CashSessionsModule`.
- C2: retirado `src/cash-sessions/` completo (controller con sus 7 endpoints,
  servicio, lector, calculadora, DTOs y specs) y su registro en `AppModule`.
- C3: pruebas E2E adaptadas (cobro directo, concurrencia, compatibilidad
  histórica, rutas retiradas → 404); suites de Caja eliminadas.
- C4: documentación y Swagger.
- Sin cambios de esquema ni migración nueva: las tablas, FK, CHECK, índices y
  el enum de Caja se conservan solo por historial.
- R1 (pagos múltiples), R2 (IGV incluido) y R3 (lookup y filtros) no cambian.

**Requerimiento de propiedad por vendedor (P1–P6-E2, rama
`feat/seller-sale-ownership`, base `main` en `13e74a2`):** implementado y
verificado sobre el código real (controllers/services/policies), **sin
commit, push ni PR todavía** — pendiente de autorización explícita del
cliente para P7-C. Reemplaza por completo la decisión pendiente anterior
("vendedor solo ve sus ventas"), que ya está implementada. Policies nuevas
y reutilizadas en todo el requerimiento: `src/sales/sale-access.policy.ts`
(`Sale.sellerId`) y `src/quotes/quote-access.policy.ts` (`Quote.sellerId`);
ver §6 "Propiedad y autorización por vendedor" para la semántica exacta.

- **P1** — policy de propiedad de ventas (`sale-access.policy.ts`): alcance
  de lectura (`saleReadScopeWhere`) y de operación (`canOperateSale`/
  `assertCanOperateSale`) por rol, como fundamento puro reutilizable —
  todavía sin conectar a ningún endpoint en este bloque.
- **P2** — `GET /sales`, `GET /sales/:id`, `GET /sales/:id/print`: primera
  conexión real de la policy; SELLER restringido a `Sale.sellerId =
  requester.id`; venta ajena e inexistente responden el mismo 404 "Venta no
  encontrada".
- **P3** — `POST /sales/:id/mark-delivered`: misma restricción, aplicada
  dentro de la transacción sobre la fila ya bloqueada (`FOR UPDATE`, con
  `seller_id` en el `SELECT`).
- **P4** — `POST /sales/:saleId/payments*`: la comprobación de propiedad en
  los cobros posteriores se realiza desde `PaymentsService.register()`/
  `cancel()`, utilizando la venta bloqueada (`SELECT ... FOR UPDATE`) y la
  policy correspondiente, antes de delegar en `PaymentEngine`. Un cobro
  sobre una venta ajena queda bloqueado. `PaymentEngine` no fue modificado
  por este requerimiento.
- **P5** — `GET /payments` y `GET /accounts-receivable`: alcance por
  `Payment → Sale.sellerId` (nunca `Payment.createdByUserId`).
- **P6-A** — `POST /sales/from-quote/:quoteId` con pago inicial: la
  conversión de una cotización ajena queda bloqueada (`assertCanOperateQuote`
  antes de cualquier efecto); la venta resultante hereda `Quote.sellerId`.
- **P6-B1/B2** — `quote-access.policy.ts`: `GET /quotes`, `GET /quotes/:id`,
  `GET /quotes/:id/print` (B1) y `PATCH/accept/reject` (B2) restringidos a
  `Quote.sellerId = requester.id`, mismo criterio de 404 indistinguible.
- **P6-C1/C2** — Comprobantes electrónicos: lectura (`GET
  /electronic-documents*`, C1) y emisión (`POST
  /sales/:saleId/electronic-documents`, C2) restringidas a la venta propia;
  el reintento (`POST /electronic-documents/:id/retry`) permanece
  exclusivo de ADMIN, sin cambios.
- **P6-D** — `POST /sales/:id/mark-observed`: misma restricción que P3,
  reutilizando `transitionDelivery()`.
- **P6-E1** — Los 5 reportes operativos (`sales-by-product`,
  `sales-by-customer`, `sales-by-seller`, `quotes-by-status`,
  `payments-by-method`) restringidos por vendedor; el filtro `sellerId`
  opcional se combina con AND, nunca sustituye el alcance.
- **P6-E2** — `GET /dashboard`: las secciones `sales`/`collections`/
  `quotes`/`receivables` restringidas por vendedor (incluido el top 5 de
  cuentas por cobrar, acotado ANTES del límite); `lowStock` sin cambios.
- **P6-E3/P6-E4** — Auditoría de cierre: `GET /users/lookup` (identidad
  mínima, sin datos comerciales) y los permisos de MANAGEMENT ya cumplían
  la regla aprobada; cerrados **sin cambios de código**.

Evidencia de la última validación completa: **84 suites / 2939 pruebas
unitarias**; **31 suites / 1250 pruebas E2E en dos ejecuciones consecutivas**
(exit code 0 ambas); `lint:check` y `build` correctos.

**NR-01 — referencia de pago opcional por defecto** (rama
`feat/optional-payment-references`, **fusionada a `main` vía PR #25**):
los 5 métodos de pago activos (`CASH`, `CARD`,
`TRANSFER`, `YAPE`, `PLIN`) nacen con `requiresReference=false` en el
baseline (`SEED_PAYMENT_METHODS`, `prisma/seed.ts`) — antes solo `CASH` lo
tenía así; los 4 métodos legacy inactivos no cambian. La referencia sigue
siendo editable por método en cualquier momento vía ADMIN (`PATCH
/api/v1/payment-methods/:id`), y el motor (`PaymentEngine.register()`,
`assertReferenceRequiredForMethod()`) sigue exigiéndola sin excepción
cuando `requiresReference=true` para cualquier método (baseline o
personalizado) — ningún archivo de dominio fue modificado, solo el dato
baseline. `seedPaymentMethods()` sigue usando `upsert` con `update: {}`:
este cambio de seed **nunca actualiza automáticamente** una base ya
seedeada (incluida `pos_db`, demo o producción); para una instalación
existente, aplicar el nuevo baseline requiere una acción ADMIN separada
(el mismo `PATCH` por método) — no ocurre por desplegar este cambio ni por
reejecutar el seed. No se modificó ningún dato histórico (`Payment.reference`
de pagos ya registrados queda intacto).

**NR-04 — alertas de stock bajo** (rama `feat/low-stock-alerts`,
**fusionada a `main` vía PR #28**): corrige una nota
desactualizada de este documento — el umbral de stock bajo configurable por
producto (`Product.stockMinimum`, `GET /inventory/low-stock`) ya existía
desde la Fase 9, Bloque A (R5/R6), bien probado y documentado en código,
pero esta sección seguía listándolo como pendiente. NR-04 reutiliza esa
arquitectura por completo (sin umbral global ni tabla nueva) y añade
únicamente una clasificación derivada `stockStatus` (`NORMAL`/`LOW_STOCK`/
`OUT_OF_STOCK`, nunca persistida, calculada en `src/inventory/stock-status.ts`)
expuesta en `GET /inventory/low-stock`, y un default de 3 unidades para
`stockMinimum` cuando `POST /products` lo omite en un producto inventariable
nuevo (los productos SERVICE/no inventariables siguen naciendo en 0; ningún
producto ya existente se ve afectado).

**Fase A0 — ampliación de alcance de Contabilidad y dureza de integridad
financiera** (rama `feat/accounting-a0-hardening`, base `main` en `eec645c`,
**implementada y validada, sin commit/push/PR todavía** — pendiente de
autorización explícita del cliente):

- **Aprobación de dirección estratégica.** El cliente aprobó ampliar
  DemoSystem POS de precontabilidad básica a un módulo de Contabilidad
  empresarial completo, usando el ERP peruano ContaNet únicamente como
  referencia FUNCIONAL — nunca como integración ni código a copiar. El
  roadmap aprobado (PCGE, periodos contables, asientos manuales, libro
  diario/mayor, balance de comprobación, compras y cuentas por pagar,
  tesorería, multimoneda; un futuro módulo de Importaciones después de esa
  base) es una aprobación de **dirección**, no de implementación: ninguna
  de esas capacidades existe todavía en el código, y cada una requiere su
  propio plan aprobado antes de escribirse. `AccountingEngine`
  (`src/accounting/accounting.engine.ts`) sigue siendo el ÚNICO motor de
  posteo contable; A0 no introduce un segundo escritor ni modifica su
  comportamiento existente. Las políticas contables/tributarias de detalle
  requieren validación de un contador peruano antes de implementarse.
- **A0.2 — protección de cambio de moneda.** `ConfigurationService.
  updateConfiguration()` (`src/configuration/configuration.service.ts`)
  rechaza con 409 un cambio de `CompanySettings.currencyCode` a un valor
  DISTINTO del vigente en cuanto ya existe al menos una `Sale` o un
  `AccountingEntry` (sin filtrar por estado: un registro `CANCELLED`
  también es historia real). El chequeo corre dentro de la misma
  transacción del PATCH, como el último paso antes del `UPDATE`.
  Reenviar la misma moneda ya vigente sigue funcionando como no-op; no se
  introduce multimoneda ni conversión alguna.
- **A0.3 — protección de anulación con comprobante ACEPTADO.**
  `SalesService.cancel()` (`src/sales/sales.service.ts`) rechaza con 409,
  ANTES de cualquier mutación (stock, pagos, contabilidad, auditoría), la
  anulación de una venta con un `ElectronicDocument` en estado `ACCEPTED`
  — este sistema no implementa notas de crédito. El resto de las reglas de
  anulación (venta ya `CANCELLED`, motivo obligatorio, reversión de stock
  y contabilidad) queda intacto.
- **Compatibilidad de pruebas existentes.** 4 pruebas e2e preexistentes
  asumían un comportamiento que A0 vuelve inválido a propósito: 3 en
  `test/configuration-tax.e2e-spec.ts` §46 (cambiaban `currencyCode` en
  vivo con historia financiera ya creada por la misma suite — ahora fijan
  la moneda como fixture vía escritura directa de Prisma, igual criterio
  que `withTemporarilyRemovedAccount()` en `accounting.e2e-spec.ts`) y 1
  en `test/electronic-invoicing-api.e2e-spec.ts` (R2-B6: anulaba una venta
  con comprobante `ACCEPTED` — ahora confirma el 409 explícitamente y
  continúa probando el resto del caso con la venta `ACTIVE`). Se agregaron
  además pruebas unitarias y e2e dedicadas para ambos casos (aceptado y
  rechazado) de A0.2/A0.3.
- **Revisión previa al commit — cierre de condición de carrera (A0.2).**
  El guardia original de A0.2 comprobaba Sale/AccountingEntry SIN ningún
  lock: bajo READ COMMITTED (el nivel por defecto de Prisma, sin cambios
  en A0), una venta directa confirmándose en paralelo podía quedar
  invisible para el guardia y comprometerse DESPUÉS de que el cambio de
  moneda ya decidiera "sin historia" — exactamente el estado mixto que
  A0.2 existe para impedir. Cerrado con un lock explícito simétrico
  (`SELECT ... FOR UPDATE` sobre la fila singleton de `company_settings`)
  en ambos lados: `ConfigurationService.updateConfiguration()` (solo
  cuando el PATCH incluye `currencyCode`) y `SalesService.createDirect()`
  (siempre, antes de leer `currencyCode` para el snapshot de la venta;
  `createFromQuote()` no lo necesita — copia el snapshot ya congelado de
  la cotización, nunca relee `CompanySettings`). Verificado con una
  prueba de concurrencia real (dos peticiones HTTP en paralelo contra
  Postgres real, mismo patrón que `accounting.e2e-spec.ts` §68-§73) en
  `test/configuration-tax.e2e-spec.ts` §47, estable en 4 ejecuciones.
- **Revisión previa al commit — robustez de fixtures E2E.** Los 3 tests
  de `test/configuration-tax.e2e-spec.ts` §46 que fijan `currencyCode`
  como fixture ahora envuelven su cuerpo en `try/finally`: antes, un
  `expect()` fallido a mitad de prueba dejaba la moneda en `USD` para el
  resto de la corrida completa (archivos ajenos incluidos), y A0.2 ya
  impedía que el `afterAll` de ese mismo archivo la revirtiera por la vía
  normal (PATCH) una vez creada la historia financiera de la suite.
  `createTestPrismaClient()`/`jest-e2e.setup.ts` ya verificaban (sin
  relación con A0) que estos escrituras directas de Prisma solo pueden
  apuntar a `pos_db_test`, nunca a `pos_db`.
- **Cierre final — A0.3, decisión del cliente: opción B.** El hallazgo
  anterior (carrera emisión vs. anulación, `persistProviderOutcome()`
  nunca revisaba si la venta había sido anulada mientras tanto) quedó
  **corregido**, no solo documentado:
  - `SalesService.cancel()` ahora rechaza (409) con un comprobante
    primario en `CREATED`, `SUBMITTED`, `SUBMISSION_FAILED` o `ACCEPTED`
    — solo `REJECTED` permite anular (es terminal: ningún camino de
    reintento existe desde `REJECTED`, y el índice único parcial
    `electronic_documents_one_primary_per_sale` garantiza que nunca haya
    un segundo documento primario en paralelo).
  - `ElectronicDocumentsService.createFiscalDocument()` (Fase 1 de
    `issue()`) toma el MISMO lock de la venta (`SELECT ... FOR UPDATE`)
    antes de leerla, simétrico con `SalesService.cancel()` (`lockSale()`).
    Esto cierra el único hueco real: el intervalo ANTES de que exista
    cualquier fila `ElectronicDocument` (una vez que existe, con
    cualquier estado bloqueante, `cancel()` ya la encuentra con una
    lectura plana sin necesitar lock adicional). Ninguna transacción
    queda abierta esperando al proveedor externo (sin cambios ahí).
  - Verificado con una prueba de concurrencia real (dos peticiones HTTP
    en paralelo — emitir comprobante vs. anular la misma venta — contra
    Postgres real) en `test/electronic-invoicing-api.e2e-spec.ts`, más
    pruebas deterministas para cada estado (`SUBMISSION_FAILED` bloquea,
    `REJECTED` permite, vía proveedores de prueba dedicados).
- **Cierre final — riesgo confirmado en la conversión Cotización -> Venta
  (tarea 2).** `Quote.currencyCode` nunca participaba en el guardia de
  A0.2 (que solo mira `Sale`/`AccountingEntry`), así que era posible:
  1) cotización creada en PEN, 2) sin historia financiera todavía, 3) la
  moneda de la empresa cambia a USD (A0.2 lo permite, correctamente, no
  hay historia que lo bloquee), 4) la conversión de esa cotización crea
  una `Sale`/`AccountingEntry` en PEN mientras `CompanySettings` ya dice
  USD — el mismo estado mixto que A0.2 existe para impedir, alcanzado
  por una vía distinta. **Corregido**: `SalesService.createFromQuote()`
  ahora compara `Quote.currencyCode` contra la moneda vigente (tomando
  el MISMO lock de `company_settings` que A0.2) y rechaza la conversión
  con 409 si difieren, sin convertir ni reescribir ningún monto ni la
  cotización histórica. Verificado en
  `test/configuration-tax.e2e-spec.ts` §48 (caso bloqueado y caso
  permitido); la concurrencia específica moneda-vs-conversión reutiliza
  el mismo primitivo de lock ya validado por la prueba de concurrencia
  real de A0.2 (§47) — no se duplicó un segundo escenario de carrera de
  bajo valor en un archivo cuya historia financiera compartida ya
  garantiza que el PATCH de moneda pierda siempre frente a ventas
  previas de la misma suite.
- **Validación final:** 88 suites / 3107 pruebas unitarias; 31 suites /
  1332 pruebas E2E en dos ejecuciones consecutivas (exit code 0 ambas);
  `lint:check` y `build` correctos. Sin cambios de esquema ni migración
  nueva (A0 es exclusivamente lógica de servicio sobre tablas existentes).

**Fase A2 — periodos contables, fecha contable y numeración de asientos**
(rama `feat/accounting-a2-periods`, base `main` en `795b1f0`, **implementada
y validada, sin commit/push/PR todavía** — pendiente de autorización
explícita del cliente; migración aplicada EXCLUSIVAMENTE en `pos_db_test`,
nunca en `pos_db`). Construye sobre A1 (plan de cuentas jerárquico PCGE,
ya fusionado a `main` vía PR #31) la base técnica reutilizable para A3
(libro diario/mayor, balance de comprobación): `AccountingEngine` sigue
siendo el ÚNICO escritor de `AccountingEntry`/`AccountingEntryLine`; A2 no
introduce un segundo escritor ni reemplaza su comportamiento existente de
SALE/PAYMENT.

- **A2.1 — Periodos contables mensuales.** Modelo nuevo `AccountingPeriod`
  (`year`+`month` únicos, `status` `OPEN`/`CLOSED`, `lastJournalNumber`
  como contador transaccional). Administración EXPLÍCITA (listar, detalle,
  abrir/crear por adelantado, cerrar, reabrir) vía
  `GET/POST /api/v1/accounting/periods`,
  `POST /api/v1/accounting/periods/:id/close`,
  `POST /api/v1/accounting/periods/:id/reopen` — ADMIN administra,
  MANAGEMENT solo lee, SELLER/WAREHOUSE sin ningún acceso (mismo criterio
  que el resto del dominio contable). Distinta de la auto-creación
  IMPLÍCITA: `AccountingEngine` crea automáticamente, dentro de su propia
  transacción de posteo, el periodo del mes en curso como `OPEN` la primera
  vez que lo necesita (`INSERT ... ON CONFLICT (year, month) DO NOTHING`,
  atómico y seguro bajo dos transacciones concurrentes) — la actividad
  comercial normal nunca se bloquea porque nadie inicializó manualmente el
  mes vigente. Un periodo `CLOSED` nunca se reabre automáticamente: siempre
  requiere `POST .../reopen` explícito y auditado (`ACCOUNTING_PERIOD_
  OPENED`/`CLOSED`/`REOPENED`); la auto-creación implícita nunca audita por
  sí misma (ya queda evidenciada por el `ACCOUNTING_ENTRY_POSTED` del
  asiento que la disparó).
- **A2.2 — Fecha contable.** `AccountingEntry.accountingDate` (`@db.Date`,
  nueva) se deriva siempre de `postedAt` (el mismo instante factual ya
  existente: `Sale.confirmedAt`/`Payment.paidAt`/el instante de una
  anulación) en la zona de negocio única del MVP, **America/Lima**,
  reutilizando `businessToday()`/`toPrismaDate()` de
  `common/date/business-date.ts` (ya usadas por los filtros de rango de
  `GET /accounting/entries`) en vez de un segundo cálculo de huso horario
  paralelo. `postedAt` conserva su significado histórico sin cambios. Un
  asiento REVERSAL usa la fecha contable de SU PROPIO `postedAt` (el
  instante de la anulación), nunca la del asiento ORIGINAL que revierte.
  Ninguna API comercial permite retrofechar: `postedAt` siempre es
  `new Date()` generado por el backend en el instante de la operación,
  nunca un valor enviado por el cliente — invariante preexistente, sin
  cambios en A2.
- **A2.3 — Numeración secuencial.** `AccountingEntry.journalNumber`, único
  y sin huecos **dentro de su periodo** (`@@unique([periodId,
  journalNumber])`, nunca global), asignado mediante el mismo patrón
  transaccional ya usado por `DocumentSequenceService.next()`: un único
  `UPDATE accounting_periods SET last_journal_number = last_journal_number
  + 1 ... WHERE id = ? AND status = 'OPEN' RETURNING last_journal_number`
  dentro de la misma transacción que crea el asiento — nunca una secuencia
  de PostgreSQL (`CREATE SEQUENCE`), cuyo `nextval()` no revertiría junto
  con un `ROLLBACK` y dejaría huecos en la numeración ya comprometida. El
  mismo `UPDATE` resuelve a la vez la validación "periodo OPEN" (0 filas
  `RETURNING` -> 409) y el lock de concurrencia (ver A2.4). Un asiento
  REVERSAL recibe su propio número, nunca reutiliza el del ORIGINAL. Sin
  edición manual posible.
- **A2.4 — Integración con AccountingEngine y concurrencia.**
  `AccountingEngine` resuelve periodo+fecha contable+número dentro de
  `postOriginal()`/`reverseOriginalForSource()`, antes del `INSERT` del
  asiento, con el `tx` del llamador (SalesService/PaymentEngine, sin
  cambios en su forma de invocar al motor). Garantías de concurrencia,
  todas basadas en locking de fila de PostgreSQL (READ COMMITTED, sin
  locks adicionales ni nuevos puntos de deadlock con los locks existentes
  de Sale/company_settings):
  - *Posteo vs. cierre del mismo periodo*: el `UPDATE` condicionado a
    `status='OPEN'` serializa contra el `UPDATE status=CLOSED` del cierre
    — cualquiera que tome el lock de la fila primero gana; nunca un
    asiento nuevo comprometido después de que el periodo ya cerró.
  - *Dos posteos simultáneos en el mismo periodo*: PostgreSQL serializa
    ambos `UPDATE` sobre la misma fila; números consecutivos, nunca
    duplicados.
  - *Reversión vs. cierre*: mismo mecanismo exacto (la reversión también
    pasa por `resolvePeriodAndAssignNumber()`).
  - *Creación concurrente del mismo periodo nuevo*: `INSERT ... ON
    CONFLICT DO NOTHING` es atómico; ninguna de las dos transacciones
    falla ni duplica la fila.
  Las cuatro verificadas con pruebas E2E reales contra PostgreSQL (ver
  abajo), no con mocks.
- **A2.5 — Migración e historial.** Migración 100% aditiva y editada a
  mano (mismo criterio que A1):
  `accounting_date`/`period_id`/`journal_number` nacen NULLABLE, se
  completan con un backfill determinista y solo entonces se vuelven
  `NOT NULL`. Backfill (no-op exacto hoy: 0 filas históricas en `pos_db`/
  `pos_db_test`, pero escrito para ser correcto contra un historial real
  poblado — nunca se asume que una base vacía representa el caso general):
  `accounting_date` se deriva de `posted_at` ya persistido vía
  `(posted_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Lima'`; se crea un
  periodo `OPEN` por cada `(year, month)` distinto ya presente en el
  historial; `journal_number` se asigna con el mismo criterio de desempate
  ya usado en el resto del dominio (`posted_at ASC, id ASC`). Los 6
  registros de sistema de `chart_of_accounts` y todo el historial de
  `accounting_entries`/`accounting_entry_lines` quedan intactos — ninguna
  fila existente se reescribe ni se elimina.
  - **Decisión tomada (la más segura por defecto, sin validación de
    contador todavía):** todo periodo creado por el backfill nace `OPEN`,
    nunca `CLOSED` automáticamente — cerrar un periodo histórico es una
    decisión de negocio explícita de ADMIN que esta migración no debe
    asumir por sí misma (ver decisiones pendientes).
- **A2.6 — Endpoints.** `GET/POST /api/v1/accounting/periods`,
  `GET /api/v1/accounting/periods/:id`,
  `POST /api/v1/accounting/periods/:id/close`,
  `POST /api/v1/accounting/periods/:id/reopen` (ver A2.1 para roles).
  `GET /api/v1/accounting/entries*` ahora incluye `accountingDate`
  (string `YYYY-MM-DD`), `periodId` (uuid) y `journalNumber` (entero) —
  aditivo, retrocompatible; ningún campo existente cambia de forma.
  `GET /api/v1/accounts` (legado, Fase 8) y el resto de la superficie de
  Ventas/Pagos/Cotizaciones no cambian de contrato. Libro diario/mayor y
  balance de comprobación NO se implementan todavía (quedan para A3, igual
  que indica el kickoff aprobado).
- **Validación:** 97 suites / 3244 pruebas unitarias (+9 suites/+43 sobre
  el baseline de A1); 32 suites E2E incluyendo la nueva
  `test/accounting-periods.e2e-spec.ts` (RBAC, ciclo de vida OPEN/CLOSED,
  integración con una venta real, y 4 pruebas de concurrencia real contra
  PostgreSQL: numeración concurrente, posteo vs. cierre, reversión vs.
  cierre, creación concurrente del mismo periodo nuevo vía integración
  directa con `AccountingEngine` + `PrismaService` reales); regresión
  completa de la suite E2E preexistente (ventas, pagos, contabilidad,
  plan de cuentas, configuración/IGV) sin romper ningún comportamiento
  previo; `lint:check` y `build` correctos.

**Fase A3 — Libro Diario, Libro Mayor y Balance de comprobación**
(rama `feat/accounting-a3-reports`, base `main` en `007174e`,
**implementada y validada, sin commit/push/PR todavía** — pendiente de
autorización explícita del cliente). Tres reportes contables de SOLO
LECTURA, derivados exclusivamente de `AccountingEntry`/
`AccountingEntryLine` ya persistidos por `AccountingEngine` — nunca un
segundo motor de posteo ni una fuente de saldo paralela; `AccountingEngine`
sigue siendo el único escritor. Nuevo servicio `AccountingReportsService`
(solo lectura, sin transacciones) + `AccountingReportsController`
(`/api/v1/accounting/reports/*`). Sin migración: reutiliza por completo el
modelo de A1/A2 (`accountingDate`/`periodId`/`journalNumber`/jerarquía de
cuentas).

- **A3.1 — Libro Diario** (`GET .../reports/journal` +
  `.../journal/export.xlsx`). Filtra por rango de `accountingDate`
  (obligatorio) y opcionalmente por `periodId`. La paginación corta por
  **asiento completo** (nunca a mitad de uno): cada fila incluye todas sus
  líneas con cuenta resuelta y `totalDebit`/`totalCredit` calculados
  sumando las líneas ya persistidas (nunca recalculados desde Venta/
  Cotización/IGV vigente). Incluye asientos REVERSAL como filas
  independientes y nunca excluye un asiento porque la venta/pago asociado
  haya sido anulado o su periodo esté CLOSED — cerrar un periodo nunca
  hace desaparecer historial de los reportes.
- **A3.2 — Libro Mayor** (`GET .../reports/ledger` +
  `.../ledger/export.xlsx`), de UNA cuenta por `accountId` (nunca por
  `systemKey`: un `AccountingEntryLine` histórico sigue apuntando a la
  cuenta que tenía en el momento de postearse, inmune a una reasignación
  de `systemKey` posterior — verificado con una prueba E2E dedicada que
  reasigna y restaura `DISCOUNTS` en vivo). Saldo de apertura (todo el
  historial anterior a `accountingDateFrom`, de cualquier periodo, OPEN o
  CLOSED) + movimientos del rango con saldo acumulado en la dirección
  NATURAL de la cuenta (`accountNormalBalance()`, A1) + saldo de cierre —
  el cierre depende solo de la fecha final, nunca de dónde empieza la
  apertura (invariante verificado explícitamente en los tests). **Decisión
  funcional PROVISIONAL, pendiente de validación contable (A3.2 lo exige
  documentar así explícitamente, revisión previa al commit):** nunca
  consolida saldos de cuentas descendientes — cada fila es exclusivamente
  el saldo DIRECTO de la cuenta solicitada; para una cuenta padre/
  agrupadora (`isPostable: false`) el resultado es necesariamente vacío,
  porque `AccountingEngine` nunca postea contra una cuenta no postable por
  construcción. Esto es correcto y suficiente mientras el plan de cuentas
  real no tenga cuentas de agrupación con hijas postables activas con
  historial — si un contador valida que el negocio necesita una vista
  consolidada de grupo (p. ej. "todas las cuentas por cobrar, padre e
  hijas, en un solo saldo"), esa es una capacidad NUEVA a diseñar e
  implementar explícitamente (sin doble conteo), nunca asumida por este
  reporte. Una cuenta histórica ya `INACTIVE` sigue siendo consultable con
  su movimiento intacto.
- **A3.3 — Balance de comprobación** (`GET .../reports/trial-balance` +
  `.../trial-balance/export.xlsx`), nunca paginado (la reconciliación de
  totales exige el conjunto completo). Por cuenta: apertura
  débito/crédito (neto, repartido por el SIGNO real del saldo —
  nunca forzado a la naturaleza "esperada" de la cuenta, para no ocultar
  una cuenta que terminó con signo contrario al habitual), movimiento del
  periodo (bruto, sin netear débito contra crédito) y cierre
  débito/crédito. Por defecto omite cuentas sin saldo ni movimiento
  relevante (`includeZeroBalances` lo desactiva); una cuenta histórica
  `INACTIVE` con movimiento real sí aparece. Mismo criterio que el Mayor:
  nunca consolida padre+hijas. `reconciliation` informa si
  apertura/periodo/cierre cuadran — solo cuando NO se filtró un
  subconjunto de cuentas (`accountIds`); si se filtró, `applicable:false`
  y los `*Balanced` quedan en `null`, nunca afirmando que un subconjunto
  arbitrario deba cuadrar por sí solo.
- **A3.4 — Autorización.** Mismo alcance que el resto del dominio
  contable: ADMIN/MANAGEMENT leen, SELLER/WAREHOUSE sin ningún acceso.
  Ninguna ruta de escritura nueva.
- **A3.5 — Exportación a Excel.** Reutiliza `ExcelExportService`/
  `ExcelColumn`/`sanitizeExcelString` ya existentes (NR-06, sin cambios):
  exporta el resultado FILTRADO COMPLETO en lotes de `EXPORT_PAGE_SIZE`
  (Diario) o en un único cálculo compartido con el listado (Mayor/Balance,
  nunca recalculado por página — evita un costo cuadrático), nunca solo
  la página visible, hasta `MAX_EXPORT_ROWS`. La protección contra
  inyección de fórmulas (comilla simple ante `=`/`+`/`-`/`@`/tab/CR
  inicial) se hereda automáticamente de la infraestructura común —
  verificada con una prueba E2E que exporta una descripción de asiento
  maliciosa (`=HYPERLINK(...)`) y confirma la celda neutralizada.
- **A3.6 — Corrección histórica.** `accountingDate`/`periodId`/
  `journalNumber` ya garantizaban esto desde A2: ningún reporte usa
  `createdAt` ni la fecha de transacción actual. Verificado explícitamente
  con datos históricos reales (no solo el caso vacío de desarrollo):
  múltiples periodos, un periodo CLOSED (sus asientos siguen apareciendo
  en los reportes), una reversión en un periodo distinto al de su
  original, dos asientos en la misma fecha contable exacta (desempate
  estable por `journalNumber`), una cuenta `INACTIVE` con historial, y una
  reasignación de `systemKey` en vivo.
- **Decimal/SQL.** `Prisma.Decimal` en todo el cálculo, nunca
  `number`/`float` intermedio (solo al límite de la celda Excel). Balance
  de comprobación vía `groupBy`/`_sum` (agregación en base de datos, sin
  N+1); Mayor vía una única consulta por cuenta (acotado a una cuenta,
  nunca el historial completo de todas); Diario vía `findMany` paginado
  con `include` anidado (sin N+1).
- **Revisión previa al commit — dos correcciones reales aplicadas.**
  1) *Consistencia de lectura bajo concurrencia*: las consultas internas
     de cada reporte (apertura/movimientos del Mayor; cuentas/agregados
     de apertura/agregados del periodo del Balance; `findMany`+`count`
     del Diario) corrían como transacciones implícitas INDEPENDIENTES
     bajo READ COMMITTED — un asiento nuevo comprometido a mitad de
     camino podía quedar reflejado en una mitad del cálculo sin la otra.
     Corregido envolviendo cada reporte en una única transacción
     `REPEATABLE READ` (Prisma `$transaction`), incluido el recorrido
     COMPLETO de páginas de `exportJournalXlsx` (nunca una transacción
     nueva por página) — así un export grande nunca mezcla snapshots a
     mitad de su propio recorrido. Solo lectura: sin locks de escritura,
     sin tocar `AccountingEngine`. Verificado con una prueba E2E real que
     abre una transacción `REPEATABLE READ`, confirma que NO ve un
     asiento comprometido por otra conexión mientras permanece abierta, y
     que una consulta posterior sí lo ve.
  2) *Límite de exportación por filas reales*: `exportJournalXlsx`
     verificaba el límite (`MAX_EXPORT_ROWS`) contra el conteo de
     ASIENTOS, nunca contra las LÍNEAS reales que se escriben en el
     `.xlsx` (una fila por línea, nunca por asiento) — un resultado con
     pocos asientos pero muchas líneas cada uno podía superar el máximo
     real sin ser detectado. Corregido con un chequeo definitivo sobre el
     conteo real de filas (`exportRows.length`) justo antes de construir
     el workbook, además del pre-chequeo rápido por asientos (más laxo,
     pero seguro: nunca puede dar falso negativo, cada asiento tiene
     mínimo 2 líneas). Mayor y Balance ya contaban correctamente filas
     reales desde la implementación original.
- **Validación:** 96 suites / 3230 pruebas unitarias; regresión E2E
  completa (34 suites, incluida la nueva `test/accounting-reports.e2e-spec.ts`,
  26 pruebas: RBAC, Diario/Mayor/Balance con historial determinista
  enero-marzo 2026, reversión en periodo distinto, periodo CLOSED,
  jerarquía padre/hijo, cuenta inactiva, reasignación de `systemKey`,
  consistencia `REPEATABLE READ` bajo concurrencia real, exportación a
  Excel con totales reconciliados contra la API y protección de
  inyección de fórmulas) sin romper
  ningún comportamiento previo de A0/A1/A2; `lint:check` y `build`
  correctos.

**Fase A4 — Asientos manuales y rol ACCOUNTANT** (rama
`feat/accounting-a4-manual-entries`, base `main` en `a55c8cc`,
**implementada y validada, sin commit/push/PR todavía** — pendiente de
autorización explícita del cliente; migración aplicada EXCLUSIVAMENTE en
`pos_db_test`, nunca en `pos_db`). Construye sobre A0-A3: `AccountingEngine`
sigue siendo el ÚNICO escritor de `AccountingEntry`/`AccountingEntryLine`;
A4 no introduce un segundo escritor ni modifica el comportamiento existente
de SALE/PAYMENT.

- **A4.1 — Rol `ACCOUNTANT`.** Nuevo valor de `RoleName`. Lectura: mismo
  alcance que `MANAGEMENT` en todo el dominio contable (`GET /accounts`,
  `/accounting/entries*`, `/chart-of-accounts*`, `/accounting/periods*`,
  `/accounting/reports/*`, incluidas las exportaciones `.xlsx`) —
  `READ_ROLES` de cada controller/`READ_ROLES`/`ReadonlySet` de cada
  service existente se extendió con `RoleName.ACCOUNTANT` (sin tocar
  `MUTATE_ROLES`, que siguen siendo exclusivos de ADMIN donde ya lo eran).
  Escritura: **exclusiva** de `/api/v1/accounting/manual-entries*` (crear,
  editar, contabilizar, revertir) junto con ADMIN; `MANAGEMENT` nunca
  adquiere escritura aquí (mismo criterio ya cerrado en P6-E4).
  `SELLER`/`WAREHOUSE` sin ningún acceso. Verificado explícitamente que
  `ACCOUNTANT` no escala a módulos no relacionados (ventas, productos,
  usuarios, etc. responden 403). Asignable de inmediato por el flujo
  existente de gestión de usuarios (`PATCH /users/:id` con `roleNames`):
  extender el enum no requirió ningún otro cambio en `UsersModule`, porque
  tanto el seed de roles (`Object.values(RoleName)`) como el validador del
  DTO (`@IsEnum(RoleName, {each:true})`) ya son genéricos sobre el enum.
  **Hallazgo corregido durante esta fase:** `resolveDefaultActiveRole()`
  (`src/auth/default-active-role.ts`, KAN-18) tenía una lista FIJA de
  roles elegibles como "rol activo por defecto al iniciar sesión" que no
  incluía `ACCOUNTANT` — un usuario cuyo único rol fuera `ACCOUNTANT` no
  podía iniciar sesión en absoluto (500 "El usuario no tiene ningún rol
  asignado"). Corregido agregando `ACCOUNTANT` a `DEFAULT_ACTIVE_ROLE_ORDER`,
  junto a `MANAGEMENT` y antes de `ADMIN` (mismo sesgo "rol menos
  privilegiado primero" ya documentado en esa función); con prueba unitaria
  dedicada (`default-active-role.spec.ts`) cubriendo el caso de regresión.
- **A4.2 — Borradores de asiento manual.** Modelo nuevo, deliberadamente
  SEPARADO de `AccountingEntry` (para que A3 nunca incluya un monto sin
  contabilizar): `ManualJournalDraft` (fecha contable `@db.Date`,
  descripción, `status` `DRAFT`/`POSTED`, `postedEntryId` único nullable →
  `AccountingEntry`, creador, timestamps) + `ManualJournalDraftLine`
  (cuenta real por `accountId`, `debitAmount`/`creditAmount`). CRUD vía
  `GET/POST /api/v1/accounting/manual-entries`,
  `GET/PATCH /api/v1/accounting/manual-entries/:id`. Un borrador puede
  crearse/editarse sin líneas o con líneas incompletas (CHECK de base de
  datos permite `0/0`, a diferencia del CHECK de `accounting_entry_lines`
  que exige exactamente un lado positivo): toda validación financiera
  estricta se aplica solo al contabilizar (A4.3). `PATCH` reemplaza el
  arreglo de líneas por completo (nunca un parche línea a línea) y solo
  mientras `status=DRAFT` (409 si ya está `POSTED`). Nunca reserva número
  de asiento mientras es borrador. Sin flujo de aprobación.
- **A4.3 — Validación de posteo.** Al contabilizar (`POST
  .../manual-entries/:id/post`): mínimo 2 líneas, ninguna línea en 0/0,
  cuentas ACTIVE+`isPostable` (cuenta inexistente/inactiva/no postable →
  400, resuelta por `accountId` real — nunca por `systemKey`, a diferencia
  de SALE/PAYMENT), total débito = total crédito
  (`assertManualDraftLinesBalanced()`, que reutiliza la MISMA aritmética
  `assertLinesBalanced()` de SALE/PAYMENT traducida a 400 en vez de 500
  — nunca una segunda implementación del cuadre), `Prisma.Decimal` en
  todo el cálculo, fecha contable obligatoria, periodo debe existir y
  estar OPEN (ver A4.4).
- **A4.4 — Posteo vía AccountingEngine.** Nuevo método
  `AccountingEngine.postManualEntry()` (único punto donde un
  `ManualJournalDraft` se convierte en una fila real de
  `AccountingEntry`): `sourceType=MANUAL` (valor nuevo de
  `AccountingSourceType`) + `sourceId=draftId` — mismo polimorfismo sin FK
  ya usado por SALE/PAYMENT, así que el índice único parcial
  `accounting_entries_one_original_per_source` (A1/A2, sin cambios)
  garantiza por sí solo, a nivel de base de datos, que un borrador nunca
  se contabilice dos veces. Usa la fecha contable EXPLÍCITA elegida por
  el ACCOUNTANT/ADMIN (`parseAccountingDateOnly()`), nunca derivada de un
  instante. Política de periodo (nunca auto-crea un periodo histórico
  arbitrario): si el periodo del mes solicitado ya existe, se usa tal
  cual (OPEN o CLOSED — 409 si CLOSED); si no existe pero es el mes de
  negocio EN CURSO, se auto-crea OPEN con el mismo criterio ya usado por
  el posteo comercial; si no existe y NO es el mes en curso, 404 (ADMIN
  debe abrir el periodo primero vía `POST /accounting/periods`, A2.6).
  Numeración/asignación de periodo reutilizan el mismo `UPDATE ...
  RETURNING` atómico de A2.4 (`incrementJournalNumber()`, extraído de
  `resolvePeriodAndAssignNumber()` para compartirlo sin duplicar lógica).
  Marca el borrador `POSTED` con su `postedEntryId` en la MISMA
  transacción que crea el asiento. SALE/PAYMENT sin cambios de
  comportamiento.
- **A4.5 — Reversión.** `POST .../manual-entries/:id/reverse`
  (`reason` obligatorio, máx. 200 caracteres), exclusivo de un asiento
  MANUAL ya `POSTED` (409 en cualquier otro estado). Reutiliza
  `AccountingEngine.reverseOriginalForSource()` sin cambios de
  comportamiento salvo una rama nueva de descripción (`buildManual
  ReversalDescription()`: reutiliza la propia descripción del asiento
  ORIGINAL, recortada a 200 caracteres — un asiento manual no tiene
  número de documento del que derivarla). Doble reversión bloqueada por
  el mismo chequeo `existingReversal` ya existente en esa función (sin
  código nuevo). Nunca edita/elimina el asiento posteado; nunca revierte
  SALE/PAYMENT por esta vía (`sourceType=MANUAL` lo hace estructuralmente
  imposible).
- **A4.6 — Transaccionalidad y concurrencia.** Un único mecanismo de lock
  de fila (`SELECT ... FOR UPDATE` sobre `manual_journal_drafts`,
  reutilizado idéntico por `updateDraft()`/`postDraft()`/`reverseEntry()`
  en `ManualJournalEntriesService`) serializa edición/contabilización/
  reversión de UN MISMO borrador entre sí, sin ningún lock global nuevo —
  respaldado por el índice único parcial de A4.4 como segunda línea de
  defensa independiente a nivel de base de datos. Verificado con pruebas
  E2E de concurrencia real contra PostgreSQL (nunca mocks): doble posteo
  simultáneo del mismo borrador (exactamente uno gana, un solo
  `AccountingEntry`), edición vs. contabilización en paralelo (nunca un
  estado mixto), doble reversión simultánea (exactamente una gana, un
  solo REVERSAL).
- **A4.7 — Endpoints.** `GET/POST /api/v1/accounting/manual-entries`,
  `GET/PATCH /api/v1/accounting/manual-entries/:id`,
  `POST /api/v1/accounting/manual-entries/:id/post`,
  `POST /api/v1/accounting/manual-entries/:id/reverse`. DTOs con
  `class-validator`, Swagger completo, errores 400/403/404/409
  consistentes vía el filtro global existente. Ninguna acción vía GET;
  nunca expone edición del `AccountingEntry` definitivo.
- **A4.8 — Auditoría.** Cuatro acciones nuevas:
  `MANUAL_JOURNAL_DRAFT_CREATED`, `MANUAL_JOURNAL_DRAFT_UPDATED`,
  `MANUAL_JOURNAL_POSTED`, `MANUAL_JOURNAL_REVERSED` — emitidas por
  `ManualJournalEntriesService` (con `draftId`/`entryId`/`reason`/
  `changedFields` según la acción), ADICIONALES al
  `ACCOUNTING_ENTRY_POSTED`/`ACCOUNTING_ENTRY_REVERSED` genérico que
  `AccountingEngine` ya emitía para cualquier `sourceType` (mismo patrón
  dual que `PAYMENT_REGISTERED`+`ACCOUNTING_ENTRY_POSTED`). Whitelist de
  metadata (`AuditService`) extendida para las cuatro.
- **A4.9 — Integración con A3.** Sin ningún cambio en
  `AccountingReportsService`/cálculos de A3: un `ManualJournalDraft` en
  `DRAFT` nunca aparece en Libro Diario/Mayor/Balance (vive en una tabla
  separada); una vez `POSTED`, el asiento `MANUAL` aparece de forma
  natural en los tres reportes (mismo `accountingDate`/`periodId`/
  `journalNumber` que cualquier asiento SALE/PAYMENT); una reversión
  aparece como un asiento independiente; los totales siguen cuadrando
  (débito=crédito) después de contabilizar y después de revertir.
  Verificado con pruebas E2E dedicadas contra el Libro Diario y el
  Balance de comprobación reales.
- **Migración.** `20261020223254_add_manual_journal_entries_and_
  accountant_role` — 100% aditiva: `ALTER TYPE "RoleName" ADD VALUE
  'ACCOUNTANT'`, `ALTER TYPE "AccountingSourceType" ADD VALUE 'MANUAL'`,
  tipo nuevo `ManualJournalDraftStatus`, tablas nuevas
  `manual_journal_drafts`/`manual_journal_draft_lines` con sus FK/índices/
  CHECK. Ninguna tabla ni columna existente se modifica. Aplicada y
  verificada (sin drift, `prisma migrate diff`) únicamente en
  `pos_db_test`; `pos_db` queda intacta con esta migración pendiente,
  confirmado con `prisma migrate status`.
- **Validación:** 99 suites / 3301 pruebas unitarias; 35 suites / 1440
  pruebas E2E (incluida la nueva `test/manual-journal-entries.e2e-spec.ts`:
  RBAC y no-escalamiento de `ACCOUNTANT`, CRUD de borrador, validaciones
  de posteo, periodo faltante/CLOSED con auto-creación del mes en curso,
  reversión y doble reversión, integración con Libro Diario/Balance de
  comprobación, y concurrencia real) en dos ejecuciones consecutivas
  (exit code 0 ambas, sin reset entre ellas); regresión completa de A0-A3
  sin romper ningún comportamiento previo (dos hallazgos preexistentes
  actualizados a propósito, no regresiones: la lista fija de
  `AccountingSourceType` en `accounting.e2e-spec.ts` y las listas fijas de
  `@Roles(ADMIN, MANAGEMENT)` en los controllers de lectura contable,
  ambas ahora incluyen legítimamente `ACCOUNTANT`/`MANUAL`); `lint:check`
  y `build` correctos.

**Fase A5.1 — Maestro de proveedores** (rama `feat/a5-1-suppliers`, fusionada
a `main` vía PR #35 en el commit `1e0c235`). *Nota de mantenimiento de este
archivo: esta sección nunca se agregó cuando A5.1 se fusionó; se agrega aquí
de forma retroactiva y resumida, únicamente como contexto necesario para la
Fase A5.2a que sigue — el detalle completo vive en el propio código
(`src/suppliers/`) y en el historial de PR #35.* `SuppliersModule`
(`/api/v1/suppliers*`, modelo `Supplier`, migración
`20261021001032_add_suppliers`): alta, edición, activación/desactivación
(borrado lógico, nunca físico) de proveedores, con el cliente especial
implícito **no** aplicable aquí (eso es exclusivo de Clientes). Unicidad de
documento DB-enforced vía índice funcional case/espacio-insensible
(`suppliers_document_unique`, `UPPER(BTRIM(...))`, mismo criterio que
`customers_document_unique`), segura bajo concurrencia real. RBAC: ADMIN
administra el ciclo de vida completo; MANAGEMENT/ACCOUNTANT solo leen;
SELLER/WAREHOUSE sin ningún acceso. Auditoría dedicada
(`SUPPLIER_CREATED`/`UPDATED`/`ACTIVATED`/`DEACTIVATED`), nunca registra PII
del proveedor (documentNumber/legalName/tradeName/contactName/email/phone/
address) en sus metadatos. Sin ningún vínculo a Compras/Cuentas por
Pagar/`AccountingEngine` en esta fase — eso es exactamente lo que agrega la
Fase A5.2a, descrita a continuación.

**Fase A5.2a — Facturas de compra universales** (rama
`feat/a5-2a-universal-purchase-invoices`, base `main` en `4e31366`,
**implementada y validada, sin commit/push/PR todavía** — pendiente de
autorización explícita del cliente). Construye sobre A5.1 (`Supplier`) y
sobre `AccountingEngine` (A0-A4, sin modificar su comportamiento existente
de SALE/PAYMENT/MANUAL) el primer tramo de Compras: `PurchaseInvoice` +
`PurchaseInvoiceLine` (modelo UNIVERSAL — nunca especializado a un rubro —
con líneas mixtas: producto de catálogo, bien libre o servicio libre, en un
mismo documento). Explícitamente FUERA de esta fase: recepción física
(`PurchaseReceipt`, A5.2b, no iniciada), pagos a proveedor, reportes de
cuentas por pagar, costeo/Kardex, activos fijos/depreciación, multimoneda
real, SUNAT. **La factura de compra NUNCA mueve inventario** en esta fase —
ningún endpoint de este módulo llama a `StockMovementEngine`.

- **Modelo de línea, tres dimensiones independientes.** (A) `acquisitionKind`
  — qué se adquiere (`GOOD`/`SERVICE`/`OTHER`). (B) `purchasePurpose` —
  destino de negocio (`RESALE_INVENTORY`/`INTERNAL_CONSUMPTION`/
  `FIXED_ASSET`/`OPERATING_EXPENSE`/`OTHER`), resuelto a una cuenta contable
  CONFIGURABLE vía un mapeo fijo 1:1 a un nuevo `AccountingSystemKey`
  (`PURCHASE_PURPOSE_TO_SYSTEM_KEY` en `purchase-invoice-calculator.ts`) —
  el nombre de cada `AccountingSystemKey` identifica el PROPÓSITO de compra,
  nunca si la cuenta real es de tránsito o destino final: esa es una
  decisión de mapeo del contador, jamás codificada aquí. (C)
  `isReceiptEligible` — elegibilidad de recepción física futura, derivada
  (mientras `DRAFT`) de `acquisitionKind=GOOD` + `productId` presente +
  `Product.isInventoryTracked=true`, y **congelada exactamente una vez al
  confirmar**: una línea confirmada nunca cambia de elegibilidad aunque el
  catálogo cambie después (protege contra la mutabilidad de
  `Product.isInventoryTracked`).
- **Tratamiento tributario, siempre por línea, nunca por documento.**
  `taxCategory` (`TAXED`/`EXEMPT`/`UNAFFECTED`/`OTHER`) y, solo si `TAXED`,
  `taxBasis` (`TAX_INCLUDED`/`TAX_EXCLUDED`) — una misma factura puede
  mezclar líneas con tratamientos distintos; los totales de cabecera son
  siempre la suma de líneas ya calculadas, nunca una tasa única aplicada al
  documento completo (`purchase-invoice-calculator.ts`, HALF_UP a 2
  decimales, misma técnica de redondeo que R2 pero copia propia del
  dominio). `creditableTaxAmount` es un campo PROPIO, nunca inferido de
  `taxCategory` (default `0.00` si se omite — nunca asumir deducibilidad); el
  residuo no creditable (`taxAmount − creditableTaxAmount`) se absorbe en el
  débito de destino de esa misma línea, nunca se postea como pérdida
  separada ni se descarta.
- **Contabilización (`confirm()`), siempre vía `AccountingEngine`.** Nuevo
  método `postPurchaseRecognition()` — mismo patrón de periodo/fecha
  contable/numeración que los asientos manuales de A4
  (`accountingDate` EXPLÍCITA, elegida al crear/editar, nunca derivada de un
  instante; periodo debe existir y estar `OPEN`, auto-creado solo si es el
  mes de negocio en curso). Resuelve cuentas por `AccountingSystemKey` nuevo
  (`ACCOUNTS_PAYABLE`, `VAT_RECEIVABLE`, `PURCHASE_RESALE_INVENTORY`,
  `PURCHASE_INTERNAL_CONSUMPTION`, `PURCHASE_FIXED_ASSET`,
  `PURCHASE_OPERATING_EXPENSE`, `PURCHASE_OTHER`) — **ninguno tiene mapeo
  real en `pos_db`/`pos_db_test` fuera de la propia suite E2E de esta fase**:
  `prisma/seed.ts` NO fue tocado a propósito (sembrar sería "crear un mapeo
  contable real", explícitamente prohibido). Mientras ADMIN no mapee cada
  `AccountingSystemKey` requerido por una factura concreta (vía el endpoint
  YA EXISTENTE `PATCH /api/v1/chart-of-accounts/system-keys/:systemKey`,
  sin cambios), `confirm()` **falla cerrado con 409** (`ConflictException`,
  nunca 500): esto es resultado NORMAL y ESPERADO de "todavía no configurado
  por el contador", a propósito distinto del 500 que sí lanza
  `resolveAccounts()` para las 6 cuentas de sistema originales (esas sí son
  un invariante de despliegue). `creditableTaxAmount=0` en todas las líneas
  nunca exime este chequeo: `ACCOUNTS_PAYABLE` se exige siempre. Anulación
  (`cancel()`) revierte vía el ya existente `reverseOriginalForSource()`
  (nuevo caso `PURCHASE` en su switch de descripciones); no existe todavía
  ninguna guardia de "recepciones activas" (A5.2b deberá agregarla antes de
  permitir esta anulación una vez exista `PurchaseReceipt`).
- **Unicidad de documento, DB-enforced, nunca `DocumentSequenceService`.**
  Índice funcional `purchase_invoices_document_unique` sobre
  `(supplier_id, document_type, UPPER(BTRIM(COALESCE(document_series,''))),
  UPPER(BTRIM(document_number)))` — el `COALESCE` resuelve correctamente
  documentos extranjeros sin serie (nunca dos NULL se consideran iguales sin
  esta normalización). Sin ningún chequeo de aplicación previo a nivel de
  servicio: el propio `P2002` de PostgreSQL, ya traducido globalmente a 409
  por `AllExceptionsFilter`, es la única fuente de verdad — correcto incluso
  bajo dos POST verdaderamente concurrentes con el mismo documento
  (verificado con una prueba E2E real, nunca simulada).
- **Inmutabilidad y snapshots.** `CONFIRMED` es terminal salvo anulación
  (`PATCH` sobre una factura `CONFIRMED`/`CANCELLED` responde 409); edición
  de líneas mientras `DRAFT` siempre reemplaza el arreglo completo (nunca un
  parche línea a línea, mismo criterio que `ManualJournalDraft`, A4.2).
  `descriptionSnapshot`/`unitCodeSnapshot`/`unitNameSnapshot` se copian del
  producto al crear (o del texto libre del llamador si no hay `productId`):
  un cambio posterior del catálogo nunca altera una línea ya creada.
  `currencyCode` siempre `CompanySettings.currencyCode` vigente en el
  instante de crear (bajo el mismo lock `FOR UPDATE` de A0.2), nunca
  aceptado del cliente.
- **RBAC.** ADMIN administra el ciclo de vida completo
  (crear/editar/confirmar/anular); MANAGEMENT/ACCOUNTANT solo leen;
  SELLER/WAREHOUSE sin ningún acceso. MANAGEMENT nunca adquiere escritura
  aquí tampoco (mismo criterio que el resto del dominio, cierre P6-E4).
- **Migración.** `20261021092817_add_universal_purchase_invoices` — 100%
  aditiva: 7 valores nuevos de `AccountingSystemKey`, valor nuevo `PURCHASE`
  de `AccountingSourceType`, 6 enums nuevos propios del dominio, tablas
  nuevas `purchase_invoices`/`purchase_invoice_lines` con sus FK/índices/13
  CHECK + el índice único funcional ya descrito. Ninguna tabla ni columna
  existente se modifica. Aplicada y verificada (sin drift, `prisma migrate
  diff`) únicamente en `pos_db_test`; `pos_db` queda intacta con esta
  migración pendiente, confirmado con `prisma migrate status`.
- **Validación:** 105 suites / 3419 pruebas unitarias; 37 suites / 1522
  pruebas E2E (incluida la nueva `test/purchase-invoices.e2e-spec.ts`: RBAC,
  bloqueo 409 por mapeo contable incompleto antes de activarlo, activación
  de mapeos SINTÉTICOS reales vía el endpoint existente de ADMIN, líneas
  mixtas producto/libre, documento extranjero sin serie, unicidad de
  documento incluida una concurrencia real, los tres tratamientos
  tributarios y su mezcla en un mismo documento, límite de
  `creditableTaxAmount`, congelamiento de `isReceiptEligible`, posteo y
  reversión contable real, periodo histórico sin crear, inmutabilidad tras
  confirmar, y confirmación/anulación concurrentes) en dos ejecuciones
  consecutivas (exit code 0 ambas); regresión completa de A0-A5.1 sin romper
  ningún comportamiento previo (dos hallazgos preexistentes actualizados a
  propósito, no regresiones: la lista fija de `AccountingSourceType` en
  `accounting.e2e-spec.ts`, que ahora incluye legítimamente `PURCHASE`, y un
  bucle de esa misma suite que resolvía TODOS los `AccountingSystemKey`
  contra cuentas reales — corregido para iterar únicamente sobre los 6
  `AccountingSystemKey` realmente sembrados, nunca sobre el enum completo
  ahora que existen 7 más deliberadamente sin mapear); `lint:check` y
  `build` correctos.
- **Riesgo operativo detectado y ya mitigado dentro de la propia suite (no
  un hallazgo de producción):** `pos_db_test` es compartida entre todos los
  archivos E2E, y `CompanySettings.taxEnabled` puede quedar en cualquier
  estado según qué suite corrió antes (se encontró en `false` al desarrollar
  esta fase). `test/purchase-invoices.e2e-spec.ts` fija `taxEnabled=true`/
  `taxRate=18.00` como fixture mediante escritura DIRECTA de Prisma en su
  propio `beforeAll` (mismo criterio ya aprobado por
  `configuration-tax.e2e-spec.ts`: sin restricción de A0.2, que es exclusiva
  de `currencyCode`) y los restaura a su valor previo en `afterAll` —
  ninguna otra suite necesita cambiar por esto.
- **Bloqueado explícitamente, pendiente de decisión del contador (nunca
  implementado por iniciativa propia):** qué cuenta real de `pos_db`
  corresponde a cada uno de los 7 `AccountingSystemKey` nuevos — hasta que
  ADMIN los mapee uno por uno vía `PATCH .../system-keys/:systemKey`, **toda
  confirmación real de una factura de compra en `pos_db` fallará con 409**
  (comportamiento correcto y deseado, no un defecto); si cada
  `PURCHASE_*` debe mapear a una cuenta de tránsito o a una cuenta final
  (decisión de mapeo contable, nunca de código); validación formal de las
  reglas de crédito fiscal peruano aplicadas a `creditableTaxAmount`.

**SIRE DEMO — S1 a S3** (PR #47 `feat/sire-demo-s1-core-queries`, PR #48
`feat/sire-demo-s2-proposals` y `feat/sire-demo-s3-reconciliation`;
**solo demostración comercial, sin contrato ni comunicación con SUNAT**).
Contratos para el frontend: `docs/sire-demo-api.md`; guía de uso en README
("SIRE DEMO"). Código en `src/sire-demo/`:

- **Seguridad fail-closed.** `SIRE_DEMO_ENABLED`, `SIRE_DEMO_FIXTURES_ENABLED`
  y `SIRE_DEMO_ALLOW_IN_PRODUCTION` (todas `false` por defecto, solo literales
  `true`/`false`). `SireDemoModule.register()` queda vacío si está apagado (rutas
  404, sin Swagger). FIXTURES sin ENABLED hace fallar el arranque; producción +
  ENABLED sin ALLOW también. `SireDemoBootCheck` contrasta lo montado con la
  configuración ya validada.
- **Núcleo puro (`core/`).** Normalizador tributario, parser DEMO_V1 (único),
  motor único `computeReconciliation` (Decimal exacto, solo PEN, `resultDigest`
  SHA-256 determinista, invariantes I1–I14) y generador de archivo de ejemplo.
  Nada de esto usa Prisma ni red.
- **Orígenes separados.** `PosTaxDocumentSource` (solo lectura, REPEATABLE READ:
  ElectronicDocument `ACCEPTED` para RVIE; PurchaseInvoice `CONFIRMED` para RCE) y
  `FixtureTaxDocumentSource` (sin acceso a BD; fixtures inmutables y versionados,
  `demo-fixtures-v1` con digest verificado por prueba). Una propuesta guarda su
  origen y `fixtureSetVersion`; nunca se sustituye por otra versión.
- **Propuestas (S2).** Tablas `sire_demo_proposals`/`sire_demo_proposal_lines`
  (migración `20261028000000_add_sire_demo_proposals`, aditiva). Idempotencia por
  SHA-256 (índice único parcial `status='IMPORTED'`), tope de 10 activas por
  origen+registro+periodo serializado con `pg_advisory_xact_lock`, descarte
  lógico. Auditoría `SIRE_DEMO_PROPOSAL_IMPORTED/DISCARDED/EXPORTED` sin RUC,
  nombres ni importes.
- **Conciliación y Excel (S3).** `GET proposals/:id/reconciliation` y
  `.../export.xlsx` reutilizan el motor y `ExcelExportService`; el Excel exporta
  todas las filas filtradas del mismo cálculo. Propuesta DISCARDED responde 409,
  versión de fixtures inexistente 409 `FIXTURE_SET_UNAVAILABLE`, origen
  deshabilitado 403. S3 no agrega migraciones.
- **RBAC.** ADMIN/ACCOUNTANT leen y escriben; MANAGEMENT solo lee; SELLER y
  WAREHOUSE 403.
- **Reglas PROVISIONALES (sin validación de contador ni SUNAT):** códigos 01/03,
  identidades RUC=6/DNI=1/CE=4/PASSPORT=7 (OTHER y FOREIGN_TAX_ID sin mapear),
  periodo RVIE = mes de `issuedAt` en America/Lima y RCE = `accountingDate`.
  Sin notas de crédito/débito ni FX.
- **Pendiente conocido:** el camino RCE con `PurchaseInvoice` `CONFIRMED` real no
  tiene E2E con datos reales (requiere mapeos contables); está cubierto con dobles
  de Prisma y con fixtures.

**R1 — Rol PURCHASING** (rama `feat/r1-purchasing-role`, base `main` en `a5b0119`,
**implementada y validada, sin commit/push/PR todavía** — pendiente de
autorización explícita del propietario; migraciones aplicadas EXCLUSIVAMENTE en
una base descartable, nunca en `pos_db` ni `pos_db_test`). Es un cambio de
**autorización**: no modifica contabilidad, reconocimiento de deuda, inventario
(`StockMovementEngine`), recepciones, valorización, bloqueos ni idempotencia.

- **Migraciones (100% aditivas, separadas a propósito).** `20261029000000_add_
  purchasing_role_enum_value` (M1: `ALTER TYPE "RoleName" ADD VALUE 'PURCHASING'`)
  y `20261029000100_seed_purchasing_role` (M2: `INSERT ... ON CONFLICT ("name")
  DO NOTHING` en `roles`, con `gen_random_uuid()` y timestamps explícitos porque
  `id`/`updated_at` no tienen DEFAULT en base de datos). M2 va aparte porque
  PostgreSQL no permite usar un valor de enum recién agregado dentro de la
  misma transacción. Así el rol existe en instalaciones ya inicializadas sin
  exigir reejecutar el seed (que usa `upsert` con `update: {}`). El seed y
  `ROLE_DESCRIPTIONS` también lo incluyen.
- **Sesión multi-rol.** `PURCHASING` entra en `DEFAULT_ACTIVE_ROLE_ORDER`
  (`SELLER`, `WAREHOUSE`, `PURCHASING`, `MANAGEMENT`, `ACCOUNTANT`, `ADMIN`) —
  sin eso un usuario solo-PURCHASING no podría iniciar sesión (mismo defecto
  histórico de ACCOUNTANT en A4.1). `ROLE_PRESENTATION_ORDER` ahora incluye
  `ACCOUNTANT` (omitido desde A4, quedaba con índice -1 y por tanto primero) y
  `PURCHASING`. La autorización usa **solo el rol activo** de cada petición:
  tener `ADMIN` asignado no da permisos de ADMIN mientras el rol activo sea
  `PURCHASING`.
- **Doble capa por acción.** Controllers (`@Roles`) y services (`assertCan*`) se
  separaron por acción donde antes había un único `MANAGE_ROLES` de solo ADMIN:
  facturas de compra (leer / crear / editar DRAFT / confirmar / anular),
  recepciones (leer / registrar / anular) y proveedores (leer / crear-editar /
  activar-desactivar). `SuppliersService.create/update/activate/deactivate`
  ahora reciben `requesterRole` (antes no tenían ninguna guardia propia).
- **WAREHOUSE nunca ve importes.** El filtrado ocurre en el backend por rol
  (`canSeeReceiptFinancials()`, lista blanca ADMIN/MANAGEMENT/ACCOUNTANT/
  PURCHASING): para cualquier otro rol las claves `reclassifiedAmount` (línea) y
  `reclassificationEntryId` (encabezado) **no existen** en `POST /purchase-
  invoices/:id/receipts`, `GET /purchase-invoices/:id/receipts` y `GET
  /purchase-receipts/:id`. Para los demás roles las respuestas no cambian.
- **Vistas de almacén.** `PurchaseReceivingController` (prefijo propio
  `/api/v1/purchase-receiving`, deliberadamente distinto de `purchase-
  invoices` para no competir con `GET /purchase-invoices/:id` ni abrir la
  factura completa): `GET /purchase-receiving/invoices` (facturas CONFIRMED con
  líneas elegibles pendientes, paginado) y `GET /purchase-receiving/invoices/
  :id` (líneas con SKU, producto, unidad y cantidades facturada/recibida/
  pendiente). Cero montos ni ids contables. La cantidad pendiente descuenta
  solo recepciones ACTIVE (anular una la reabre) y reutiliza
  `computeReceiptLineQuantities()`, extraída de `receipt-line-status.ts` y
  compartida con `GET /purchase-invoices/:id/receipts` (el filtro del listado
  se resuelve en SQL con la misma semántica para paginar con totales
  correctos). Acceso: ADMIN/WAREHOUSE/MANAGEMENT/ACCOUNTANT.
- **Pruebas.** `test/purchasing-role.e2e-spec.ts` (32 pruebas: matriz completa,
  login solo-PURCHASING, roles combinados y cambio de rol, excepción de
  MANAGEMENT, vistas de almacén con recepciones parciales/anuladas, endpoints
  alternativos y regresión de otros roles). Pruebas existentes actualizadas por
  decisión funcional aprobada (no por conveniencia): las expectativas de
  `@Roles`/permisos en specs de facturas, recepciones y cuentas por pagar, y 2
  E2E (`MANAGEMENT/ACCOUNTANT: leen pero nunca escriben` y `SELLER/WAREHOUSE:
  403` en recepciones).
- **Contrato Angular:** `docs/purchasing-role-api.md`.
- **Pendiente para el documento maestro `.docx`** (no modificado): sección de
  Roles (agregar `PURCHASING`), matriz de permisos de Compras, la excepción de
  `MANAGEMENT` en facturas de compra, y la responsabilidad de recepción física
  de `WAREHOUSE` sin información financiera.

**R2-A1 — Almacenes y ubicaciones, solo EXPAND** (rama `feat/r2-a1-warehouses-locations-expand`,
base `main` en `d616e5a`; **integrada en `main` vía PR #53, commit `1b54c61`**). Nombre de trabajo de la serie de
stock por ubicación (R2-A1/ACT/B/C); **no confundir** con «R2 — Precios e IGV» de §6.

- **Alcance (R2-A1):** estructura aditiva y catálogos. Migración
  `20261030000000_add_warehouses_locations_expand`: enum `WarehouseStatus`; tablas `warehouses`,
  `warehouse_locations` y `stock_balances` (**vacía**); columnas **nullable** `location_id` (más
  `location_previous_stock`/`location_new_stock`) en `inventory_movements` y `location_id` en
  `sale_items` y `purchase_receipt_lines` (FK `RESTRICT`); restricciones a mano (códigos
  normalizados, un solo almacén predeterminado, una `DEFAULT` por almacén, `quantity >= 0`, CHECK
  todo-o-nada de las columnas de ubicación del movimiento); datos de **catálogo** `MAIN` y su
  `DEFAULT` (nunca cantidades). Todo el archivo va en una transacción explícita `BEGIN/COMMIT`.
- **Qué NO hace:** **sin backfill**; sin triggers ni funciones; `Product.stockCurrent` sigue siendo la
  única cantidad operativa consolidada; `StockBalance` **no participa** en el inventario operativo
  (nada la lee ni la escribe); `StockMovementEngine`, ventas, recepciones, valorización y COGS **no
  cambian**; ningún movimiento recibe ubicación.
- **API (12 rutas, ver `docs/warehouses-locations-api.md`):** `/api/v1/warehouses` y
  `/api/v1/warehouses/:warehouseId/locations` (las ubicaciones siempre bajo su almacén; una ubicación
  de otro almacén responde 404). ADMIN administra; ADMIN, WAREHOUSE, MANAGEMENT y SELLER leen;
  PURCHASING y ACCOUNTANT 403. `MAIN` no se desactiva; `DEFAULT` no cambia de código ni se desactiva
  por separado; nada se elimina; no existe endpoint para cambiar el almacén predeterminado. La
  desactivación se bloquea ante cualquier saldo ≠ 0, movimiento, línea de venta o línea de recepción
  asociados (no puede demostrarse "stock cero" mientras los saldos no sean la fuente de verdad).
  Auditoría: `WAREHOUSE_*` y `LOCATION_*`.
- **Garantías:** la unicidad y la forma de `MAIN`/`DEFAULT` están en la base de datos (índices y
  CHECK); que **todo almacén tenga su `DEFAULT`** y que `MAIN` exista lo garantiza solo el servicio
  (no hay trigger).
- **Estado de despliegue:** la migración está en `main` pero **no se ha aplicado** en `pos_db` ni en
  `pos_db_test` (solo en PostgreSQL 16 descartables).
- **Validación:** 143 suites / 4208 pruebas unitarias; 64 pruebas E2E de almacenes; 86 de scripts;
  migración probada en base nueva y con datos (sin deriva), con fallos inyectados en copias
  temporales (rollback total) y recuperación con `migrate resolve --rolled-back`. La suite E2E
  completa tiene **13 pruebas fallando en 6 suites, las mismas 13 que en `main`** sin estos cambios
  (incidencia independiente, sin corregir). Detalle y límites de lo verificado:
  `docs/r2-migration-plan.md`.
- **Pendiente tras R2-A1:** **R2-ACT** (implementado en su propia rama, ver la sección siguiente),
  **R2-B** (`locationId` explícito en inventario, recepciones y ventas; revisar las reglas de
  desactivación) y **R2-C** (transferencias, consultas por ubicación, reconciliación).

**R2-ACT — Activación del inventario por ubicación** (rama `feat/r2-act-stock-location-activation`,
base `main` en `1b54c61`, **implementada y validada, sin commit/push/PR todavía — NO integrada en
`main`**; pendiente de autorización explícita del propietario; migración aplicada **únicamente** en
PostgreSQL 16 descartables, nunca en `pos_db` ni `pos_db_test`). Decisiones aprobadas: D1 (orden por
`productId`), D2 (CHECK `NOT VALID` + triggers diferidos), D3 (contrato de movimientos intacto), D4
(reglas de desactivación de A1 sin cambios; se revisan en R2-B). Detalle y procedimiento operativo:
`docs/r2-migration-plan.md` §5.

- **Migración `20261031000000_activate_stock_by_location`** (una transacción explícita): precondiciones
  con `RAISE EXCEPTION` (MAIN/DEFAULT activos y predeterminados, `stock_balances` vacía, sin stock
  negativo, sin ubicaciones previas en movimientos/líneas); `LOCK TABLE … SHARE ROW EXCLUSIVE`;
  backfill de **un saldo `MAIN/DEFAULT` por producto con `stock_current > 0`** (cantidad idéntica;
  stock 0 = sin fila); conciliación antes del COMMIT (por producto, suma global, conteo de productos y
  movimientos, suma de valorización, ningún histórico con ubicación); función
  `r2_assert_product_stock_matches_balances()` y **5 `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY
  DEFERRED`** (productos: `INSERT`/`UPDATE OF stock_current`; saldos: `INSERT`/`UPDATE`/`DELETE`; en un
  `UPDATE` de saldo se revisan `OLD` y `NEW`); y `CHECK (location_id IS NOT NULL) NOT VALID` sobre
  `inventory_movements`. No toca `products`, costos, valorización, COGS ni movimientos históricos.
- **`StockMovementEngine`:** `locationId` opcional en `StockMovementCommand` (por omisión,
  `MAIN/DEFAULT`; ningún endpoint lo acepta todavía). Cada movimiento: resuelve y bloquea
  Warehouse/Location `FOR SHARE` (409 si alguno está inactivo, también en reversas históricas) → bloquea
  el producto → lee el saldo `FOR UPDATE` → rechaza con 409 si el saldo **de la ubicación** quedaría
  negativo → `INSERT … ON CONFLICT (product_id, location_id) DO UPDATE` → actualiza el consolidado →
  crea el movimiento con ubicación → audita (`locationId` añadido a la lista blanca de metadatos).
  `lockLocationsShared()` es el paso previo público para los llamadores.
- **Ventas:** bloqueo previo de catálogo antes de `lockProductsForSale` (venta directa y conversión de
  cotización); `locationId` en las líneas inventariables (las de servicio, no) y en los EXIT; la
  anulación reingresa a la ubicación del movimiento ORIGINAL (histórico sin ubicación → `MAIN/DEFAULT`).
- **Recepciones (D1):** bloqueo previo de catálogo; `locationId` en cada línea; entradas y anulaciones
  en orden ascendente de `productId` (desempate por id de línea); la anulación retira de la ubicación
  de cada línea (histórica → `MAIN/DEFAULT`). Corrige el deadlock preexistente C4 (línea base: 39 de 80
  recepciones concurrentes en orden inverso respondieron 500 en 2 de 6 ejecuciones; tras el cambio,
  0 fallos en 6 ejecuciones × 80).
- **Contrato público intacto (D3):** ninguna respuesta de movimientos, ventas o recepciones expone
  ubicación; no cambian DTOs, permisos, costos, valorización ni COGS. R2-B y R2-C **no** se implementan.
- **Fixtures E2E:** `test/helpers/stock-fixtures.ts` (`createProductRow`, `deleteProductRows`,
  `deleteProductRow`, `setProductStock`, `setProductLocationBalances`, …) mantiene producto y saldo en una
  misma transacción; 26 suites migradas. Los triggers **no** se desactivan en pruebas.
  `test/warehouses.e2e-spec.ts` ya no afirma "inercia" (describe reescrito). Nueva suite
  `test/stock-location-concurrency.e2e-spec.ts` (concurrencia HTTP/Prisma real) y procedimiento manual
  `test/manual-r2-act/` (datos históricos reales: poblar con el código anterior, migrar y operar).
- **Límites conocidos:** `session_replication_role = replica`, `DISABLE TRIGGER` y `TRUNCATE` eluden los
  triggers (requieren privilegios elevados); el trigger no detecta pérdidas de actualización (las evita
  el `FOR UPDATE` del producto); cualquier `UPDATE` de un movimiento histórico queda rechazado por el
  `CHECK NOT VALID`; el límite de 5 s de las transacciones de Prisma no interrumpe una consulta bloqueada
  por un lock (una venta bloqueada 7 s respondió 500 al liberarse el lock, sin efectos parciales;
  preexistente, sin `lock_timeout` ni reintentos); ante un fallo de la migración Prisma muestra "current
  transaction is aborted" y la causa real está en el log de PostgreSQL.
- **Orden de despliegue:** aplicar la migración **antes** de iniciar el backend R2-ACT (un backend
  anterior contra la base migrada falla cerrado; un backend R2-ACT contra una base sin migrar rechaza
  salidas por falta de saldo). Respaldo `pg_dump` y ensayo sobre un clon antes de aplicar.
- **Validación (sobre PostgreSQL 16.15 descartables):** 143 suites / 4234 pruebas unitarias (+26);
  E2E completa en la base activada: 55 suites / 1862 pruebas, 0 fallos (línea base de `main` en una base
  descartable nueva: 54 suites / 1848 pruebas, 0 fallos); 86 pruebas de scripts + 11 de integración;
  `build` correcto; ESLint sin errores en los archivos de `src` modificados, en `test/helpers/stock-fixtures.ts`,
  `test/stock-location-concurrency.e2e-spec.ts` y los dos specs de `test/manual-r2-act/`, y con **un único error en las
  26 suites E2E modificadas**, preexistente (`no-unnecessary-type-assertion` en `test/sales-cogs.e2e-spec.ts`, ya presente
  en `1b54c61`). Migración: base limpia, base
  con datos históricos reales (conciliada, sin deriva), fallos inyectados (rollback total),
  `migrate resolve --rolled-back` y reaplicación.


**R2-B1b — inventario manual por ubicación** (rama `feat/r2-b1b-manual-inventory-locations`,
base `main` en `0223a97`, **implementada y validada, sin commit/push/PR todavía — NO integrada en `main` ni
desplegada**; sin migraciones nuevas, probada solo en PostgreSQL 16 descartable). Requiere R2-ACT aplicado.

- `locationId` opcional (UUID) en saldo inicial, entrada, salida y ajustes ±; sin él, `MAIN/DEFAULT` (solicitudes
  antiguas idénticas). Validaciones y bloqueos del motor sin cambios (ubicación inexistente 404, almacén/ubicación
  inactivos 409, insuficiencia por ubicación 409, UUID inválido 400). Todas las operaciones son deltas (sin ajustes
  absolutos); el saldo inicial sigue siendo único por producto y se coloca en la ubicación indicada.
- Excepción expresa y aprobada a D3, limitada al módulo de inventario y aditiva: las respuestas de movimientos incluyen
  `location` (`null` en históricos), `GET /inventory/movements` y el kardex por producto aceptan `locationId`, y
  `GET /inventory/products/:productId/stock-by-location` devuelve consolidado + desglose (solo ubicaciones con cantidad
  > 0; instantánea `REPEATABLE READ`; solo lectura; mismos roles que `…/stock`).
- Sin cambios en permisos, reglas de desactivación (D4), costos, valorización ni COGS. **Las ventas y recepciones siguen
  usando `MAIN/DEFAULT`**; no hay transferencias (R2-C) ni selección de ubicación en ventas/recepciones (R2-B posteriores).
- Contrato para Angular: `docs/inventory-locations-api.md`; detalle técnico: `docs/r2-migration-plan.md` §5.9.

**R2-B2 — recepciones de compra por ubicación** (rama `feat/r2-b2-purchase-receipts-locations`,
base `main` en `bf32a79`, **implementada y validada, sin commit/push/PR todavía — NO integrada en `main` ni
desplegada**; sin migraciones nuevas, probada solo en PostgreSQL 16 descartable). Requiere R2-ACT aplicado.

- `locationId` opcional (UUID) **por línea** de `POST /purchase-invoices/:id/receipts`; sin él, `MAIN/DEFAULT`. Una ubicación por línea
  (sin reparto automático; una línea de factura no se repite dentro de una recepción). Se resuelve con `lockLocationsShared()` del motor
  (inexistente 404, almacén/ubicación inactivos 409, UUID inválido 400), se persiste en `PurchaseReceiptLine.locationId` y se usa en el
  ENTRY. Recepciones parciales sucesivas pueden usar ubicaciones distintas, sin cambiar las reglas de cantidad.
- La anulación sigue retirando de la ubicación original de cada línea (histórica NULL → `MAIN/DEFAULT`; saldo insuficiente → 409, sin
  sustituir). Las respuestas de recepción incluyen `location` por línea (`null` en históricas; sin importes; visible para WAREHOUSE).
- Sin cambios en permisos, costos, valorización, contabilidad, facturas, cuentas por pagar, `StockMovementEngine` ni reglas de
  desactivación. **Las ventas siguen usando `MAIN/DEFAULT`** (R2-B3 pendiente); sin transferencias (R2-C).
- Contrato para Angular: `docs/purchase-receipts-locations-api.md`; detalle técnico: `docs/r2-migration-plan.md` §5.10.

**R2-B3 — ventas por ubicación de origen** (rama `feat/r2-b3-sales-locations`,
base `main` en `8cb2a5b`, **implementada y validada, sin commit/push/PR todavía — NO integrada en `main` ni
desplegada**; sin migraciones nuevas, probada solo en PostgreSQL 16 descartable). Requiere R2-ACT aplicado.

- `locationId` opcional (UUID) por ítem de `POST /sales` y `locations` opcional (`[{productId, locationId}]`) en `POST /sales/from-quote/:quoteId`;
  sin ellos, `MAIN/DEFAULT`. Se resuelven y bloquean todas las ubicaciones de la venta con `lockLocationsShared()` antes de los productos, se
  asocian por `productId`, se persisten en `SaleItem.locationId` y se usan en el EXIT. Una ubicación por producto; los servicios no tienen
  ubicación (un `locationId` para un servicio responde 400). El producto sigue sin poder repetirse en una venta (400). En la conversión,
  `locations` solo admite productos inventariables de la cotización, sin repetidos (400); `Quote`/`QuoteItem` no cambian.
- El motor sigue siendo autoritativo (ubicación inexistente 404; ubicación/almacén inactivos o stock insuficiente en la ubicación 409, sin
  sustituir por otra); el 409 de stock nombra producto y ubicación. La anulación reingresa a la ubicación original (histórica NULL →
  `MAIN/DEFAULT`). Las respuestas incluyen `location` por ítem (`null` en servicios e históricos); el impreso no cambia.
- Sin cambios en permisos, precios, IGV, pagos, comprobantes, contabilidad, costos, valorización, COGS, `StockMovementEngine`, recepciones,
  inventario manual ni reglas de desactivación. Transferencias (R2-C) pendientes.
- Contrato para Angular: `docs/sales-locations-api.md`; detalle técnico: `docs/r2-migration-plan.md` §5.11.

**R2-C — transferencias de stock entre ubicaciones** (rama `feat/r2-c-stock-transfers`,
base `main` en `01412e7`, **implementada y validada, sin commit/push/PR todavía — NO integrada en `main` ni
desplegada**; incluye la **migración 35** `20261123011758_add_stock_transfers`, aplicada solo en PostgreSQL 16 descartables, nunca en `pos_db`
ni `pos_db_test`). Requiere R2-ACT aplicado.

- Una transferencia mueve **un producto** entre dos ubicaciones (del mismo almacén o de almacenes distintos) con un EXIT en el origen y un ENTRY en el
  destino, ambos vía `StockMovementEngine` (nuevo origen `TRANSFER`) en **una sola transacción**; `Product.stockCurrent` no cambia y sigue conciliado con
  Σ `StockBalance`. Documento `StockTransfer` **inmutable** (sin anulación ni borrado; la corrección es otra transferencia inversa) enlazado a ambos
  movimientos (`referenceType='StockTransfer'`, `exitMovementId`/`entryMovementId`). No genera valorización, COGS ni asientos contables.
- Origen y destino distintos, existentes y activos (almacén y ubicación), cantidad positiva con ≤ 3 decimales, producto inventariable y activo y saldo
  **propio** suficiente en el origen (409; nunca se completa con otras ubicaciones). Se bloquean ambas ubicaciones juntas antes del producto.
- Idempotencia opcional por usuario (`idempotencyKey`): mismo contenido → la original; contenido distinto → 409; concurrente → una sola (advisory lock +
  índice único). Sin clave no hay deduplicación.
- `POST/GET /api/v1/inventory/transfers` y `GET .../:id`: crean ADMIN/WAREHOUSE; consultan ADMIN/WAREHOUSE/MANAGEMENT. Kardex: campo aditivo `transferId`.
- Único cambio del motor: `TRANSFER` admite ENTRY/EXIT (no es un origen histórico autoritativo). Contrato para Angular: `docs/stock-transfers-api.md`;
  detalle técnico: `docs/r2-migration-plan.md` §5.12.

**R3 — Ampliación del rol PURCHASING a Compras e Importaciones completas** (rama
`feat/r3-purchasing-full-access`, base `main` en `6bac451`, **implementada y validada, sin commit/push/PR
todavía — NO integrada en `main` ni desplegada**; sin migraciones, solo lógica de autorización). Decisión
expresa del propietario; reemplaza las restricciones de R1 que cerraban a `PURCHASING` la confirmación/anulación
de facturas, la recepción, los pagos a proveedores y las importaciones.

- **Cambio:** `PURCHASING` se agrega a los **controladores y a los servicios** (doble capa) de facturas de compra
  (confirmar, anular), recepciones (registrar, anular, vistas `purchase-receiving`), pagos a proveedores
  (leer, registrar, anular), y a los 5 controladores de **Importaciones** (operaciones, embarques, gastos,
  vínculos/atribución y reportes; lectura y escritura). Lecturas auxiliares de solo lectura: `GET /warehouses*`
  y `GET /payment-methods` (solo activos).
- **No cambia:** ninguna validación de negocio, estado, cantidad, saldo, idempotencia, valorización, contabilidad
  ni inventario; la auditoría registra al usuario real; los demás roles conservan exactamente su matriz.
  `PURCHASING` sigue **sin** acceso a usuarios, roles, configuración, contabilidad, ventas, clientes, inventario
  manual, transferencias, activación de proveedores ni administración de almacenes/métodos de pago.
- **Rol activo:** las pruebas usan un usuario cuyo ÚNICO rol (y rol activo) es `PURCHASING`; ADMIN solo prepara
  fixtures que PURCHASING no administra (mapeos contables).
- **Pruebas:** `src/common/purchasing-full-access.matrix.spec.ts` (matriz de `@Roles` real + guardia de
  servicio), `test/purchasing-full-access.e2e-spec.ts` (flujos completos de Compras e Importaciones sin 403,
  validaciones intactas, rutas prohibidas, otros roles) y ajuste de las aserciones de R1 que cerraban estas rutas.
- Contrato y matriz para Angular: `docs/purchasing-full-access-api.md`.

**R4 — Incoterm, compras multimoneda, importación vinculada a compra, países y errores por campo**
(rama `feat/r4-business-enhancements`, base `main` en `9ee9c72`, **implementada y validada, sin integrar ni desplegar**;
**4 migraciones nuevas (36–39)**, aplicadas solo en PostgreSQL 16 descartables, nunca en `pos_db`/`pos_db_test`; requieren R2-ACT (34) y R2-C (35)
aplicadas antes). Contrato para Angular: `docs/r4-business-enhancements-api.md`.

- **Errores:** `kind` (`FORM`/`GENERAL`) y `errors[]` (`field` con índices `lines[0].quantity`, `type` REQUIRED/FORMAT/BUSINESS, `code`) añadidos al cuerpo de error sin
  cambiar `message` ni los códigos HTTP; el pipe global los genera en todos los módulos; las reglas de negocio de Países, Importaciones, Incoterm, Compras multimoneda y
  Pagos usan excepciones estructuradas (`src/common/errors/error-contract.ts`).
- **Incoterm** (`ImportShipment.incoterm/incotermNamedPlace/incotermVersion`): 11 códigos 2020, lugar obligatorio con código, versión 2020 por defecto, `FAS/FOB/CFR/CIF` solo
  `SEA` (también CHECK en base), edición solo en `PLANNED`; sin efectos de stock, costos ni asientos.
- **Países** (`countries`, `CountriesModule`): catálogo compartido (CN, PE, IN + códigos históricos `pendingReview`), FK desde proveedores y operaciones; ADMIN y **PURCHASING**
  registran, solo ADMIN edita/activa/desactiva; nunca se eliminan países usados.
- **Importación↔compra:** `ImportOperation.purchaseInvoiceId` obligatorio en operaciones **nuevas** (la exige el servicio; histórica = `isLegacyUnlinked`), referencia `IMP-AAAA-NNNNNN`
  del servidor (correlativo anual transaccional), proveedor heredado, embarques solo con líneas de la factura `CONFIRMED`, anular una factura se bloquea con importación/embarques activos;
  `GET /import-reports/legacy-operations` (solo lectura). Completar una importación sigue sin generar stock, asientos ni capitalización.
- **Multimoneda de compras:** moneda contable = la de la empresa; `exchangeRate` = moneda de la empresa por 1 unidad de la del documento, manual por documento y congelada al
  confirmar. Columnas contables = moneda de la empresa; `*Original` = moneda del documento. **Pagos política A** (una moneda, facturas de esa moneda), valor en libros proporcional
  con residuo en la asignación que salda, **diferencia de cambio realizada** a `FX_GAIN_REALIZED`/`FX_LOSS_REALIZED` (mapeo de ADMIN; sin él, 409 sin efectos), CxP con saldos por moneda y
  totales en moneda de la empresa. **No** hay revaluación periódica, pagos cruzados ni tasas externas.
- **Pruebas:** `test/r4-business-enhancements.e2e-spec.ts` (33), specs unitarias de contrato de errores, Incoterm, correlativo, aritmética de monedas y países; suites existentes
  adaptadas al modelo nuevo (operaciones históricas por fixture donde se prueba el modelo anterior).
- **Validación (PostgreSQL 16 descartable):** 155 suites / 4499 pruebas unitarias; 86 de scripts; E2E completa en base nueva (ruta A, migraciones 1–39 desde cero): 61 suites / 2028 pruebas, 0 fallos; ruta B (esquema con migraciones 1–35 y datos históricos sintéticos, luego 36–39): sin deriva, facturas/pagos históricos con tasa 1 e importes intactos, países históricos `pendingReview`, operaciones históricas `isLegacyUnlinked`. Las suites E2E de R4/R3/R2 limpian su residuo (`test/helpers/purchasing-cleanup.ts`).

**R5 — Documentos adjuntos de facturas de compra y recepción desde Importaciones**
(rama `feat/r5-purchase-documents-import-receiving`, base `main` en `13bd2c6` con R4 integrado, **implementada y validada,
sin integrar ni desplegar**; **1 migración nueva (40)** `20261125000000_add_purchase_attachments_and_import_receiving`, aditiva,
aplicada solo en PostgreSQL 16 descartables, nunca en `pos_db`/`pos_db_test`). Contrato para Angular:
`docs/r5-purchase-attachments-import-receiving-api.md`.

- **Adjuntos:** `PurchaseInvoiceAttachmentsModule` (`/purchase-invoices/:id/attachments*` y lectura desde
  `/import-operations/:id/documents*`, mismos archivos sin copias). PDF/JPG/PNG de hasta 10 MB validados por su CONTENIDO real
  (firma + estructura; PDF sin JavaScript/Launch), nombres saneados, claves de almacenamiento aleatorias en
  `PURCHASE_DOCUMENTS_DIR` (volumen privado y persistente, nunca público), entrega autenticada con `nosniff` y CSP, 404 idéntico
  para adjuntos ajenos (sin IDOR). Idempotencia por `Idempotency-Key` + sha256; compensación archivo↔fila. `DRAFT`: subir/eliminar;
  `CONFIRMED`: solo complementarios (nunca eliminar); `CANCELLED`: solo lectura. Escribe ADMIN/PURCHASING; lee además MANAGEMENT/
  ACCOUNTANT; WAREHOUSE/SELLER 403. Adjuntar nunca cambia estado ni importes de la factura. Auditoría sin binarios ni nombre de archivo.
- **Recepción desde Importaciones:** `ImportReceivingService` (`GET /import-operations/:id/receiving`, `POST …/shipments/:id/receive`
  y `…/link-receipts`) NO tiene inventario propio: compone en UNA transacción `PurchaseReceiptsService.createInTransaction()` (stock,
  valorización, reclasificación, multimoneda R4), `ImportReceiptLinksService.createInTransaction()` y, con `completeOperation=true`,
  `ImportOperationsService.completeInTransaction()` (todo o nada; exige que no queden pendientes recibibles). Requiere embarque
  `ARRIVED`, operación `IN_PROGRESS` y factura `CONFIRMED`; nunca confirma la factura ni duplica deuda/valorización/asientos ni
  capitaliza gastos. `Idempotency-Key` obligatoria con registro persistente (`ImportReceivingRequest`, hash del contenido, 409 si
  difiere). Orden de locks: operación → embarque → factura → líneas de factura → líneas de embarque → ubicaciones/productos → líneas
  de recepción. Solo ADMIN/PURCHASING escriben (WAREHOUSE registra recepciones en Compras, no desde Importaciones). Los endpoints
  existentes (`complete`, vínculos, recepciones de Compras) no cambian.
- **Validación (PostgreSQL 16 descartable):** specs unitarias nuevas (validador de contenido, servicios) y E2E dedicadas
  `test/r5-purchase-attachments.e2e-spec.ts` (10) y `test/r5-import-receiving.e2e-spec.ts` (15, incl. concurrencia real y rollback);
  regresión dirigida de Compras, recepciones, pagos, importaciones, vínculos, multialmacén, valorización y PURCHASING.

**R6 — Contabilidad general, Nivel 1** (rama `feat/r6-accounting-general`, **implementada y validada; en PR, sin integrar ni desplegar**; 3 migraciones nuevas 41–43 aplicadas solo en PostgreSQL 16 descartables, nunca en `pos_db`/`pos_db_test`). Plan: `docs/r6-accounting-general-plan.md`; contrato: `docs/r6-accounting-general-api.md`.
- Plan de cuentas con clasificación explícita (`normalBalance`, `statementSection`, `cashFlowCategory`, `origin`, `legacyCode`), 18 claves del motor (`INCOME_SUMMARY`/`RETAINED_EARNINGS` nuevas) con registro único y endpoint de estado, importación Excel (preview/confirm), catálogos versionados (incluye `PCGE-2019-L3`, hasta 3 dígitos, instalación explícita; cuentas de movimiento nacen inactivas y sin clasificar), desactivación masiva con vista previa, clasificación obligatoria en cuentas de movimiento nuevas (`NONE` para cuentas de orden; tipo `MEMO` para el elemento 0 y los saldos intermedios 80–85; 88 impuesto a la renta = gasto; 89 = patrimonio; sin elemento 9) y adecuación de códigos legados sin tocar `accountId`.
- Integridad en PostgreSQL: partida doble al COMMIT, líneas selladas, inmutabilidad, periodo/ejercicio cerrado; orden de locks ejercicio → periodo. Verificador histórico de solo lectura (`GET /accounting/integrity/check`).
- Ejercicios (año calendario), saldos iniciales (`OPENING` único, libro continuo), cierre mensual cronológico (diciembre solo con el cierre anual), cierre/reapertura anual atómicos con ciclos (`FiscalYearCloseCycle`).
- Estados financieros de gestión (situación, resultados, flujo por asiento, patrimonio) con Excel; `INCOMPLETE` ante clasificación insuficiente.
- ACCOUNTANT administra el dominio contable de Nivel 1 (no usuarios ni configuración); solo ADMIN reabre ejercicios y desasigna claves centrales. `prisma/seed.ts` ya no sobrescribe cuentas existentes.

**R7 — Contabilidad integrada, Nivel 2** (rama `feat/r7-accounting-integrated`, base `main` en `2307978`; **implementada y validada sobre PostgreSQL 16 descartable, sin commit/push/PR todavía**; **5 migraciones nuevas (44–48)**: `20261202000000_r7_accounting_enum_values`, `20261202000100_r7_accounting_integrated_structure`, `20261203000000_r7_returns_enum_values`, `20261203000100_r7_returns_and_bulk_opening` y `20261204000000_r7_purchase_expense_category_and_payment_term_snapshots`, aditivas, nunca aplicadas a `pos_db`/`pos_db_test`). Plan: `docs/r7-accounting-integrated-plan.md` (decisiones D-01…D-15 aprobadas en su §0); contrato: `docs/r7-accounting-integrated-api.md`.
- **Un solo escritor contable:** `AccountingEngine.postGeneric()` (líneas por `systemKey` o `accountId`, fecha contable explícita) y reversión por `reverseOriginalForSource()`; `PaymentEngine` sigue siendo el único escritor de `Payment` (nuevo `registerCreditApplication()` con métodos de sistema `isSystem`, cuenta financiera y moneda original). 16 claves nuevas del motor sin mapeo sembrado: sin ellas, 409 `ACCOUNTING_MAPPING_MISSING`.
- **Valorización:** FIFO real (capas + consumos), costos adicionales de importación en el promedio, método por producto con candado y corte (D-14), saldos iniciales `LINK_EXISTING`/`POST_NEW` (D-08), ajustes con solicitud/aprobación (D-05), kardex valorizado. **Importaciones:** capitalización efectiva por categoría (política del contador, D-03), idempotente, regularización contra costo de ventas, reversión.
- **Tesorería** (cuentas financieras, libro unificado como vista, fondos de vendedor configurables D-06, extractos CSV/XLSX y conciliación D-13), **anticipos/ajustes de clientes** (IGV configurable D-11), **anticipos/ajustes de proveedores**, cuotas, categorías de gasto, **revaluación cambiaria** con reversión, **activos fijos** (sin tasas sembradas, D-10) y **seis conciliaciones** auxiliar↔mayor integradas al checklist de cierre (D-12). Asientos manuales sobre cuentas de control exigen motivo reforzado (D-07).
- **Cierre de R7:** devolución comercial de productos valorizados (costo original, FIFO por capas), devolución física a proveedores separada de su regularización financiera, carga masiva de saldos iniciales desde Excel concilada con la apertura de R6, modales propios en lugar de diálogos nativos y validación de la ruta de migración 43 → 47 con historia sintética (`test/manual-r7-history/`). Migraciones nuevas: 5 (44–48).
- **Cierre definitivo de R7:** (1) la **categoría de gasto por línea** de factura de compra (`expenseCategoryId`, solo `OPERATING_EXPENSE` con concepto libre; nunca mercadería, activo fijo ni bien de catálogo) define la cuenta del débito del asiento (vía `AccountingEngine.postPurchaseRecognition()`, línea por `accountId` validada: activa, de movimiento, gasto/costo), se revalida al confirmar y se congela con código y nombre; el reporte de gastos usa el nombre congelado y las facturas históricas quedan en «Sin categoría» (vigente: clave `PURCHASE_OPERATING_EXPENSE`). (2) La **condición de pago** (`paymentTermId`) calcula el vencimiento = emisión + días, congela código, nombre y días, sigue a la fecha de emisión con los días congelados, rechaza (409) vencimiento/días contradictorios, condiciones inactivas y vencimientos anteriores a la emisión, y las cuotas existentes deben seguir sumando el total y no vencer antes de la emisión (409 `INSTALLMENTS_INCONSISTENT`). Migración 48: 4 columnas nullable de instantánea.
- **Limitaciones reales:** ventas solo en PEN (cobros en USD con equivalente, D-01); los ajustes de IGV de devoluciones y descuentos son manuales; sin pagos de proveedor cruzados de moneda ni tasas externas; ajuste de IGV de anticipos con comprobante fiscal exige emisión externa (Nivel 3).

**Decisiones funcionales todavía pendientes (NO implementadas; distintas del
requerimiento de propiedad por vendedor, ya cerrado arriba):** crédito
opcional; descuentos por producto;
descuentos en soles o porcentaje; reportes contables
adicionales (flujo de caja, estados financieros); módulo de
importaciones; cualquier cambio futuro que amplíe los permisos
de facturación/escritura de MANAGEMENT (su alcance actual —lectura global,
cero escritura— es la decisión vigente, confirmada en el cierre P6-E4);
**(Fase A2)** si los periodos contables backfilleados a partir de
historial real deberían nacer `CLOSED` en vez de `OPEN` (decisión tomada
por defecto: `OPEN`, ver §11 A2.5 — requiere validación de un contador
antes de cambiarse); política formal de cierre periódico recurrente
(mensual/anual) una vez exista un calendario contable real; **(Fase A3)**
si el Libro Mayor/Balance de comprobación deberían ofrecer una vista
CONSOLIDADA de cuenta padre + hijas además de la vista actual de saldo
directo (decisión provisional vigente: solo saldo directo, nunca
consolidado — ver §11 A3.2; cualquier vista consolidada es una capacidad
nueva a diseñar explícitamente, nunca asumida); **(Fase A5.2a)** el mapeo
contable real de los 7 `AccountingSystemKey` nuevos (ver arriba); recepción
física de compras (`PurchaseReceipt`, A5.2b), pagos a proveedor, reportes de
cuentas por pagar y cualquier capacidad del roadmap de Compras más allá de
la factura misma.

**Riesgos técnicos conocidos:** varias suites E2E dejan residuos en
`products` y `audit_logs`, y el cliente genérico del seed de pruebas no se
conserva al terminar (la suite pasa igualmente dos veces seguidas, pero el
aislamiento global no está completamente resuelto); `CompanySettings.
taxEnabled`/`taxRate` quedan en el último valor que les dejó la suite E2E
anterior (sin aislamiento por archivo) — una suite que necesite un valor
específico debe fijarlo como fixture propio, nunca asumirlo (ver Fase
A5.2a); 11 errores preexistentes en `tsc --noEmit`; el frontend todavía
depende de Caja; no hay CI en GitHub.

Migraciones totales **en `main`: 40 (43 con R6, sin integrar)**; antes de R4/R5: 33 (las 32 anteriores más `20261030000000_add_warehouses_locations_expand`,
R2-A1, integrada vía PR #53; no aplicada en `pos_db` ni en `pos_db_test`). **La rama
`feat/r2-act-stock-location-activation` suma una más (34): `20261031000000_activate_stock_by_location`**,
sin commit y aplicada únicamente en PostgreSQL 16 descartables.

Nota histórica (cifra desactualizada, válida hasta A5.2a): migraciones totales: **22**, las 20 anteriores en `main` (A1 vía PR #31, A2
vía PR #32, A4 vía su propio merge) aplicadas tanto en `pos_db` como en
`pos_db_test`; la migración 21 (A5.1, Proveedores) está en `main` pero
`CLAUDE.md` nunca se actualizó en ese momento (ver nota de arriba); la
migración 22 (A5.2a, ver arriba) aplicada EXCLUSIVAMENTE en `pos_db_test`.
La Fase A3 (reportes contables) no agregó ninguna migración: reutilizó por
completo el esquema de A1/A2. Sin cambios de esquema por el requerimiento de
propiedad por vendedor ni por la Fase A0: ambos son exclusivamente de
autorización/lógica de servicio.

---

## 12. Comandos

```bash
npm run start:dev     # desarrollo con watch
npm run build         # compilar
npm run start:prod    # ejecutar build
npm run lint          # ESLint con --fix (modifica archivos)
npm run lint:check    # ESLint de solo lectura (Fase 12B)
npm run format        # Prettier
npm test              # pruebas unitarias
npm run test:cov      # cobertura
npm run test:e2e      # pruebas e2e
```

Prisma:

```bash
npx prisma migrate dev --name <nombre>   # nueva migración (desarrollo)
npm run prisma:deploy                    # aplicar migraciones existentes
npm run prisma:generate
npm run prisma:studio
npm run db:seed                          # seed de infraestructura
npm run db:seed:demo                     # seed OPCIONAL de demostración (nunca en producción)
```

Base de datos de pruebas (`pos_db_test`, Fase 12B):

```bash
npm run db:test:up
npm run db:test:down:clean   # elimina contenedor + volumen de pos_db_test (solo pruebas)
npm run db:test:reset        # down:clean + up + migrate deploy + seed
```

Ver [README.md](README.md) para la puesta en marcha completa y el detalle de
cada variable de entorno.
