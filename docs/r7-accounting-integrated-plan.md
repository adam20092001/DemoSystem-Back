# R7 — Plan de implementación del Nivel 2: Contabilidad integrada

Estado: **PLAN PARA REVISIÓN. No se ha escrito código, ni migraciones, ni commits.**
Base: backend `main` en `2307978` (R6, PR #63), frontend `main` en `788e982` (PR #1), `pos_db` con 43 migraciones.
Entrega: **una sola entrega integral**, una rama `feat/r7-accounting-integrated` y un PR por repositorio. El orden de §16 es solo de dependencias técnicas internas, no son fases con aprobación independiente.

## 0. Decisiones aprobadas por el propietario (prevalecen sobre el resto del documento)

Aprobadas D-01 a D-15 con estas precisiones y correcciones, que **sustituyen** lo que el resto del documento diga en contrario:

| Código | Resolución definitiva |
|---|---|
| D-01 | Ventas en PEN. Cobros en USD admitidos conservando importe original, moneda, tipo de cambio y equivalente funcional (`Payment.originalAmount/originalCurrencyCode/exchangeRate`). Tipos de cambio históricos inmutables. |
| D-02 | Se mantiene la protección de ventas con comprobante aceptado; sin mecanismos de evasión. Notas de crédito electrónicas = Nivel 3. |
| D-03 | Política configurable por categoría (`CAPITALIZABLE` / `PERIOD_EXPENSE` / `RECOVERABLE_TAX`), sin valores sembrados. |
| D-04 | Valorización **por producto**, conservando la trazabilidad física por almacén/ubicación (R2). FIFO y promedio ponderado. Las transferencias no duplican existencias, no alteran el costo y no generan resultados. |
| D-05 | Almacén **solicita**; contador o usuario autorizado **aprueba**. Se conservan motivo, responsable, fecha, cantidades, valorización y asiento. |
| D-06 | Fondo individual por vendedor y rendición como modalidad **configurable, no obligatoria**; coexiste con cajas compartidas, bancos y cobros directos a cuentas de la empresa. En todas se conserva el usuario que cobró. |
| D-07 | Asientos manuales sobre cuentas de control solo para usuarios autorizados, motivo obligatorio, marca especial (`touchesControlAccount`) y trazabilidad en las conciliaciones. |
| D-08 | **Corregida.** Dos escenarios por documento de saldo inicial (`recognition`): `LINK_EXISTING` (el saldo ya está en un asiento de apertura: se registra el auxiliar, se vincula y se concilia, **sin** nuevo asiento) y `POST_NEW` (aún no reconocido: se registra con asiento y la contrapartida **elegida por el contador**, nunca patrimonio automático). Los asientos sellados no se tocan. |
| D-09 | Asignaciones configuradas por el contador, **todas las claves disponibles en el frontend**; sin cuentas PCGE codificadas ni asignaciones sembradas. |
| D-10 | Método de depreciación, vida útil y valor residual configurables; sin tasas contables o tributarias predeterminadas. |
| D-11 | **No** se asume que todo anticipo esté libre de IGV. `AccountingSettings.advanceTaxMode` (`DEFER_TO_SALE` / `TAX_ON_RECEIPT`) lo configura el contador; sin configurar, el anticipo se bloquea (409). Con `TAX_ON_RECEIPT` se reconoce el IGV al recibir, **exige registrar la referencia del comprobante fiscal** (R7 no lo emite: limitación explícita) y la aplicación no vuelve a reconocer el IGV (revierte `VAT_PAYABLE` contra la cuenta por cobrar). La devolución de un anticipo con IGV se bloquea (requiere nota de crédito, Nivel 3). |
| D-12 | Cierre mensual: muestra diferencias de conciliación y exige revisión. Cierre anual: **bloquea** diferencias materiales o sin explicación (`materialityAmount`); un motivo genérico no sustituye una conciliación (`ControlException` solo por diferencia concreta, con categoría y motivo mínimo, auditada). |
| D-13 | Plantilla estándar CSV/XLSX, vista previa, validaciones y rechazo de importaciones duplicadas (hash). Sin conexión bancaria. |
| D-14 | Cambio de método con fecha de corte, conciliación previa, motivo y autorización; nunca recalcula costos históricos. |
| D-15 | Clasificación configurable por cuenta financiera; las transferencias entre cuentas propias no generan flujos externos. |

**Correcciones técnicas incorporadas:**

1. **Conciliación de Cuentas por pagar:** se conserva la verificación documental existente (`GET /accounts-payable/reconciliation`) y se agrega una conciliación real **auxiliar vs. Libro Mayor** (`GET /accounts-payable/ledger-reconciliation`) que considera cuentas históricas, pagos, anticipos, ajustes, anulaciones y diferencias de cambio.
2. **Aplicación de anticipos:** `PaymentEngine` se extiende con `registerCreditApplication()` y los destinos internos `CUSTOMER_ADVANCE` y `SALES_ADJUSTMENT` (y `SUPPLIER_ADVANCE`/`PURCHASE_ADJUSTMENT` para `SupplierPayment`), mediante métodos de sistema (`PaymentMethod.isSystem`) no seleccionables ni editables. Sigue siendo el **único escritor de `Payment`**; no toca tesorería (sin ingreso de efectivo duplicado); el saldo del anticipo se **deriva** de sus aplicaciones activas, de modo que anular la aplicación lo restituye sin cálculo adicional; transaccional e idempotente (lock `FOR UPDATE` sobre el anticipo y la venta).

---

## 0.1 Alcance efectivamente entregado (cierre de R7)

Este apartado **prevalece** sobre las secciones 1–16 donde difieran: describe lo realmente implementado y validado.

**Entregado (backend + frontend):** tesorería (cuentas, libro unificado, movimientos, extractos CSV/XLSX con conciliación manual asistida, fondos de vendedor), cuentas por cobrar (antigüedad, estado de cuenta, anticipos con política de IGV del contador, ajustes comerciales internos, **devoluciones comerciales de productos valorizados**), cuentas por pagar (condiciones, cuotas, pago inmediato, anticipos, descuentos recibidos, **devoluciones físicas a proveedores** con regularización financiera separada, estado de cuenta y conciliación real contra el Libro Mayor), valorización (FIFO con capas, promedio con costos capitalizados, método con candado y corte, kardex valorizado, saldos iniciales individuales y **carga masiva desde Excel**, ajustes con solicitud y aprobación), capitalización de importaciones (política por categoría, parciales, regularización de lo vendido, reversión), moneda extranjera (tipos de cambio inmutables y revaluación con reversión), activos fijos, seis conciliaciones integradas al cierre y asientos manuales sobre cuentas de control con motivo reforzado.

**Devoluciones comerciales valorizadas.** `RETURN` con `returnToStock`: ENTRY de stock (misma ubicación o la indicada), evento de valorización `SALE_RETURN` al **costo con el que salió** (promedio: costo original proporcional y acumulativo, la última devolución absorbe el residuo exacto; FIFO: restituye las capas realmente consumidas, las últimas primero, registrando cada restitución en `InventoryCostLayerReturn`), asiento `SALES_ADJUSTMENT` (Dr existencias / Cr costo de ventas), y el efecto financiero ya existente (aplicación al saldo de la venta vía `PaymentEngine` o saldo a favor del cliente, devuelto por tesorería con la devolución de anticipos). Si la venta no registró costo, 409 (nunca se inventa). Anular la devolución retira el stock (el motor valida disponibilidad), revierte el evento, restituye capas y revierte el asiento. Sigue bloqueado con comprobante aceptado; no hay notas de crédito electrónicas.

**Devoluciones físicas a proveedores.** `PurchaseReturn` referencia la recepción original, es acumulativa (nunca más de lo recibido), idempotente (`Idempotency-Key`), valida stock por ubicación, retira al costo de la recepción (FIFO exige que la capa de esa recepción conserve la cantidad) y postea Dr `SUPPLIER_RETURNS_CLEARING` / Cr existencias. **No** reduce la deuda ni toca el IGV: la regularización con el proveedor (`settle`) es un paso explícito con el importe que define el usuario, que aplica un crédito interno contra la factura y limpia la cuenta de regularización; el crédito fiscal queda para el contador. Anulable (sin regularizaciones vigentes).

**Carga masiva de saldos iniciales.** Plantilla XLSX, vista previa por fila (SKU, ubicación, cantidad, costo, método, stock sin valorizar, stock en ubicación), resumen de errores, `previewHash` y confirmación atómica (todo o nada); hash del archivo único (sin importaciones duplicadas). Con `LINK_EXISTING` concilia contra lo reconocido en el asiento de apertura de R6 (lo vinculado en conjunto nunca excede lo reconocido, 409 `OPENING_EXCEEDS_RECOGNIZED_BALANCE`) y **no** genera asiento; con `POST_NEW` genera uno con la contrapartida del contador.

**Migraciones nuevas: 5** (44–48): `20261202000000`, `20261202000100`, `20261203000000`, `20261203000100`, `20261204000000` (instantáneas de condición de pago y categoría de gasto). Ninguna aplicada a `pos_db`/`pos_db_test`.

**Compatibilidad histórica (validada).** Con `test/manual-r7-history/`: se genera con los flujos reales una historia R1–R6 (productos con stock y valorizados, ventas contado y crédito con cobro parcial, compras, recepciones, pagos a proveedor, importación con gasto repartido, asientos sellados, apertura, ejercicios y periodos), se carga en una base con las 43 migraciones y se aplican las 4 nuevas: las huellas (conteo + md5 por tabla sobre las columnas históricas) son idénticas en las 62 tablas históricas salvo las 4 filas de métodos de pago de sistema esperadas; sin asientos retroactivos, sin capas, ajustes ni cuentas financieras creadas; los servicios de R7 operan sobre esa historia.

**Limitaciones aceptadas/restantes.** Sin notas de crédito electrónicas productivas; sin integración bancaria externa; sin pagos de moneda cruzada a proveedores; sin cambio masivo del método de valorización; el `PurchasePurpose.IMPORT_COST` y las categorías de gasto se registran y reportan, pero **la categoría de gasto aún no se selecciona por línea de factura de compra** (la cuenta de la categoría no prevalece en el asiento; el reporte agrupa líneas sin categoría como «Sin categoría»); `paymentTermId` de la factura no se asigna desde la pantalla de compras (las cuotas sí se definen en «Pagos, anticipos y gastos»); ajustes de IGV de devoluciones y descuentos son manuales (Nivel 3); políticas contables pendientes del contador (claves, IGV de anticipos, categorías de importación y de activos, flujo de efectivo, contrapartidas).

> Convención de este documento: **[V]** = verificado en el código actual; **[P]** = propuesta de diseño; **[C]** = política que debe validar el contador; **[A]** = decisión que debe aprobar el propietario.

---

## 1. Resumen ejecutivo

R6 dejó una contabilidad general sólida (partida doble garantizada en PostgreSQL, periodos, ejercicios, cierres, saldos iniciales, estados financieros). Lo que existe **antes** de R7 alimenta la contabilidad de forma parcial:

- Ventas, cobros, compras, recepciones, pagos a proveedores y costo de ventas **ya contabilizan** vía `AccountingEngine` [V].
- Hay **cuatro vacíos graves** que impiden que el contador deje de registrar a mano:
  1. **Los gastos de importación nunca llegan al costo del inventario ni a la contabilidad.** `additionalCostsAmount` está fijado en `0` en el calculador de valorización (`inventory-valuation-calculator.ts:87`, comentario "siempre 0 en A6.1") aunque ya existen `ImportExpenseAllocation` y la atribución por recepción (`import-receipt-cost-attribution.ts`) [V].
  2. **FIFO existe solo como valor de enum.** No hay capas de costo ni cálculo FIFO; no existe endpoint ni pantalla para configurar `Product.valuationMethod` (ningún DTO de productos lo expone) [V].
  3. **No hay Tesorería**: solo `PaymentMethod.accountingDestination` (CASH/BANK) que apunta a UNA cuenta de sistema `CASH` y UNA `BANK`. No hay cuentas bancarias, cajas, transferencias, extractos ni conciliación [V].
  4. **No hay activos fijos, gastos operativos propios, anticipos, ajustes comerciales ni diferencias de cambio no realizadas.** `PURCHASE_FIXED_ASSET` solo es una cuenta destino de compra [V].
- Además: las cuentas por cobrar usan `confirmedAt` como referencia de antigüedad (la venta no tiene `dueDate`) [V]; la conciliación existe solo para Cuentas por pagar y Importaciones [V].

R7 propone, sin reconstruir lo que funciona:

| Eje | Resultado |
|---|---|
| Ventas/CxC | Vencimientos, antigüedad real, estado de cuenta del cliente, anticipos de clientes, ajustes comerciales internos (devolución / ajuste), conciliación CxC↔mayor |
| Compras/CxP | Condiciones de pago, cuotas, anticipos a proveedor, ajustes, estado de cuenta, conciliación (ampliar la existente) |
| Inventario | Método de valorización configurable con candado, promedio ponderado + FIFO real (capas), saldos iniciales valorizados, kardex valorizado, ajustes valorizados, devoluciones, conciliación inventario↔mayor |
| Importaciones | **Capitalización efectiva** de costos con política por categoría, regularización cuando parte ya se vendió, resumen de costo y trazabilidad completa |
| Tesorería | Cuentas financieras (banco/caja/fondo por vendedor), movimientos, transferencias, extractos y conciliación bancaria, conectados a los cobros/pagos existentes (sin subsistema paralelo) |
| Multimoneda | Tabla de tipos de cambio, diferencia de cambio realizada (extender) y **no realizada con revaluación y reversión automática** |
| Activos fijos | Registro, depreciación mensual automática, baja/venta, conciliación |
| Gastos | Reutilizar Facturas de compra (propósito `OPERATING_EXPENSE`) con categorías de gasto, pago inmediato y reportes |
| Controles | Centro de conciliaciones (6 controles) con detalle por documento, sin ajustes silenciosos; integrado al checklist de cierre de R6 |

Volumen estimado: ~11 migraciones aditivas (44–54), ~9 módulos/servicios nuevos, ~14 páginas Angular nuevas. Es una entrega grande: la mitigación principal es construir sobre los motores existentes (`AccountingEngine`, `PaymentEngine`, `StockMovementEngine`, `InventoryValuationEngine`) y no crear escritores nuevos.

---

## 2. Matriz de funcionalidades: existente / parcial / pendiente

| # | Capacidad solicitada | Estado | Evidencia / brecha |
|---|---|---|---|
| A1 | Contabilización de venta contado y crédito | **Existe** [V] | `postSaleRecognition`, `postPaymentCollection`; crédito por `Customer.creditEnabled` |
| A2 | Ingreso, descuento, IGV | **Existe** [V] | claves `SALES_REVENUE`, `DISCOUNTS`, `VAT_PAYABLE` |
| A3 | CxC por cliente y documento | **Parcial** | `GET /accounts-receivable` (por venta); falta vista por cliente y estado de cuenta |
| A4 | Cobros parciales/totales | **Existe** [V] | `PaymentEngine` |
| A5 | Vencimiento y antigüedad | **Parcial** | `calculateDaysOutstanding(confirmedAt)`; `Sale` **no tiene** `dueDate`/plazo; sin tramos de antigüedad |
| A6 | Estado de cuenta del cliente | **Pendiente** | no existe |
| A7 | Anticipos de clientes | **Pendiente** | no existe |
| A8 | Anulación revierte stock y contabilidad | **Existe** [V] | regla §6 |
| A9 | Devoluciones / ajustes comerciales internos | **Pendiente** | solo anulación total; sin notas de crédito (por diseño) |
| A10 | Conciliación CxC↔contabilidad | **Pendiente** | no existe |
| A11 | Cotización sin efecto contable/stock | **Existe** [V] | `QuotesService` no invoca motores contables; se agrega prueba de regresión explícita |
| B1 | Contabilización de facturas de proveedor, IGV crédito fiscal | **Existe** [V] | `postPurchaseRecognition`, `creditableTaxAmount` |
| B2 | Mercadería / activo fijo / gasto / consumo | **Existe** [V] | `PurchasePurpose` + 5 claves `PURCHASE_*` (sin mapeo real en `pos_db`) |
| B3 | Contado vs. crédito | **Parcial** | toda factura nace como obligación; no hay "pagada al registrar" |
| B4 | Condiciones de pago, vencimientos, cuotas | **Parcial** | `dueDate`, `paymentTermsDays` en factura [V]; sin cuotas |
| B5 | Pagos parciales a proveedor | **Existe** [V] | `SupplierPayment` + allocations |
| B6 | Anticipos a proveedor | **Pendiente** | |
| B7 | Mercadería en tránsito y reclasificación al recibir | **Existe, sin configurar** [V] | `postPurchaseReceiptReclassification`, `Account.receiptReclassificationTargetAccountId`; requiere decisión del contador |
| B8 | Estado de cuenta / antigüedad de proveedor | **Parcial** | `aging`, `summary` existen [V]; falta estado de cuenta por proveedor con movimientos |
| B9 | Anulaciones y ajustes de compra | **Parcial** | anulación existe; ajustes (descuento posterior, devolución a proveedor) no |
| B10 | Conciliación CxP↔contabilidad | **Existe** [V] | `GET /accounts-payable/reconciliation`; se revisa y se estandariza |
| C1 | Configurar método de valorización desde UI | **Pendiente** | solo columna `Product.valuationMethod`, sin API |
| C2 | Promedio ponderado | **Existe** [V] | `computeWeightedAverage`, ventas con COGS (A6) |
| C3 | FIFO | **Solo enum** [V] | sin capas ni cálculo |
| C4 | Saldos iniciales valorizados | **Pendiente** | inventario inicial físico existe; sin costo |
| C5 | Kardex físico | **Existe** [V] | movimientos/kardex por producto |
| C6 | Kardex valorizado | **Pendiente** | existe `GET /inventory-valuation` (saldo valorizado actual) |
| C7 | COGS automático | **Existe** [V] | `postCogsRecognition` (solo productos con método) |
| C8 | Ajustes ± con tratamiento contable | **Pendiente** | movimientos manuales existen sin valorización ni asiento |
| C9 | Devoluciones de mercadería | **Pendiente** | |
| C10 | Transferencias conservando valorización | **Parcial** | `StockTransfer` no genera valorización ni asiento (decisión R2-C); hay que fijar la regla |
| C11 | Conciliación inventario↔mayor | **Pendiente** | |
| C12 | Productos históricos sin valorización | **Parcial** | quedan "sin método" y se omiten silenciosamente; falta estado explícito |
| D1 | Compra internacional / en tránsito | **Existe** (sin mapeo) | ver B7 |
| D2 | Gastos de importación (registro/distribución) | **Existe** [V] | `ImportExpense`, `ImportExpenseAllocation(Batch)` |
| D3 | Capitalización al costo del inventario | **Pendiente (crítico)** | `additionalCostsAmount = 0` fijo |
| D4 | Contabilización de gastos de importación | **Pendiente** | por diseño B2 nunca genera deuda ni asiento propio |
| D5 | Regularización si ya se vendió | **Pendiente** | |
| D6 | Resumen y trazabilidad de costo total | **Parcial** | `import-reports` (operaciones/embarques/gastos/reconciliación) sin costo unitario final |
| E | Tesorería completa | **Pendiente** | |
| F1 | Pagos USD a facturas USD, TC por documento, FX realizada | **Existe** [V] | R4 (`FX_GAIN/LOSS_REALIZED`) |
| F2 | FX no realizada / revaluación | **Pendiente** | |
| F3 | Reportes de saldos por moneda | **Parcial** | CxP con saldos por moneda (R4) |
| G | Activos fijos | **Pendiente** | |
| H | Gastos operativos | **Parcial** | compra con propósito `OPERATING_EXPENSE` sin categorías, sin pago inmediato, sin reportes |
| I | Conciliaciones/controles | **Parcial** | solo CxP e Importaciones |

---

## 3. Alcance funcional definitivo de R7

**Incluido:** todo lo marcado Pendiente/Parcial de §2, en backend y frontend.

**Alcance acotado explícito (para no desbordar):**
1. **Ventas siguen emitiéndose en la moneda funcional** (PEN). No se introduce venta en USD (ver D-01). Los cobros en USD de una venta en PEN se convierten al TC del día y aplican el equivalente en PEN.
2. **Valorización por producto global**, no por ubicación: una transferencia entre almacenes no cambia el costo (D-04).
3. **Gastos operativos reutilizan Facturas de compra**; no se crea un módulo paralelo de "gastos" con su propia deuda.
4. **Ajustes comerciales internos** (devolución / ajuste de precio) son documentos internos **no tributarios**, con rótulo visible "Documento interno — no es nota de crédito electrónica".
5. **Conciliación bancaria**: importación de extracto en CSV/Excel con plantilla definida y conciliación manual asistida (sugerencias por monto/fecha). Sin conexión a bancos.
6. **Depreciación**: método línea recta y saldo decreciente configurable; sin tasas ni vidas útiles sembradas.

**Fuera de alcance (no se toca):** Nivel 3 tributario, SUNAT real/SIRE productivo/libros electrónicos oficiales, planillas, manufactura, facturación electrónica real, notas de crédito/débito electrónicas, kardex tributario oficial, depreciación tributaria (solo se deja el campo para diferenciarla en el futuro).

---

## 4. Reglas de negocio y tratamiento contable propuesto

> Todo asiento se posta **solo** vía `AccountingEngine` (único escritor). Ninguna cuenta se codifica en servicios: se resuelve por clave de sistema (§5.2) o por cuenta configurada en una entidad (categoría de activo, cuenta financiera, categoría de gasto). Las políticas marcadas [C] quedan configurables con valor por defecto **"no configurado → falla cerrada (409)"**, igual que A5.2a.

### 4.1 Ventas y cuentas por cobrar
- **Reconocimiento (sin cambio):** Dr CxC (total) / Cr Ingresos (base) / Cr IGV por pagar; descuentos con `DISCOUNTS`. Cobros: Dr Caja/Banco / Cr CxC.
- **Vencimiento:** `Sale.paymentTermsDays` y `Sale.dueDate` (nulos = contado o histórico). Se fijan al confirmar con crédito (plazo por cliente `Customer.defaultCreditDays` o indicado en la venta) y quedan congelados. Antigüedad por **días vencidos desde `dueDate`**; histórico sin `dueDate` usa `confirmedAt` marcado como "sin vencimiento definido".
- **Tramos de antigüedad:** No vencido, 1–30, 31–60, 61–90, >90 (configurables en `AccountingSettings`).
- **Estado de cuenta del cliente:** cronológico (ventas, cobros, anulaciones, anticipos aplicados) con saldo corrido; Excel.
- **Anticipos de clientes (`CustomerAdvance`):** recepción: Dr Caja/Banco / Cr `CUSTOMER_ADVANCES` (pasivo). **Aplicación** a una venta: Dr `CUSTOMER_ADVANCES` / Cr CxC; reduce `Sale.balanceDue` mediante un `Payment` de método interno "ADVANCE_APPLICATION" que **no** toca tesorería (ver §5.1). Devolución del anticipo: Dr `CUSTOMER_ADVANCES` / Cr Caja/Banco. Un anticipo nunca se aplica a una venta ajena al cliente. [C] IGV del anticipo: en R7 el anticipo **no** reconoce IGV hasta aplicarse a una venta (la venta ya lo reconoce); tratamiento tributario fino queda para Nivel 3.
- **Ajuste comercial interno (`SalesAdjustment`):** tipos `RETURN` (con retorno físico de stock opcional por línea) y `PRICE_ADJUSTMENT`. Asiento: Dr `SALES_RETURNS` (contraingreso) + Dr `VAT_PAYABLE` / Cr CxC (o genera saldo a favor del cliente si ya cobró → crea `CustomerCredit`/anticipo, no reembolso automático). Si hay retorno físico: ENTRY de stock al costo original (`InventoryValuation` REVERSAL parcial del `SaleItem`) y asiento COGS inverso. **Bloqueado** si la venta tiene comprobante `ACCEPTED` (misma regla A0.3: la corrección fiscal real son notas de crédito, fuera de alcance) — **[A] D-02: ¿permitirlo igualmente como ajuste interno con advertencia?** Recomendación: bloquear.
- **Cotizaciones:** sin cambios; prueba de regresión que verifica cero `AccountingEntry`, cero `InventoryMovement`.

### 4.2 Compras y cuentas por pagar
- **Reconocimiento (sin cambio):** Dr destino (según propósito) + Dr IGV crédito fiscal / Cr CxP. Separación obligación / recepción / pago ya vigente.
- **Contado vs. crédito:** `PurchaseInvoice.paymentMode` = `CREDIT` | `IMMEDIATE`. `IMMEDIATE` al confirmar crea, **en la misma transacción**, un `SupplierPayment` por el total con la cuenta financiera indicada (reutiliza `SupplierPaymentsService`; no hay un asiento nuevo distinto). Falla si falta saldo en la cuenta financiera de caja (no se permiten saldos negativos de caja salvo bancos con sobregiro permitido, ver 4.5).
- **Condiciones de pago:** plantilla `PaymentTerm` (nombre, días, cuotas opcionales). La factura copia snapshot: `dueDate` automático = fecha de emisión + días. Cuotas (`PurchaseInstallment`: n.º, fecha, monto) suman exactamente el total; los pagos se asignan a la cuota más antigua por defecto.
- **Anticipos a proveedor (`SupplierAdvance`):** pago: Dr `SUPPLIER_ADVANCES` (activo) / Cr Caja/Banco; aplicación a factura: Dr CxP / Cr `SUPPLIER_ADVANCES`; devolución del proveedor: Dr Caja/Banco / Cr `SUPPLIER_ADVANCES`.
- **Mercadería en tránsito:** se usa el mecanismo **existente** (cuenta destino de compra configurada como tránsito + `receiptReclassificationTargetAccountId`). R7 añade la clave `MERCHANDISE_IN_TRANSIT` solo como **ayuda de configuración y de reporte** (el contador mapea la cuenta de tránsito; el motor no cambia) y una vista "Mercadería en tránsito" = facturas CONFIRMED con líneas elegibles sin recibir (valor a costo de factura).
- **Ajustes de compra (`PurchaseAdjustment`):** `DISCOUNT_RECEIVED` y `RETURN_TO_SUPPLIER`; reducen CxP y el costo de inventario (si ya recibido, retira stock al costo y revierte valorización). Documento interno.
- **Estado de cuenta de proveedor:** movimientos cronológicos (facturas, pagos, anticipos, ajustes) + saldo por moneda.
- **Conciliación:** se reutiliza `getReconciliation` actual de CxP, ampliada con anticipos y ajustes (ver §9.3).

### 4.3 Inventario y valorización
- **Método:** por **producto**, con valor por defecto empresarial en `AccountingSettings.defaultValuationMethod` (nulo = sin valorización, como hoy). Se agrega pantalla de configuración y acción masiva.
- **Candado de cambio de método [C]:** se permite cambiar solo si el producto tiene **cero movimientos valorizados** o cuando el contador ejecuta un **cambio con corte**: se exige stock físico y el cambio se aplica en la fecha del corte con asiento de regularización **solo si** el costo total recalculado difiere (promedio → FIFO: las capas se inicializan con una sola capa al costo promedio vigente, sin diferencia contable). Cualquier otro intento: 409 `VALUATION_METHOD_LOCKED`. Cambio FIFO → promedio: el costo promedio se toma del valor total de capas / cantidad (sin diferencia).
- **Promedio ponderado (existente):** sin cambios de fórmula (`computeWeightedAverage`).
- **FIFO (nuevo):** `InventoryCostLayer` (producto, cantidad original, restante, costo unitario, fecha, origen). Salidas consumen capas más antiguas primero **dentro de la transacción del movimiento y bajo el lock `Product FOR UPDATE` ya existente** (orden de locks de R2-ACT intacto). Reversión de salida restituye las capas exactas consumidas (`InventoryCostLayerConsumption`, enlace movimiento→capa→cantidad→costo). Costo de venta = suma de capas consumidas (no se promedia). Entradas con costo cero no se aceptan (excepto ajustes explícitos con costo declarado).
- **Saldo inicial valorizado:** documento `InventoryOpeningValuation` por producto (cantidad = stock actual validado, costo unitario informado, fecha de corte). Asiento: Dr Inventario (por cuenta de existencias del producto/categoría) / Cr `OPENING_BALANCE_EQUITY` (o conversión contra el saldo inicial de R6 si el ejercicio ya tiene OPENING — **[C]** decisión de contrapartida). Nunca crea cantidad: solo asigna costo a stock físico existente.
- **Productos históricos sin valorización:** estado explícito `valuationStatus` = `UNVALUED` | `VALUED`. Las ventas de productos `UNVALUED` **siguen funcionando** (costo = ninguno, comportamiento actual) pero la conciliación y el reporte los listan como "inventario sin valorizar" (cantidad y cuántas ventas sin COGS). **Nunca se inventa un costo.** El costo se asigna mediante saldo inicial valorizado (documento auditado).
- **Cuenta de existencias:** hoy la cuenta de inventario del crédito de COGS se resuelve por la cuenta histórica de la compra (`accountId` real) [V]. R7 agrega `Category.inventoryAccountId` (opcional) como fuente para saldos iniciales y ajustes; sin configurar → 409.
- **Kardex valorizado:** por producto y rango: entradas/salidas con cantidad, costo unitario, costo total, saldo cantidad, saldo costo, método. Se calcula desde `InventoryValuation` (+ capas). Excel.
- **Ajustes ±:** el motor de movimientos manuales ya existe. R7 agrega al **ajuste negativo** (merma, pérdida): Dr `INVENTORY_ADJUSTMENT_LOSS` / Cr Inventario (al costo vigente); **ajuste positivo** (sobrante): Dr Inventario (al costo promedio vigente o costo declarado) / Cr `INVENTORY_ADJUSTMENT_GAIN`. Requiere motivo y rol ADMIN/WAREHOUSE+ACCOUNTANT según [A] D-05; el ajuste de un producto `UNVALUED` solo mueve stock físico (sin asiento) y queda marcado.
- **Devoluciones de mercadería:** de cliente → vía `SalesAdjustment.RETURN`; a proveedor → vía `PurchaseAdjustment.RETURN_TO_SUPPLIER`. Ninguna crea un camino de stock paralelo: ambas llaman a `StockMovementEngine`.
- **Transferencias (D-04):** el costo es por producto global, así que una transferencia **no cambia valorización ni genera asiento** (consistente con R2-C). Se documenta y se prueba que `Σ costo` antes = después.
- **Conciliación:** Σ valorización de productos `VALUED` (cantidad × costo) vs. saldo del mayor de las cuentas de existencias (cuentas = las usadas por `InventoryValuation`/categoría), con listas de diferencia.

### 4.4 Importaciones — capitalización efectiva
Principio: **un gasto de importación es un costo "en espera" hasta que se recibe la mercadería; se capitaliza proporcionalmente a lo recibido; lo ya vendido va a costo de ventas; nunca se capitaliza dos veces.**

1. **Registro contable del gasto.** Un gasto de importación referencia una línea de factura de compra (B2, vigente [V]). Esa factura se contabiliza como compra con propósito nuevo `IMPORT_COST` → clave `PURCHASE_IMPORT_COST_CLEARING` (cuenta puente / costos de importación por distribuir). Resultado: Dr clearing + Dr IGV (crédito fiscal si corresponde) / Cr CxP. **La deuda sigue naciendo únicamente en la factura** (se preserva la regla B2: el gasto no crea deuda propia).
2. **Política por categoría [C]** (`ImportExpenseCategoryPolicy`, configurable, sin valor por defecto): `CAPITALIZABLE` (flete, seguro, derechos arancelarios, manipuleo) | `PERIOD_EXPENSE` (almacenaje posterior a la recepción, transporte interno posterior…) | `RECOVERABLE_TAX` (IGV de importación → `VAT_RECEIVABLE`). Una categoría sin política bloquea la finalización del gasto (409 `IMPORT_COST_POLICY_MISSING`).
3. **Capitalización (`ImportCostCapitalization`).** Acción explícita (con vista previa) sobre una operación, que para cada línea de recepción vinculada (`ImportReceiptLink` ACTIVE) calcula, usando la **función pura ya existente** de atribución (`import-receipt-cost-attribution`), el costo adicional por línea de recepción = asignación proporcional a lo recibido. Efectos en **una transacción**:
   - `InventoryValuation` evento nuevo `COST_ADJUSTMENT` (cantidad 0, `additionalCostsAmount` > 0) enlazado a la recepción; recalcula costo unitario promedio / ajusta la capa FIFO de esa recepción.
   - Asiento `IMPORT_CAPITALIZATION`: Dr Inventario (cuenta de la compra de esa línea) / Cr `PURCHASE_IMPORT_COST_CLEARING`.
   - **Parte ya vendida:** si el producto ya salió (stock actual < cantidad recibida de esa línea, o capa FIFO consumida), la porción correspondiente a unidades vendidas va **Dr COGS (`COST_OF_GOODS_SOLD`) / Cr clearing** (regularización), no a inventario. Con FIFO se determina exactamente por capa consumida; con promedio, por la proporción vendida desde la recepción [C] — política: *regularizar contra COGS la parte no disponible*.
   - Gastos categoría `PERIOD_EXPENSE`: Dr gasto del periodo (cuenta por clave `IMPORT_PERIOD_EXPENSE`) / Cr clearing.
4. **Recepciones parciales:** la capitalización se hace por **saldo atribuible**: cada ejecución capitaliza solo el incremento no capitalizado (`capitalizedAmount` acumulado por línea de recepción vs. atribuible hoy). Una nueva recepción parcial o un gasto posterior genera una nueva ejecución por el **diferencial** (idempotente por `(línea de recepción, gasto/asignación, versión)`).
5. **Gastos registrados después de recibir:** se capitalizan por la misma vía; la parte vendida se regulariza contra COGS (punto 3).
6. **Anulación:** anular una recepción con costo capitalizado exige primero revertir la capitalización (reversión del asiento y del ajuste de valorización) — 409 si no. Anular un gasto con capitalización vigente: bloqueado hasta revertir.
7. **Prevención de duplicidad:** índice único `(import_expense_allocation_id, receipt_line_id)` acumulativo + `capitalizedAmount` con CHECK `<= attributable` + `Idempotency-Key` + advisory lock por operación.
8. **Costo unitario final:** reporte por operación/línea: costo de mercadería + costos capitalizados + no recuperables / unidades recibidas; separado en "capitalizado", "regularizado a COGS", "gasto del periodo", "por capitalizar".
9. **Trazabilidad:** operación → compra → gasto → asignación → recepción → movimiento → valorización → asiento, con enlaces navegables (ver §8.4).
10. **Multimoneda:** los gastos y facturas en USD usan el TC congelado de R4; la capitalización trabaja con importes en moneda funcional ya convertidos.

### 4.5 Tesorería
- **Cuenta financiera (`FinancialAccount`):** tipo `BANK` | `CASH` | `PETTY_CASH` | `SELLER_FUND`; moneda; `accountId` (cuenta contable **propia**, una por cuenta financiera; no se comparte entre cuentas para que conciliar sea exacto); `custodianUserId` (fondo del vendedor); `allowOverdraft` (solo BANK).
- **Reutilización de cobros/pagos (clave anti-duplicidad):** `PaymentMethod` pasa a tener `defaultFinancialAccountId`. `Payment` y `SupplierPayment` ganan `financialAccountId` **nullable**: nulo = comportamiento histórico (cuenta de sistema `CASH`/`BANK`); no nulo = el asiento usa la cuenta contable de esa cuenta financiera. **No** se crean movimientos tesoreros duplicados: el libro de tesorería es una **vista unificada** de `Payment` (ingresos), `SupplierPayment` (egresos), `CustomerAdvance`/`SupplierAdvance` y `TreasuryTransaction`.
- **`TreasuryTransaction`** (solo para movimientos sin otro origen): `OPENING_BALANCE`, `TRANSFER` (cuenta→cuenta; mismo documento con dos patas; en monedas distintas con TC y diferencia de cambio), `BANK_FEE`, `BANK_INTEREST_INCOME`, `OTHER_INCOME`, `OTHER_EXPENSE`, `SELLER_REMITTANCE` (rendición del fondo del vendedor al banco/caja principal). Asiento por tipo vía claves `BANK_FEES_EXPENSE`, `BANK_INTEREST_INCOME` y la cuenta de contrapartida elegida (validada por cuenta postable y activa).
- **Trazabilidad por vendedor:** `Payment.createdByUserId` ya identifica al cobrador [V]; R7 agrega que el método/ cuenta financiera `SELLER_FUND` se asigna por usuario: los cobros de un vendedor entran al **fondo de ese vendedor**; la **rendición** (`SELLER_REMITTANCE`) lo traslada al banco/caja. El reporte "Fondo por vendedor" muestra cobrado, rendido y pendiente. [A] D-06.
- **Saldos iniciales:** `OPENING_BALANCE` por cuenta financiera con fecha; debe cuadrar con el saldo inicial contable de R6 (o crea la contrapartida si no hay OPENING, [C]).
- **Estado de cuenta financiero:** movimientos con saldo corrido, por cuenta y rango; Excel.
- **Conciliación bancaria:** `BankStatement` (cuenta, rango, saldo inicial/final, archivo origen con hash para evitar doble carga) + `BankStatementLine` (fecha, descripción, referencia, monto, estado `PENDING`/`MATCHED`/`IGNORED`). Importación CSV/XLSX con plantilla y vista previa; sugerencias automáticas (mismo monto, ±N días, referencia similar) **nunca confirmadas sin acción del usuario**; conciliación 1:1, 1:N y N:1 (`BankReconciliationMatch` enlaza línea de extracto con movimientos de tesorería). Se lista lo no conciliado. Los comisiones/intereses del extracto sin movimiento propio se pueden **registrar desde la línea** (crea el `TreasuryTransaction` correspondiente y lo concilia).
- **Tesorería ↔ contabilidad:** saldo de la cuenta financiera (movimientos) = saldo mayor de su cuenta contable; diferencias listadas.

### 4.6 Multimoneda
- **Tabla `ExchangeRate`** (fecha, par, tipo `BUY`/`SELL`/`AVERAGE`, valor, fuente `MANUAL`/`IMPORTED`, usuario). Sin conexión externa; el TC de una operación se guarda congelado en el documento (como R4) y **nunca se modifica**.
- **Realizada (extender R4):** se reutiliza para cobros de ventas en USD aplicados a deuda USD (si D-01 se aprueba), pagos de anticipos y transferencias entre cuentas de monedas distintas.
- **No realizada — revaluación al cierre (`FxRevaluationRun`):** al cierre de cada periodo (acción explícita del ACCOUNTANT, parte del checklist), por cada **partida monetaria en moneda extranjera abierta** (bancos/cajas USD, CxP USD, anticipos USD, CxC USD si existen), compara saldo en libros (moneda funcional) vs. saldo original × TC de cierre. Diferencia → Dr/Cr `FX_UNREALIZED_LOSS` / `FX_UNREALIZED_GAIN` contra la cuenta de la partida. **Reversión automática** el primer día del periodo siguiente (entrada `REVERSAL` con su propia fecha) para evitar doble reconocimiento cuando la partida se pague. Idempotente por `(periodo, corrida)`; reejecutable solo si la anterior se revierte. Bloqueado en periodo CLOSED. Con vista previa (por partida: saldo original, TC, valor en libros, valor revaluado, diferencia).
- **Reportes:** saldos por moneda (bancos, CxP, CxC, anticipos) con equivalente funcional al TC de cierre.
- **Prohibido:** reescribir TC o importes ya contabilizados; el ajuste vive solo en el asiento de revaluación.

### 4.7 Activos fijos
- **Categoría de activo (`FixedAssetCategory`):** cuenta de activo, cuenta de depreciación acumulada, cuenta de gasto por depreciación (todas `accountId` validadas), método por defecto, vida útil por defecto (sin valores sembrados).
- **Activo (`FixedAsset`):** código, descripción, categoría, costo de adquisición, fecha de adquisición, **fecha de puesta en uso**, vida útil (meses), valor residual, método (`STRAIGHT_LINE` | `DECLINING_BALANCE` con tasa informada), origen (línea de factura de compra con propósito `FIXED_ASSET` o `OPENING`), estado `DRAFT`/`ACTIVE`/`DISPOSED`, `depreciationStartDate`.
- **Alta desde compra:** la compra ya carga el activo en la cuenta `PURCHASE_FIXED_ASSET`. Una pantalla "Compras de activo pendientes de alta" lista las líneas FIXED_ASSET CONFIRMED sin `FixedAsset`; activar **no genera asiento de adquisición** (ya existe); si la cuenta de la compra difiere de la cuenta de la categoría, genera **reclasificación** Dr cuenta categoría / Cr cuenta compra.
- **Depreciación mensual (`DepreciationRun` por periodo):** acción explícita con vista previa; una línea por activo ACTIVE con depreciación del mes (línea recta: (costo − residual)/vida; el último mes absorbe el residuo exacto); no deprecia más allá del valor residual; empieza el mes de `depreciationStartDate`. Asiento: Dr gasto depreciación / Cr depreciación acumulada (agrupado por categoría). Idempotente por `(activo, periodo)`; bloqueada en periodo CLOSED; reversible solo si el periodo está OPEN.
- **Baja / venta (`FixedAssetDisposal`):** depreciar hasta la fecha, retirar costo y depreciación acumulada, diferencia → `FIXED_ASSET_DISPOSAL_GAIN/LOSS`; venta con precio: Dr Caja/Banco/CxC (según se indique).
- **Contable vs. tributario:** el modelo guarda `taxUsefulLifeMonths`/`taxDepreciationRate` **opcionales y sin uso** en R7 (solo reservado para Nivel 3). No se impone ninguna tasa.
- **Conciliación:** Σ costo y Σ depreciación acumulada de activos vs. mayor de sus cuentas por categoría.

### 4.8 Gastos operativos
- **Reutiliza Facturas de compra** (no duplica deuda ni documento): se agrega `ExpenseCategory` (nombre, naturaleza `ADMINISTRATIVE`/`COMMERCIAL`/`FINANCIAL`, `accountId` de gasto) y `PurchaseInvoiceLine.expenseCategoryId` (obligatorio si propósito = `OPERATING_EXPENSE`). Hoy el propósito `OPERATING_EXPENSE` apunta a una sola cuenta (`PURCHASE_OPERATING_EXPENSE`); con categoría, **la cuenta de la categoría prevalece** (la clave queda como respaldo para históricas).
- **Pagado directamente:** `paymentMode=IMMEDIATE` (§4.2) con cuenta financiera → gasto + pago en un acto.
- **Pendiente de pago:** `CREDIT`, con vencimiento y cuotas.
- **Documentos de sustento:** se reutilizan los adjuntos R5 (PDF/JPG/PNG) y tipos de documento de la factura (se amplían: recibo por honorarios, recibo simple, ticket, planilla de movilidad **solo como tipo de documento**, sin lógica tributaria).
- **Gastos financieros:** comisiones bancarias/intereses vienen de tesorería (no de compras), con categoría financiera.
- **Reportes:** gasto por categoría/naturaleza/periodo/proveedor, comparativo mensual, Excel.

### 4.9 Conciliaciones y controles (sin ajustes silenciosos)
Seis controles de **solo lectura**, cada uno con: total del auxiliar, total del mayor, diferencia, y **lista de diferencias con su origen**:

| Control | Auxiliar | Mayor | Origen típico de diferencia que se detecta |
|---|---|---|---|
| CxC | Σ `Sale.balanceDue` (ACTIVE) + anticipos | cuentas `ACCOUNTS_RECEIVABLE` (+ anticipos) | venta sin asiento, asiento manual contra cuenta de control, pago sin asiento, asiento de periodo no contabilizado |
| CxP | Σ saldo de facturas (moneda funcional) | `ACCOUNTS_PAYABLE` | ídem + diferencias de cambio no realizadas pendientes |
| Existencias | Σ cantidad × costo (VALUED) | cuentas de inventario | productos sin valorizar, movimientos sin asiento, asientos manuales |
| Tesorería | Σ movimientos por cuenta financiera | cuenta contable de cada una | pagos sin cuenta financiera (histórico), asientos manuales |
| Activos fijos | Σ costo / Σ depreciación acumulada | cuentas de categoría | meses sin depreciar, altas sin reclasificación |
| Costos de importación | Σ costo atribuible (asignado a recepciones) | Σ capitalizado en inventario + COGS + gasto | por capitalizar, capitalizado de más, regularización pendiente |

**Reglas:** (a) nunca corrigen; (b) cada diferencia enlaza a documento y asiento; (c) los **asientos manuales sobre cuentas de control** (CxC/CxP/inventario/bancos) se marcan `touchesControlAccount` y aparecen como causa explícita [C]/[A] D-07 (permitir con motivo reforzado, recomendado, vs. bloquear); (d) un resultado ≠ 0 sin explicar es **advertencia** en el checklist de cierre mensual y **bloqueo** del cierre anual salvo motivo documentado de ACCOUNTANT/ADMIN.

---

## 5. Modelos y cambios de base de datos

Todo **aditivo**. Ninguna columna existente se elimina ni cambia de tipo; las nuevas columnas en tablas con datos nacen `NULL`/con default seguro y se completan con backfill determinista solo cuando es necesario. Los nuevos CHECK sobre tablas con historia usan `NOT VALID` cuando el histórico pueda no cumplirlos (patrón R2-ACT/R6).

### 5.1 Tablas nuevas
| Grupo | Modelos |
|---|---|
| Ventas/CxC | `CustomerAdvance`, `CustomerAdvanceApplication`, `SalesAdjustment`, `SalesAdjustmentLine` |
| Compras/CxP | `PaymentTerm`, `PurchaseInstallment`, `SupplierAdvance`, `SupplierAdvanceApplication`, `PurchaseAdjustment`, `PurchaseAdjustmentLine`, `ExpenseCategory` |
| Inventario | `InventoryCostLayer`, `InventoryCostLayerConsumption`, `InventoryOpeningValuation` (+ líneas), `InventoryAdjustmentValuation` (si no se reutiliza `InventoryValuation`, ver §5.4) |
| Importaciones | `ImportExpenseCategoryPolicy`, `ImportCostCapitalization`, `ImportCostCapitalizationLine` |
| Tesorería | `FinancialAccount`, `TreasuryTransaction`, `BankStatement`, `BankStatementLine`, `BankReconciliationMatch` |
| Multimoneda | `ExchangeRate`, `FxRevaluationRun`, `FxRevaluationLine` |
| Activos fijos | `FixedAssetCategory`, `FixedAsset`, `DepreciationRun`, `DepreciationLine`, `FixedAssetDisposal` |
| Controles | `ReconciliationSnapshot` (opcional, solo para historial de corridas con diferencias explicadas) |

### 5.2 Nuevas claves del motor (`AccountingSystemKey`) — todas sin mapeo hasta que ADMIN/ACCOUNTANT lo configure
`CUSTOMER_ADVANCES`, `SALES_RETURNS`, `SUPPLIER_ADVANCES`, `PURCHASE_RETURNS_AND_DISCOUNTS`, `PURCHASE_IMPORT_COST_CLEARING`, `IMPORT_PERIOD_EXPENSE`, `MERCHANDISE_IN_TRANSIT` (guía/reporte), `INVENTORY_ADJUSTMENT_LOSS`, `INVENTORY_ADJUSTMENT_GAIN`, `OPENING_BALANCE_INVENTORY`, `BANK_FEES_EXPENSE`, `BANK_INTEREST_INCOME`, `FX_UNREALIZED_GAIN`, `FX_UNREALIZED_LOSS`, `FIXED_ASSET_DISPOSAL_GAIN`, `FIXED_ASSET_DISPOSAL_LOSS`, `CASH_OVER_SHORT` (diferencias de caja).
Las cuentas de **activos fijos, bancos/cajas y gastos por categoría** **no** son claves: se configuran en su propia entidad (categoría / cuenta financiera / categoría de gasto), por ser N cuentas distintas. El registro único de claves de R6 (`system-key-registry.ts`) se extiende y su endpoint de estado las muestra. **Ninguna cuenta se crea ni se mapea automáticamente en `pos_db`.**

### 5.3 Nuevos valores de enum
`AccountingSourceType`: `CUSTOMER_ADVANCE`, `SALES_ADJUSTMENT`, `SUPPLIER_ADVANCE`, `PURCHASE_ADJUSTMENT`, `IMPORT_CAPITALIZATION`, `INVENTORY_ADJUSTMENT`, `INVENTORY_OPENING`, `TREASURY`, `FX_REVALUATION`, `DEPRECIATION`, `FIXED_ASSET_DISPOSAL`.
`PurchasePurpose`: `IMPORT_COST`. `InventoryValuationEventType`: `COST_ADJUSTMENT`. `InventoryValuationSourceType`: `ADJUSTMENT`, `OPENING`, `RETURN`, `IMPORT_COST`.
`PaymentMethodAccountingDestination`: se mantiene; el destino real pasa a `FINANCIAL_ACCOUNT` cuando el método tiene cuenta por defecto.
Cada valor nuevo se agrega en su **propia migración previa** (PostgreSQL no permite usar un enum recién agregado en la misma transacción), como en R6.

### 5.4 Columnas nuevas en tablas existentes
- `Sale`: `dueDate`, `paymentTermsDays` (nullable; backfill: nada — históricas quedan NULL).
- `Customer`: `defaultCreditDays` (nullable).
- `PurchaseInvoice`: `paymentMode` (default `CREDIT` — preserva todo lo histórico), `paymentTermId`.
- `PurchaseInvoiceLine`: `expenseCategoryId`.
- `Payment`, `SupplierPayment`: `financialAccountId` (nullable).
- `PaymentMethod`: `defaultFinancialAccountId`.
- `Product`: `valuationStatus` (derivado en consulta; columna solo si hace falta rendimiento), `valuationMethodLockedAt`.
- `Category`: `inventoryAccountId`.
- `ImportExpense`: `capitalizationPolicy` snapshot (copiada de la política al finalizar).
- `AccountingEntry`: `touchesControlAccount` (boolean, default false; se calcula al postear; sin tocar entradas existentes — se deja `false`).
- `AccountingSettings`: `defaultValuationMethod`, `agingBuckets`.
- `User`: ninguna columna (el fondo del vendedor es `FinancialAccount.custodianUserId`).

### 5.5 Integridad en base de datos
- CHECK `remaining_quantity BETWEEN 0 AND quantity` en capas; unicidad de consumos.
- CHECK `capitalized_amount <= attributable_amount` y único `(allocation, receipt_line)` en capitalización.
- Únicos: `(asset, period)` en depreciación; `(periodo, rev. run activa)`; hash de archivo de extracto por cuenta; `idempotency_key` por usuario en documentos nuevos.
- Los nuevos asientos pasan por los triggers de R6 (partida doble, sellado, periodo/ejercicio cerrado) sin modificar los triggers.
- Orden de locks (se documenta y se prueba): ejercicio → periodo (R6) → documento → almacén/ubicación (R2) → producto `FOR UPDATE` ascendente → capas FIFO del producto → saldo. Las capas FIFO se bloquean **después** del producto, nunca antes (evita nuevos deadlocks).

---

## 6. Migraciones previstas (44–54)

Todas aditivas, probadas en PostgreSQL 16 descartable (base nueva, base con historia sintética y fallo inyectado), **ninguna aplicada a `pos_db`/`pos_db_test` durante el desarrollo**. Orden de aplicación en despliegue: backup → verificador de integridad R6 → `migrate deploy` → verificación.

| N.º | Contenido | Datos |
|---|---|---|
| 44 | Valores de enum (sourceType, system keys, purpose, event type) — solo `ALTER TYPE … ADD VALUE` | ninguno |
| 45 | Tesorería: `FinancialAccount`, `TreasuryTransaction`, extractos/matching, columnas `financialAccountId` en `payments`/`supplier_payments`/`payment_methods` | ninguno; históricos con `NULL` |
| 46 | Ventas/CxC: `dueDate`, `paymentTermsDays`, `defaultCreditDays`, `CustomerAdvance*`, `SalesAdjustment*` | ninguno |
| 47 | Compras/CxP: `PaymentTerm`, `PurchaseInstallment`, `SupplierAdvance*`, `PurchaseAdjustment*`, `paymentMode`, `ExpenseCategory`, `expenseCategoryId` | `paymentMode='CREDIT'` en todas las históricas |
| 48 | Inventario: capas FIFO, `InventoryOpeningValuation`, `Category.inventoryAccountId`, settings de valorización, `valuationMethodLockedAt` | ninguno (sin crear capas todavía) |
| 49 | Importaciones: políticas, capitalización, `capitalizationPolicy` | ninguno |
| 50 | Multimoneda: `ExchangeRate`, `FxRevaluation*` | ninguno |
| 51 | Activos fijos: categorías, activos, depreciación, bajas | ninguno |
| 52 | Controles: `touchesControlAccount`, `ReconciliationSnapshot`, tramos de antigüedad | ninguno |
| 53 | Triggers/CHECK de integridad nuevos (capas, capitalización, depreciación) con `NOT VALID` donde aplique | ninguno |
| 54 | Reservada para ajustes de índices de rendimiento surgidos en pruebas | — |

Backfill: **no se crean capas FIFO, saldos iniciales, activos ni asientos retroactivos**. Cada una es una acción explícita y auditada del contador sobre datos reales.

---

## 7. Servicios, endpoints y contratos

Prefijo `/api/v1`. Todos con DTO + `class-validator`, Swagger completo, errores con el contrato `kind`/`errors[]` de R4 y códigos de negocio estables. Exportaciones `.xlsx` con la infraestructura común. Solo se listan rutas nuevas; las existentes **no cambian de contrato** (los campos nuevos son aditivos).

### 7.1 Ventas/CxC
- `GET /accounts-receivable/aging` (tramos, por cliente) · `GET /accounts-receivable/customers/:id/statement` (+`export.xlsx`) · `GET /accounts-receivable/reconciliation` (+export).
- `GET/POST /customer-advances`, `POST /customer-advances/:id/apply` (`saleId`, `amount`), `POST …/:id/refund`, `POST …/:id/cancel`.
- `GET/POST /sales-adjustments`, `GET /sales-adjustments/:id`, `POST …/:id/confirm`, `POST …/:id/cancel` (borrador → confirmado).
- Ajuste en `POST /sales` / conversión: `dueDate`/`paymentTermsDays` opcionales.

### 7.2 Compras/CxP
- `GET/POST/PATCH /payment-terms`; `PurchaseInvoice` acepta `paymentMode`, `paymentTermId`, `installments[]`, `financialAccountId` (si `IMMEDIATE`).
- `GET/POST /supplier-advances`, `…/:id/apply|refund|cancel`.
- `GET/POST /purchase-adjustments`, `…/confirm|cancel`.
- `GET /accounts-payable/suppliers/:id/statement` (+export) · `GET /purchasing/in-transit` (+export).
- `GET/POST/PATCH /expense-categories`; `GET /expenses/reports/by-category|by-period` (+export).

### 7.3 Inventario
- `GET/PATCH /inventory-valuation/settings` (método por defecto) · `PATCH /products/:id/valuation-method` (con candado, motivo, `effectiveDate`) · `POST /inventory-valuation/methods/bulk` (vista previa + confirmación, patrón R6).
- `GET /inventory-valuation/kardex` (+export) · `GET /inventory-valuation/unvalued` · `GET /inventory-valuation/reconciliation` (+export).
- `POST/GET /inventory-valuation/opening` (vista previa → confirmar) · `POST /inventory/adjustments` extendido con tratamiento contable, motivo y costo declarado (si aplica).

### 7.4 Importaciones
- `GET/PUT /import-expense-policies` (por categoría).
- `GET /import-operations/:id/capitalization/preview` · `POST …/capitalization` (`Idempotency-Key`) · `POST …/capitalization/:cid/reverse`.
- `GET /import-operations/:id/cost-summary` (+export) · `GET /import-operations/:id/traceability`.
- `GET /import-reports/capitalization-reconciliation` (+export).

### 7.5 Tesorería
- `GET/POST/PATCH /treasury/accounts` (+ activar/desactivar) · `GET /treasury/accounts/:id/statement` (+export) · `GET /treasury/ledger` (vista unificada, filtros).
- `POST /treasury/transactions` (tipos §4.5), `POST …/:id/cancel`.
- `POST /treasury/bank-statements/preview` (carga + validación + hash) → `POST /treasury/bank-statements` (confirmar) · `GET …/:id` · `GET …/:id/suggestions` · `POST …/:id/matches` · `DELETE …/matches/:mid` · `POST …/lines/:lid/ignore|register`.
- `GET /treasury/reconciliation` (+export) · `GET /treasury/seller-funds` (+export) · `GET /treasury/currency-balances`.

### 7.6 Multimoneda
- `GET/POST /exchange-rates` (importación Excel de la serie) · `GET /exchange-rates/latest`.
- `GET /accounting/fx-revaluation/preview?periodId=` · `POST /accounting/fx-revaluation` · `POST …/:id/reverse`.

### 7.7 Activos fijos
- `GET/POST/PATCH /fixed-asset-categories` · `GET/POST/PATCH /fixed-assets` · `POST /fixed-assets/:id/activate` · `GET /fixed-assets/pending-purchases`.
- `GET /fixed-assets/depreciation/preview?periodId=` · `POST /fixed-assets/depreciation` · `POST …/:id/reverse`.
- `POST /fixed-assets/:id/dispose` (baja/venta) · `GET /fixed-assets/reports/register|schedule` (+export) · `GET /fixed-assets/reconciliation`.

### 7.8 Controles
- `GET /accounting/controls/summary` (estado de los 6 controles) · `GET /accounting/controls/:control/differences` (detalle paginado + export).
- El `AccountingCloseChecklistService` de R6 incorpora comprobaciones R7 (depreciación del mes, revaluación, conciliación bancaria pendiente, costos de importación por capitalizar, diferencias de control sin explicar).

---

## 8. Cambios en el frontend (Angular, diseño visual actual)

Se mantienen los patrones actuales (páginas standalone, signals, OnPush, `page-header`, `panel`, `data-table`, diálogos `backdrop/dialog`, avisos `notice`, plantillas densas de una línea, Excel con el helper común).

### 8.1 Páginas nuevas (rutas bajo el layout existente)
| Ruta | Contenido |
|---|---|
| `treasury/accounts` | Cuentas financieras (alta/edición, cuenta contable, moneda, custodio), saldos |
| `treasury/ledger` | Libro unificado, filtros, enlace al documento y al asiento |
| `treasury/transactions` | Transferencias, comisiones, ingresos/egresos varios, rendición de vendedor |
| `treasury/bank-reconciliation` | Carga de extracto (vista previa), lista conciliado/pendiente, sugerencias, conciliación manual |
| `treasury/seller-funds` | Cobrado/rendido/pendiente por vendedor |
| `receivables/customer-statement` | Estado de cuenta del cliente (+ antigüedad) |
| `receivables/advances` | Anticipos de clientes y aplicación |
| `sales/adjustments` | Ajustes comerciales internos (rótulo "no es nota de crédito electrónica") |
| `procurement/supplier-statement` | Estado de cuenta de proveedor |
| `procurement/advances`, `procurement/adjustments`, `procurement/payment-terms`, `procurement/in-transit` | |
| `expenses` (+ `expense-categories`) | Registro rápido de gasto (reutiliza el formulario de factura simplificado), reportes |
| `inventory/valuation-settings` | Método por defecto, cambio con candado, asignación masiva |
| `inventory/kardex-valued` | Kardex valorizado por producto |
| `inventory/opening-valuation` | Saldo inicial valorizado (vista previa/confirmar) |
| `inventory/unvalued` | Productos sin valorizar |
| `imports/capitalization` | Políticas por categoría, vista previa, ejecutar, revertir, resumen de costo y trazabilidad |
| `accounting/exchange-rates`, `accounting/fx-revaluation` | |
| `fixed-assets` (registro, categorías, depreciación, bajas, reportes) | |
| `accounting/controls` | Centro de conciliaciones con detalle navegable |

### 8.2 Páginas existentes que se modifican
- `accounts-receivable` (tramos reales, columna vencimiento, enlace a estado de cuenta) · `sales`/`pos` (plazo/vencimiento si crédito; método de pago muestra cuenta financiera) · `payments` (cuenta financiera, anticipo).
- `purchases` (modo de pago, condiciones, cuotas, categoría de gasto por línea, propósito `IMPORT_COST`) · `accounts-payable` (anticipos, cuotas, estado de cuenta) · `purchase-receiving` (indicar costo capitalizado pendiente).
- `inventory` (ajuste con tratamiento contable, estado de valorización por producto) · `inventory-valuation` (método, estado, enlace a kardex).
- `imports` / `import-reports` (costo unitario final, capitalizado/regularizado/por capitalizar).
- `payment-methods` (cuenta financiera por defecto) · `chart-of-accounts` (claves nuevas en el panel de asignaciones; ya genérico por registro) · `accounting-periods` (checklist R7) · `manual-journals` (aviso de cuenta de control).
- Menú lateral: grupos nuevos "Tesorería", "Activos fijos", "Gastos"; roles según §10.

### 8.3 Validaciones y mensajes
Los mensajes vienen del contrato de error por campo de R4 (`errors[]`); el frontend ya los asocia a campos. Mensajes específicos nuevos: periodo cerrado, método de valorización bloqueado, política de importación faltante, cuenta no mapeada (con enlace a configuración), saldo insuficiente de cuenta financiera, anticipo mayor al saldo, extracto duplicado.

### 8.4 Trazabilidad
Cada tabla de documento incluye acciones "Ver asiento" (abre el asiento en el Libro Diario por `periodId`/`journalNumber`) y "Ver documento origen". El componente `traceability-chain` muestra para una importación la cadena operación → compra → gasto → recepción → inventario → asiento.

---

## 9. Integración con R6

1. **Plan de cuentas y claves:** nuevas claves en el registro único; si falta el mapeo el endpoint responde 409 `ACCOUNTING_MAPPING_MISSING` con el nombre de la clave (patrón vigente), nunca 500.
2. **Un solo escritor:** nuevos métodos en `AccountingEngine` (`postCustomerAdvance…`, `postSalesAdjustment`, `postImportCapitalization`, `postTreasuryTransaction`, `postFxRevaluation`, `postDepreciation`, `postFixedAssetDisposal`, `postInventoryAdjustment`, `postInventoryOpening`) que reutilizan `resolvePeriodAndAssignNumber` / `incrementJournalNumber` y el sellado `line_count` de R6. Ningún módulo inserta `AccountingEntry`.
3. **Periodos y ejercicios:** todos los asientos nuevos usan fecha contable explícita o derivada, respetan `CLOSED` (409 `PERIOD_CLOSED`) y el lock ejercicio → periodo. Revaluación y depreciación son parte del **checklist de cierre** (bloqueantes configurables en `AccountingSettings`).
4. **Reversiones:** todos reutilizan `reverseOriginalForSource()` con casos nuevos en su switch de descripciones.
5. **Libros y estados:** como los asientos son normales, aparecen sin cambio en Diario, Mayor, Balance y los cuatro estados. Las claves nuevas llevan clasificación obligatoria (`statementSection`, `cashFlowCategory`) como exige R6; el flujo de efectivo por asiento reconoce los asientos de tesorería (la clasificación de actividad de cada cuenta financiera se configura, [C]).
6. **Integridad:** el verificador histórico `GET /accounting/integrity/check` se amplía con: asiento sin documento origen para los nuevos `sourceType`, documento CONFIRMED sin asiento, capitalización sin asiento, depreciación sin asiento.
7. **Sin cambios a los triggers de R6.**

---

## 10. Permisos y auditoría

| Capacidad | ADMIN | ACCOUNTANT | MANAGEMENT | PURCHASING | SELLER | WAREHOUSE |
|---|---|---|---|---|---|---|
| Tesorería: cuentas, transferencias, conciliación | escribe | escribe | lee | no | no (ve **su** fondo) | no |
| Cobros (existente) a cuenta financiera | sí | no | no | no | sí (a su fondo) | no |
| Anticipos de clientes | sí | lee | lee | no | crea/aplica **a sus clientes/ventas** | no |
| Ajustes comerciales | sí | confirma | lee | no | solicita (borrador) sobre **sus ventas** | no |
| Anticipos/ajustes/cuotas de compra | sí | lee | lee | **escribe** | no | no |
| Valorización: método, apertura, ajustes con asiento | sí | sí | lee | no | no | solicita ajuste (sin asiento hasta aprobación) |
| Capitalización de importaciones | sí | sí | lee | sí (ejecuta) | no | no |
| Tipos de cambio / revaluación | sí | sí | lee | no | no | no |
| Activos fijos | sí | sí | lee | no | no | no |
| Gastos | sí | lee/clasifica | lee | registra | no | no |
| Controles/conciliaciones | lee | lee | lee | lee los de CxP/importación | lee los de **su** CxC | no |

- El alcance **por vendedor** (P1–P6) se mantiene: SELLER solo opera/consulta lo propio (404 indistinguible en recurso único; exclusión en listados). Anticipos, ajustes, estado de cuenta y fondo del vendedor reutilizan las policies existentes de ventas; **no** se crea una policy nueva.
- Doble capa (controller `@Roles` + service `assertCan*`) como en R1/R3. La autorización usa **solo el rol activo**.
- **Auditoría** (actor real): nuevas acciones `TREASURY_*`, `BANK_STATEMENT_*`, `CUSTOMER_ADVANCE_*`, `SALES_ADJUSTMENT_*`, `SUPPLIER_ADVANCE_*`, `PURCHASE_ADJUSTMENT_*`, `VALUATION_METHOD_CHANGED`, `INVENTORY_OPENING_*`, `IMPORT_COST_CAPITALIZED/REVERSED`, `FX_REVALUATION_*`, `DEPRECIATION_*`, `FIXED_ASSET_*`, `EXPENSE_CATEGORY_*`. La lista blanca de metadatos de `AuditService` se amplía; **sin** importes de clientes, números de cuenta bancaria completos ni contenido de extractos (solo IDs, conteos, hashes y montos agregados).
- Datos sensibles: números de cuenta se guardan completos pero la API devuelve enmascarados salvo a ADMIN/ACCOUNTANT.

---

## 11. Compatibilidad con datos históricos

- **Ventas históricas:** `dueDate = NULL` → antigüedad por `confirmedAt` marcada "sin vencimiento"; ninguna reescritura. Tramos se calculan en lectura.
- **Pagos/cobros históricos:** `financialAccountId = NULL` conserva el asiento original contra `CASH`/`BANK`; la conciliación de tesorería los muestra como "sin cuenta financiera" con acción **explícita y auditada** de asignación masiva (que **no** reescribe asientos: solo agrupa el auxiliar; si la cuenta contable difiere de la del asiento, se informa la diferencia y se ofrece un asiento manual de reclasificación, no automático).
- **Compras históricas:** `paymentMode='CREDIT'`; sin cuotas; propósito sin categoría de gasto → cuenta por clave (respaldo).
- **Inventario histórico:** productos sin método quedan `UNVALUED`; productos con método y promedio siguen igual. Productos ya con `FIFO` en BD: hoy ninguno es usable, y se detecta en la migración/verificador; **no** se crean capas hasta que el contador ejecute la apertura valorizada (candado: FIFO sin capas = el producto se trata como `UNVALUED` y se advierte).
- **Importaciones históricas:** operaciones con recepciones ya hechas generan en la conciliación "por capitalizar" (monto atribuible no capitalizado); **no** se capitaliza retroactivamente sin acción explícita con vista previa (y, por periodos cerrados, el asiento usa fecha contable explícita en un periodo OPEN indicado por el contador).
- **Multimoneda:** R4 ya dejó tasa 1 en históricos; no se reinterpreta nada.
- **Datos reales en `pos_db`:** la base local tiene **0 asientos, 0 ejercicios** (verificado en el despliegue de R6). No hay historia contable que migrar; aun así el diseño es correcto frente a una base poblada.
- **Prisma/Frontend:** campos nuevos aditivos y opcionales en respuestas; ningún campo existente cambia.

---

## 12. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Entrega muy grande en un solo PR | Construcción por capas sobre motores existentes; módulos con carpetas propias; migraciones separadas; ensayo con base poblada sintética; revisión por checklist de §14 |
| FIFO con concurrencia (consumo de capas) | Lock del producto ya existente primero; capas con `FOR UPDATE` ordenadas; CHECK de saldo; prueba de carrera real (dos ventas simultáneas del mismo producto) |
| Doble capitalización de costos de importación | Único acumulativo + CHECK + idempotency-key + advisory lock; prueba de doble envío concurrente |
| Cambio de método con historia | Candado + cambio con corte + asiento de regularización solo si hay diferencia |
| Duplicidad tesorería ↔ cobros | Libro **vista** (no tabla paralela); `TreasuryTransaction` solo para movimientos sin otro origen; prueba de "un cobro = una fila de libro = un asiento" |
| Revaluación duplicada o contra periodo cerrado | Idempotencia por periodo, reversión automática propia, bloqueo en CLOSED, vista previa obligatoria |
| Cuentas de control manipuladas con asientos manuales | `touchesControlAccount` + conciliación + política D-07 |
| Políticas contables sin validar | Todas configurables y por defecto **falla cerrada**; nada se siembra en `pos_db` |
| Conciliación bancaria con extractos de formatos distintos | Plantilla única + vista previa + hash + rechazo de filas inválidas con motivo; sin ingestión automática |
| Rendimiento (kardex valorizado, controles) | Agregación en base de datos, `REPEATABLE READ` de solo lectura (patrón A3), índices en migración 54 |
| Regresión sobre R1–R6 | Suites de regresión dirigidas (§13); contratos aditivos |
| Operación: migraciones largas | Todas aditivas sin reescritura de tablas grandes; sin `NOT NULL` con backfill pesado |
| Pruebas masivas innecesarias | Estrategia focalizada de §13 |
| Capacidad del equipo para validar contablemente | Lista de decisiones §15 con valor recomendado y fallo cerrado |

---

## 13. Pruebas indispensables (focalizadas, base PostgreSQL 16 descartable)

**Unitarias (puras):**
1. Aritmética: cálculo FIFO por capas (consumo parcial, múltiples capas, residuo exacto), promedio tras costo adicional, distribución y capitalización por recepción parcial, depreciación (línea recta con residuo en el último mes, saldo decreciente, tope en valor residual), revaluación (por partida, redondeo HALF_UP), cuotas que suman el total.
2. Antigüedad por tramos y estado de cuenta (saldo corrido).
3. Políticas: candado de método de valorización.

**E2E (Postgres real):**
1. **Partida doble y asientos** de cada tipo nuevo (cuadre, cuentas correctas, `sourceType`/`sourceId`, fecha contable, periodo CLOSED → 409, mapeo ausente → 409).
2. **Valorización y COGS:** venta FIFO consume capas más antiguas; anulación restituye las mismas capas; promedio no cambia por transferencia; carrera de dos ventas.
3. **Capitalización de importaciones:** recepción parcial + gasto posterior + parte vendida (regularización a COGS), idempotencia (doble envío concurrente), reversión, bloqueo de anular recepción con costo capitalizado, conciliación = 0.
4. **Tesorería:** cobro y pago generan una sola fila de libro y un solo asiento; transferencia entre monedas; fondo de vendedor y rendición; extracto: doble carga rechazada, conciliación 1:N, línea → registrar comisión; conciliación tesorería↔mayor.
5. **Anticipos:** recepción, aplicación parcial/total, aplicación a venta ajena rechazada, devolución; cotización sin efectos (regresión).
6. **Multimoneda:** revaluación + reversión automática; pago posterior sin doble diferencia; periodo cerrado bloquea; tasa histórica inmutable.
7. **Activos fijos:** alta desde compra, 12 meses de depreciación, baja con ganancia/pérdida, reconciliación.
8. **Controles:** cada conciliación detecta una diferencia provocada (asiento manual sobre cuenta de control, producto sin valorizar, depreciación omitida) y enlaza al origen.
9. **Permisos críticos:** matriz de §10 (incluyendo SELLER solo lo propio, PURCHASING sin acceso a tesorería, MANAGEMENT sin escritura), con la matriz de `@Roles` real como en `purchasing-full-access.matrix.spec.ts`.
10. **Migraciones:** base nueva (1→54), base con historia sintética (1→43 con datos, luego 44→54, sin deriva `prisma migrate diff`), fallo inyectado (rollback total).
11. **Integridad R6 intacta:** triggers siguen rechazando asientos descuadrados; verificador ampliado en 0.

**Regresión dirigida (no suite completa):** ventas/pagos/anulación, compras/recepciones/pagos a proveedor, importaciones (R4/R5), valorización/COGS (A6), contabilidad R6 (cierres, estados) y SIRE DEMO solo si se tocan sus consultas. Una ejecución completa final **única**, justificada por el tamaño de la entrega, en base descartable; no repeticiones sucesivas salvo fallo.

**Frontend:** `ng build` sin errores, pruebas unitarias de utilidades puras (importes, tramos, extracto) y comprobación HTTP de rutas; **sin automatización de navegador**.

---

## 14. Criterios de aceptación

1. Todo documento comercial/logístico/financiero listado en §3 genera sus asientos por `AccountingEngine`, cuadrados, en el periodo correcto, reversibles y visibles en Diario/Mayor/Balance/estados.
2. Los costos de importación **capitalizables** modifican efectivamente el costo del inventario y del COGS de lo vendido, **una sola vez**, y el resumen de importación cuadra con inventario + COGS + gasto del periodo + por capitalizar.
3. FIFO y promedio producen costos correctos y no existen inconsistencias silenciosas: la conciliación de existencias = 0 diferencia **o** cada diferencia tiene origen y documento.
4. Ninguna cuenta contable está codificada en servicios; sin mapeo = 409 explícito, nunca 500.
5. Un cobro/pago aparece **una sola vez** en tesorería y en contabilidad; los saldos de tesorería concilian con el mayor.
6. La revaluación cambiaria no altera TC ni importes originales y se revierte automáticamente.
7. Depreciación mensual idempotente; conciliación de activos = 0.
8. Estado de cuenta de cliente y proveedor cuadran con sus auxiliares.
9. Cotizaciones siguen sin efecto contable ni de stock.
10. Datos históricos intactos (migraciones 1–43 sin modificar; `pos_db` sin pérdida; ninguna reescritura retroactiva).
11. Permisos §10 verificados; auditoría con actor real y sin datos sensibles.
12. Todo uso operativo disponible en la interfaz Angular (nada solo por Swagger).
13. `lint:check`, `build` (ambos repos), pruebas focalizadas y regresión dirigida correctas; verificador de integridad R6 ampliado en 0.

---

## 15. Decisiones que requieren su aprobación o validación del contador

| ID | Decisión | Recomendación |
|---|---|---|
| D-01 [A] | ¿Ventas en USD? | **No en R7**: ventas en PEN; cobros en USD convertidos al TC del día |
| D-02 [A] | Ajuste comercial sobre venta con comprobante `ACCEPTED` | Bloquear (consistente con A0.3); notas de crédito reales fuera de alcance |
| D-03 [C] | Política de capitalización por categoría (flete, seguro, arancel, manipuleo, almacenaje, transporte interno) y destino del IGV de importación | Valor propuesto en la pantalla como **sugerencia no aplicada**; el contador decide |
| D-04 [A] | Valorización global por producto (no por almacén) | Sí; transferencias sin efecto contable |
| D-05 [A] | Quién aprueba ajustes de inventario con asiento | WAREHOUSE solicita, ACCOUNTANT/ADMIN aprueba |
| D-06 [A] | Fondo por vendedor y rendición | Sí (usa el trazabilidad por usuario ya existente) |
| D-07 [C][A] | Asientos manuales sobre cuentas de control (CxC, CxP, inventario, bancos) | Permitir con motivo reforzado y marca visible en conciliación |
| D-08 [C] | Contrapartida del saldo inicial de inventario y de tesorería cuando ya existe OPENING de R6 | Contra cuenta de saldos iniciales de patrimonio vía clave dedicada |
| D-09 [C] | Cuentas PCGE de todas las claves nuevas (§5.2), tránsito vs. destino final de compras (pendiente desde A5.2a) y cuentas por categoría de activo/gasto | Configuración por el contador antes de operar; no se siembra nada |
| D-10 [C] | Método de depreciación, vidas útiles y valor residual por categoría | Sin valores por defecto |
| D-11 [C] | Tratamiento del IGV en anticipos | Sin IGV en el anticipo (Nivel 3 lo afina) |
| D-12 [A] | Cierre anual bloqueado si hay diferencias de control sin explicar | Sí (advertencia en cierre mensual) |
| D-13 [A] | Formato de extracto bancario | Plantilla CSV/XLSX única definida en el contrato; sin conexión a bancos |
| D-14 [A] | Cambio de método con corte de fecha y regularización | Permitido solo con stock conciliado y motivo; de lo contrario bloqueado |
| D-15 [C] | Clasificación de actividad (flujo de efectivo) de las cuentas financieras e intereses | Configurable por cuenta financiera, sin valor por defecto (X3 de R6) |

---

## 16. Orden lógico de implementación (una sola entrega)

Dependencias técnicas internas; todo se integra en la misma rama y PR.

1. **Cimientos:** migraciones 44 (enums) y registro de claves nuevas; ampliación del contrato de errores; checklist y verificador extensibles.
2. **Tesorería base** (45): cuentas financieras, enlace de métodos/pagos, libro unificado, transferencias, saldos iniciales (todo lo demás cobra/paga a través de esto).
3. **Ventas/CxC** (46): vencimientos, antigüedad, estado de cuenta, anticipos, ajustes comerciales.
4. **Compras/CxP/Gastos** (47): condiciones, cuotas, modo inmediato, anticipos, ajustes, categorías de gasto, vistas de tránsito y estado de cuenta.
5. **Inventario/valorización** (48): configuración y candado, capas FIFO, apertura valorizada, kardex valorizado, ajustes con asiento.
6. **Importaciones** (49): políticas, capitalización, regularización, resumen y trazabilidad (depende de 5 y 4).
7. **Multimoneda** (50): tipos de cambio y revaluación (depende de 2, 3, 4).
8. **Activos fijos** (51): depende de compras (4) y de tesorería para ventas/bajas.
9. **Conciliación bancaria** (extractos y matching; sobre 2).
10. **Controles** (52–53): seis conciliaciones, `touchesControlAccount`, ampliación del verificador y del checklist de cierre.
11. **Frontend** en paralelo por módulo a medida que cada contrato queda estable; menú, permisos y trazabilidad al final.
12. **Documentación:** `docs/r7-accounting-integrated-api.md`, `CLAUDE.md` §11, README; ensayo de migración en base poblada sintética; validación final focalizada; PR por repositorio.

---

### Anexo — comprobaciones de código realizadas para este plan
- `prisma/schema.prisma` (modelos, enums `AccountingSystemKey`, `AccountingSourceType`, `InventoryValuationMethod`, `ImportExpense*`, `Sale`, `Customer`, `PurchaseInvoice`, `SupplierPayment`, `PaymentMethod`, `Account`).
- `src/accounting/accounting.engine.ts` (métodos de posteo existentes), `src/inventory-valuation/*` (calculador con `additionalCostsAmount = 0`; sin lógica FIFO), `src/import-operations/*` (atribución de costo sin efecto contable/valorización), `src/payments/accounts-receivable.service.ts` (antigüedad por `confirmedAt`), `src/supplier-payments/accounts-payable.controller.ts` (conciliación, antigüedad y resumen existentes), `src/quotes/*` (sin motores contables), y las páginas/rutas actuales del frontend.
- **No verificado a fondo** (se confirmará al iniciar la implementación): detalle del cálculo de `getReconciliation` de CxP, y el tratamiento exacto del método `ADVANCE_APPLICATION` frente a `PaymentEngine` (se resolverá reutilizando `register()` con un método interno sin cuenta financiera).
