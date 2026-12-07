# Cuentas por cobrar a fecha de corte e importación de importes: cambios de API para el frontend

Corrige BUG-01 (antigüedad y estado de cuenta), BUG-02 (importes en saldos iniciales y extractos bancarios) y BUG-05 (acceso del contador a esos dos reportes). Rama backend: `fix/receivables-asof-and-opening-amounts`. Sin migraciones. Rutas y métodos no cambian; el único cambio de acceso es el de la sección 1.1. Prefijo `/api/v1`.

**Despliegue:** backend y frontend deben publicarse juntos. El frontend actual no muestra el tramo `NO_DUE_DATE`, así que sus columnas de tramos no sumarían el total.

## 1. Qué debe cambiar en el frontend

| # | Archivo (`frontend/src/app/…`) | Cambio | ¿Obligatorio? |
|---|---|---|---|
| 1 | `features/integrated/receivables.page.ts`, tabla de totales | Agregar la columna «Sin vencimiento definido» con `totals.NO_DUE_DATE` | Sí |
| 2 | Mismo archivo, filas de antigüedad | `dueDate = null` → «Sin vencimiento definido»; `daysPastDue = null` → «—» (nunca `0`) | Sí |
| 3 | Mismo archivo, columna «Tramo» | Mostrar etiquetas en español (tabla de la sección 2.3), no el código | Sí |
| 4 | Mismo archivo, texto de ayuda del panel | Quitar «sin vencimiento definido se usa la fecha de la venta». Sugerido: «Saldo pendiente al cierre de la fecha elegida. Los días vencidos se cuentan desde el vencimiento; las ventas sin vencimiento definido no se consideran vencidas.» | Sí |
| 5 | `features/integrated/treasury.page.ts`, ayuda de extractos | Sugerido: «Plantilla CSV (separado por comas) o XLSX con columnas fecha, descripcion, referencia, monto (abonos +, cargos −). Use punto decimal y no use separadores de miles: 1500.50 o -25.40.» | Sí |
| 6 | `features/accounting/fiscal-years.page.html`, errores de apertura | Ya muestra fila, campo y mensaje (el mensaje incluye celda, valor y motivo). Opcional: columnas «Celda» (`cell`) y «Valor» (`received`) y renombrar «Campo» a «Columna» | No |
| 7 | `features/accounting/accounting.model.ts` | `ImportRowError`: agregar `cell?: string; received?: string` | Solo si se hace el 6 |
| 8 | Estado de cuenta del cliente | Opcional: filtros «Desde» y «Hasta» (`from`, `to`) | No |

No necesitan cambios: el diálogo «Aplicar anticipo» (usa `rows[].saleId/number/customer/balanceDue`) y la acción «Definir vencimiento».

### 1.1 Acceso a antigüedad y estado de cuenta (BUG-05)

| Rol activo | `GET /receivables/aging` y `…/customers/:id/statement` |
|---|---|
| `ADMIN`, `MANAGEMENT` | Todas las ventas (sin cambios) |
| `ACCOUNTANT` | Todas las ventas (**nuevo**: antes recibía la antigüedad vacía y 404 en el estado de cuenta) |
| `SELLER` | Solo sus ventas; en anticipos, solo los que registró (sin cambios) |
| `PURCHASING`, `WAREHOUSE` | 403 (sin cambios) |

Es un cambio de **lectura** limitado a estos dos reportes. Los permisos de escritura no cambian: con rol `ACCOUNTANT`, «Aplicar anticipo», crear un ajuste comercial y «Definir vencimiento» siguen respondiendo 404 «Venta no encontrada» (BUG-06 en `known-defects.md`). Como ahora el contador ve filas en la antigüedad, conviene ocultarle la acción «Definir vencimiento» mientras BUG-06 siga abierto.

## 2. `GET /receivables/aging`

Parámetros opcionales: `asOf` (`YYYY-MM-DD`; ausente o vacío = hoy en Lima) y `customerId`.

### 2.1 Significado

- `asOf` es **inclusivo**: entran todos los hechos hasta las 23:59:59.999 de ese día en America/Lima.
- `rows[].balanceDue` es el saldo **a esa fecha**, no el actual. Mismo nombre de campo.
- Aparecen las ventas confirmadas hasta el corte, no anuladas a esa fecha y con saldo mayor que cero. Una venta que hoy está pagada o anulada puede aparecer en un corte anterior.
- Una fecha futura se acepta: saldos de hoy con los días de atraso proyectados.

### 2.2 Respuesta

```json
{
  "asOf": "2025-05-15",
  "rows": [
    {
      "saleId": "8b1c…",
      "number": "NV-000001",
      "customerId": "4a2f…",
      "customer": "Cliente demo",
      "dueDate": null,
      "hasDefinedDueDate": false,
      "daysPastDue": null,
      "bucket": "NO_DUE_DATE",
      "balanceDue": "800.00"
    },
    {
      "saleId": "c07e…",
      "number": "NV-000002",
      "customerId": "4a2f…",
      "customer": "Cliente demo",
      "dueDate": "2025-03-31",
      "hasDefinedDueDate": true,
      "daysPastDue": 45,
      "bucket": "D31_60",
      "balanceDue": "850.00"
    }
  ],
  "totals": {
    "NOT_DUE": "0.00",
    "D1_30": "0.00",
    "D31_60": "850.00",
    "D61_90": "0.00",
    "D90_PLUS": "0.00",
    "NO_DUE_DATE": "800.00"
  },
  "total": "1650.00"
}
```

Corte sin deuda: `rows: []`, todos los tramos en `"0.00"` y `total: "0.00"`.

| Campo | Antes | Ahora |
|---|---|---|
| `rows[].dueDate` | `string` (usaba la fecha de venta si no había vencimiento) | `string \| null` |
| `rows[].daysPastDue` | `number` | `number \| null` |
| `rows[].bucket` | 5 valores | 6 valores |
| `totals.NO_DUE_DATE` | no existía | siempre presente |

Tipo sugerido:

```ts
type AgingBucket = 'NOT_DUE' | 'D1_30' | 'D31_60' | 'D61_90' | 'D90_PLUS' | 'NO_DUE_DATE';
```

### 2.3 Etiquetas

| Código | Etiqueta |
|---|---|
| `NOT_DUE` | No vencido |
| `D1_30` | 1–30 |
| `D31_60` | 31–60 |
| `D61_90` | 61–90 |
| `D90_PLUS` | Más de 90 |
| `NO_DUE_DATE` | Sin vencimiento definido |

Los importes son cadenas con 2 decimales. `total` = suma de `rows` = suma de `totals`.

### 2.4 Errores

`asOf` con formato o calendario inválido (`2025-02-30`) → **400** (antes respondía 200 con datos sin sentido):

```json
{
  "statusCode": 400,
  "message": "asOf debe ser una fecha YYYY-MM-DD válida",
  "error": "Bad Request",
  "timestamp": "2026-12-07T15:00:00.000Z",
  "path": "/api/v1/receivables/aging?asOf=2025-02-30",
  "kind": "GENERAL"
}
```

## 3. `GET /receivables/customers/:customerId/statement`

Parámetros opcionales `from` y `to` (`YYYY-MM-DD`, inclusivos, America/Lima). Sin `from`: desde el inicio. Sin `to`: hoy.

```json
{
  "customer": { "id": "4a2f…", "name": "Cliente demo" },
  "from": "2025-03-05",
  "to": "2025-04-30",
  "openingBalance": "2600.00",
  "lines": [
    { "date": "2025-03-10", "kind": "COBRO", "reference": "NV-000001", "debit": "0.00", "credit": "100.00", "balance": "2500.00" },
    { "date": "2025-03-15", "kind": "ANTICIPO APLICADO", "reference": "NV-000002", "debit": "0.00", "credit": "150.00", "balance": "2350.00" }
  ],
  "closingBalance": "1550.00",
  "advanceBalance": "350.00"
}
```

(`lines` abreviado en el ejemplo.)

- Campos nuevos: `from` (`string | null`) y `to` (`string`).
- `openingBalance + Σ(debit − credit) = closingBalance`, y `closingBalance` es el saldo al cierre de `to` (antes era siempre el actual).
- `advanceBalance`: anticipos disponibles al cierre de `to`.
- `lines[].date` es el día en Lima (antes UTC).
- `kind`: `VENTA`, `COBRO`, `ANTICIPO APLICADO`, `AJUSTE COMERCIAL`, `ANULACIÓN DE COBRO`, `ANULACIÓN DE VENTA` (sin cambios).
- **400**: fecha inválida, o `from` posterior a `to` (`"from no puede ser posterior a to"`).

## 4. `PATCH /receivables/sales/:saleId/due-date`

Mismo contrato. Cambia el cálculo: el plazo en días y la validación «no anterior a la venta» usan el día de la venta en Lima. Antes, una venta hecha después de las 19:00 vencía un día más tarde.

## 5. Saldos iniciales: `POST /accounting/opening-balances/preview`

### 5.1 Reglas de las columnas Debe y Haber

| Celda | Resultado |
|---|---|
| Numérica | Se usa el valor guardado, no su formato visual (1.5 mostrado como `1,50` = 1.50) |
| Texto `1500` o `1500.50` | Válido |
| Texto con coma, separador de miles, espacios internos o símbolo (`1,50`, `1,500.00`, `1 500`, `S/ 10`) | Error |
| Más de 2 decimales | Error (no se redondea) |
| Negativo | Error |
| Mayor que 999999999999.99 | Error |
| Fórmula, error de Excel, fecha, VERDADERO/FALSO | Error |
| Vacía | 0.00 |

### 5.2 Vista previa con errores (HTTP 200)

```json
{
  "valid": false,
  "batchId": null,
  "expiresAt": null,
  "ledgerStartDate": "2026-01-01",
  "openingDate": "2025-12-31",
  "totalDebit": "10.00",
  "totalCredit": "10.00",
  "rows": [
    { "accountId": "…", "accountCode": "101", "accountName": "Caja", "debit": "10.00", "credit": "0.00" }
  ],
  "errors": [
    {
      "row": 4,
      "field": "Debe",
      "code": "INVALID_AMOUNT",
      "message": "Celda B4 (Debe), valor \"1,50\": No use comas: el separador decimal es el punto y no se admiten separadores de miles",
      "cell": "B4",
      "received": "1,50"
    }
  ]
}
```

- Campos nuevos en `errors[]`, ambos opcionales: `cell` y `received` (recortado a 60 caracteres). Los errores del archivo completo (`row: 0`, p. ej. `UNBALANCED`) no los traen.
- Una fila puede producir varios errores (p. ej. Debe y Haber).
- Con `valid: false` no hay `batchId`: **no mostrar el botón de contabilizar** (la pantalla actual ya lo hace).
- Los totales solo suman filas válidas; pueden cuadrar aunque el archivo tenga errores.

| `code` | `field` |
|---|---|
| `INVALID_AMOUNT`, `AMOUNT_OUT_OF_RANGE`, `FORMULA_NOT_ALLOWED`, `CELL_ERROR` (nuevos los tres últimos) | `Debe` / `Haber` |
| `ONE_SIDE_REQUIRED` | `Debe` |
| `REQUIRED`, `ACCOUNT_NOT_FOUND`, `DUPLICATE_ACCOUNT`, `ACCOUNT_NOT_POSTABLE`, `RESULT_ACCOUNT_NOT_ALLOWED` | `Código de cuenta` |
| `TOO_FEW_ROWS`, `UNBALANCED` | `file` |

Cambio de comportamiento: una fórmula en una fila ya no produce un 400 general; llega como error de fila.

### 5.3 Confirmación

`POST /accounting/opening-balances/confirm` rechaza las vistas previas creadas antes de esta corrección:

```json
{
  "statusCode": 409,
  "message": "La vista previa se generó con una versión anterior del lector de importes; vuelva a generarla.",
  "error": "Conflict",
  "timestamp": "2026-12-07T15:00:00.000Z",
  "path": "/api/v1/accounting/opening-balances/confirm",
  "code": "IMPORT_BATCH_EXPIRED",
  "kind": "GENERAL"
}
```

La plantilla (`GET …/opening-balances/template`) trae las instrucciones nuevas y las columnas de importe con formato numérico.

## 6. Extractos bancarios

`POST /treasury/accounts/:id/statements/preview` y `POST /treasury/accounts/:id/statements`. Las respuestas exitosas no cambian.

- `monto`: con signo, mismas reglas de la sección 5.1 (admite negativos; no admite cero ni vacío).
- En CSV, una fila con más columnas que el encabezado se rechaza (un `1,50` sin comillas se partía en dos columnas y se leía como 1).
- Los errores de monto son un **400** con todos los problemas en `message` (máximo 10, separados por `; `). No hay `errors[]`: mostrar `message` completo.

```json
{
  "statusCode": 400,
  "message": "Fila 2, columna monto (celda D2), valor \"1,50\": No use comas: el separador decimal es el punto y no se admiten separadores de miles; Fila 3, columna monto (celda D3): el monto es obligatorio",
  "error": "Bad Request",
  "timestamp": "2026-12-07T15:00:00.000Z",
  "path": "/api/v1/treasury/accounts/…/statements/preview",
  "kind": "GENERAL"
}
```

El duplicado sigue respondiendo 409 `BANK_STATEMENT_DUPLICATE`.

## 7. Limitaciones

- **Vencimientos:** no se guarda su historial. Un corte pasado clasifica con el vencimiento vigente hoy; los saldos no se afectan.
- Las fechas de venta, cobro y anulación son los instantes en que se registraron en el sistema.
- Los asientos manuales sobre cuentas por cobrar no pertenecen a una venta y no aparecen en la antigüedad.
- La antigüedad lee todas las ventas hasta el corte con sus cobros; su costo crece con el historial.
- No se corrigen automáticamente aperturas ni extractos ya importados con importes mal leídos. Una apertura puede revertirse antes del primer cierre. Un extracto no puede eliminarse: reimportarlo corregido **no** se detecta como duplicado, porque los importes son otros (LIM-01 en `known-defects.md`).
- Una fecha que en Excel tenga formato de número es indistinguible de un número.
