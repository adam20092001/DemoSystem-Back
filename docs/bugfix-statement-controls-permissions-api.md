# Estado de cuenta del proveedor, conciliaciones al corte y permisos del contador: cambios de API para el frontend

Corrige BUG-03, BUG-04 y BUG-06. Rama backend: `fix/supplier-statement-close-controls-permissions`, apilada sobre `fix/receivables-asof-and-opening-amounts` (PR #65; ver también `bugfix-receivables-and-imports-api.md`). Sin migraciones. Rutas y métodos no cambian. Prefijo `/api/v1`.

## 1. Qué debe cambiar en el frontend

| # | Archivo (`frontend/src/app/features/integrated/…`) | Cambio | ¿Obligatorio? |
|---|---|---|---|
| 1 | `controls.page.ts`, `statusLabel()` | Agregar `INSUFFICIENT_HISTORY` → «Historia insuficiente». Hoy se mostraría como «Sin configurar». Mostrar `note` | Sí |
| 2 | `controls.page.ts` | Agregar un filtro de fecha (`asOf`) y enviarlo en `accounting-controls/summary`. Al registrar una excepción, la diferencia se mide al final del `periodKey`, no a la fecha de pantalla: conviene proponer el periodo del filtro y ver ese corte antes de justificar | Sí |
| 3 | `receivables.page.ts` | Con rol activo `ACCOUNTANT`, ocultar la acción «Aplicar» (anticipos), el botón «Nuevo ajuste» y la acción «Definir vencimiento». Ahora responden 403. Conservar «Confirmar», «Anular», «Devolver» y «Nuevo anticipo» | Sí |
| 4 | `payables.page.ts`, estado de cuenta | Filtros «Desde» y «Hasta» (`from`, `to`) y mostrar `openingBalance` | Recomendado |
| 5 | `payables.page.ts`, columnas | Opcional: `issueDate` y `fxDifference` por movimiento | No |

## 2. `GET /payables/suppliers/:id/statement`

Roles sin cambios (`ADMIN`, `ACCOUNTANT`, `MANAGEMENT`, `PURCHASING`). Parámetros opcionales `from` y `to` (`YYYY-MM-DD`, inclusivos). Sin `from`: desde el inicio. Sin `to`: hoy.

```json
{
  "supplier": { "id": "…", "legalName": "Proveedor demo" },
  "baseCurrency": true,
  "from": "2026-10-01",
  "to": "2026-10-31",
  "openingBalance": "1880.00",
  "lines": [
    { "date": "2026-10-01", "kind": "REVERSIÓN DE REVALUACIÓN", "reference": "F905-00000003 (USD)", "debit": "10.00", "credit": "0.00", "balance": "1870.00" },
    { "date": "2026-10-10", "kind": "PAGO", "reference": "CASH", "debit": "400.00", "credit": "0.00", "balance": "1470.00" },
    { "date": "2026-10-11", "kind": "PAGO", "reference": "CASH", "debit": "370.00", "credit": "0.00", "balance": "1100.00", "fxDifference": "20.00" }
  ],
  "closingBalance": "1100.00",
  "advances": [
    { "id": "…", "number": "ANP-000001", "status": "CONFIRMED", "supplierId": "…", "supplier": "Proveedor demo", "paidAt": "2026-10-20", "currencyCode": "PEN", "amount": "300.00", "exchangeRate": "1.00000000", "balance": "300.00" }
  ]
}
```

- `credit` aumenta la deuda y `debit` la reduce. `openingBalance + Σ(credit − debit) = closingBalance`.
- Importes en moneda funcional, al **valor en libros**. Un pago en moneda extranjera rebaja lo que la factura tenía registrado, no lo desembolsado; la diferencia va en `fxDifference` (positiva = pérdida) y no forma parte del saldo.
- `date` es la **fecha contable** (antes, la factura usaba la fecha de emisión; ahora va en `issueDate`).
- `kind`: `FACTURA`, `ANULACIÓN DE FACTURA`, `PAGO`, `ANTICIPO APLICADO`, `AJUSTE DE COMPRA`, `REGULARIZACIÓN DE DEVOLUCIÓN`, `ANULACIÓN DE PAGO`, `REVALUACIÓN CAMBIARIA`, `REVERSIÓN DE REVALUACIÓN`.
- `advances`: anticipos pagados hasta `to`, con `status` y `balance` **a esa fecha** (ya no se limita a 200).
- Un anticipo no reduce la deuda hasta aplicarse.
- **400**: fecha inválida o `from` posterior a `to`.

## 3. Conciliaciones

### 3.1 `GET /accounting-controls/summary`

Parámetro nuevo opcional `asOf` (`YYYY-MM-DD`; por defecto hoy). La respuesta añade `asOf`. Auxiliar y mayor se miden a esa fecha contable.

```json
{
  "generatedAt": "2026-12-07T18:00:00.000Z",
  "asOf": "2026-09-30",
  "materialityAmount": "0.00",
  "controls": [
    { "control": "PAYABLES", "label": "Cuentas por pagar vs. mayor", "status": "OK", "auxiliary": "1880.00", "ledger": "1880.00", "difference": "0.00", "note": "Incluye revaluación cambiaria vigente al corte: 10.00", "exceptions": 0 }
  ],
  "exceptions": []
}
```

`status`: `OK`, `DIFFERENCE`, `NOT_CONFIGURED` e **`INSUFFICIENT_HISTORY`** (nuevo). Este último aparece en los seis controles cuando el corte es anterior al asiento de apertura; `auxiliary`, `ledger` y `difference` llegan en `null` y `note` explica el motivo.

`asOf` inválido → **400**.

### 3.2 `POST /accounting-controls/exceptions`

Mismo cuerpo. La diferencia se calcula al **último día** de `periodKey` (`AAAA-MM` o `AAAA`), no a hoy.

- `periodKey` con mes fuera de 01–12 → 400.
- Corte anterior a la apertura → 409 `CONTROL_HISTORY_INSUFFICIENT`.

### 3.3 Checklist de cierre (mensual y anual)

Mismo formato. Las conciliaciones se evalúan al final del periodo o del ejercicio.

- Los ítems `CONTROL_DIFFERENCE_*` añaden `details.asOf`.
- Aviso nuevo `CONTROL_HISTORY_INSUFFICIENT` (`details.controls`, `details.asOf`).

## 4. Permisos de `ACCOUNTANT` en cuentas por cobrar (BUG-06)

Según la matriz aprobada en R7. Las rutas bloqueadas respondían 404 «Venta no encontrada»; ahora **403**.

| Operación | `ADMIN` | `SELLER` | `ACCOUNTANT` | `MANAGEMENT` |
|---|---|---|---|---|
| `POST /receivables/advances/:id/apply` | sí | sus ventas | **403** | 403 |
| `POST /receivables/adjustments` (crear) | sí | sus ventas | **403** | 403 |
| `PATCH /receivables/sales/:saleId/due-date` | sí | sus ventas | **403** | 403 |
| `POST /receivables/adjustments/:id/confirm` y `/cancel` | sí | 403 | sí | 403 |
| `POST /receivables/advances` (crear) | sí | sí | sí (sin cambios; ver abajo) | 403 |
| `POST /receivables/advances/:id/refund` y `/cancel` | sí | 403 | sí (sin cambios; ver abajo) | 403 |

**Discrepancia conocida:** la matriz de R7 indica que el contador solo **lee** los anticipos, pero el sistema le permite crearlos, devolverlos y anularlos. Se conserva así por decisión del propietario.

Cada cambio de vencimiento queda ahora en auditoría (`SALE_DUE_DATE_CHANGED`, con el vencimiento anterior y el nuevo). La respuesta del endpoint no cambia.

## 5. Tesorería: corrección de fechas

El libro unificado de tesorería (libro, estado de cuenta, saldos por fecha) asignaba **el día siguiente** a los cobros y anulaciones registrados desde las 14:00 de Lima. Ahora usa el día correcto de Lima. Sin cambios de contrato: solo pueden cambiar fechas mostradas y saldos a una fecha.

## 6. Limitaciones

- Las conciliaciones usan las cuentas contables **asignadas hoy**. Si una cuenta de control se reasignó, los movimientos de la anterior no entran y aparecerán como diferencia.
- La nota de «productos con stock sin valorizar» refleja el estado actual, y así lo indica en cortes pasados.
- Los avisos de depreciación y revaluación pendientes del checklist siguen mirando el estado actual (no son conciliaciones).
- Las excepciones registradas antes de este cambio se midieron con saldos de ese momento; pueden dejar de cubrir la diferencia del periodo y habrá que registrarlas de nuevo. No se modificaron.
- Los periodos ya cerrados no se reabren ni se recalculan.
- El estado de cuenta del proveedor se expresa solo en moneda funcional; no entrega saldos por moneda.
