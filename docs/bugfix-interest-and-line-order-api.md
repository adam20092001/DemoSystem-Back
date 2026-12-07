# Intereses bancarios y orden de las líneas de compra: cambios para el frontend

Corrige BUG-07 y BUG-08. Rama backend: `fix/interest-counterpart-and-line-order`. Prefijo `/api/v1`. Rutas, cuerpos y respuestas no cambian de forma.

**El frontend no necesita cambios.**

## 1. Interés bancario — `POST /treasury/transactions` con `type: "BANK_INTEREST_INCOME"`

Antes respondía **500** siempre que se enviaba sin `counterpartAccountId`, que es lo que hace la pantalla de tesorería.

La contrapartida es la cuenta contable asignada a la clave `BANK_INTEREST_INCOME`.

| Caso | Respuesta |
|---|---|
| Sin `counterpartAccountId` | 201; usa la cuenta configurada |
| `counterpartAccountId` igual a la configurada | 201 |
| `counterpartAccountId` distinta | **400** |
| Sin cuenta asignada, activa y de movimiento, a la clave | **409** `ACCOUNTING_MAPPING_MISSING` (`details.missingKeys`) |

En los casos 400 y 409 no se registra nada.

```json
{
  "statusCode": 400,
  "message": "La contrapartida de un interés ganado es la cuenta asignada a BANK_INTEREST_INCOME: no envíe otra",
  "error": "Bad Request",
  "timestamp": "2026-12-07T19:00:00.000Z",
  "path": "/api/v1/treasury/transactions",
  "kind": "GENERAL"
}
```

La cuenta se asigna con `PATCH /chart-of-accounts/system-keys/BANK_INTEREST_INCOME`.

**Detalle de la pantalla actual (mejora opcional):** si en el mismo diálogo se elige una contrapartida para «Otro ingreso» y luego se cambia a «Interés ganado», el valor oculto se sigue enviando y se recibe el 400. Se evita cerrando y reabriendo el diálogo, o limpiando `counterpartAccountId` al cambiar de tipo.

## 2. Orden de las líneas de factura de compra

Las líneas se devuelven en el **orden en que se enviaron** al crear o editar. Antes ese orden podía ser aleatorio.

Aplica a:
- `GET/POST/PATCH /purchase-invoices*`
- `GET /purchase-invoices/:id/receipts`
- `GET /purchase-receiving/invoices/:id`
- `GET /import-operations/:id` (`invoiceLines`)

No se expone ningún campo nuevo: basta con respetar el orden del arreglo recibido.

Las facturas creadas antes de este cambio **conservan el orden que ya mostraban**; el de captura no se guardó y no puede recuperarse.

## 3. Despliegue

Incluye la migración `20261205000000_add_purchase_invoice_line_position` (columna opcional `position`, sin relleno de datos). **Debe aplicarse antes de iniciar el backend nuevo**; sin ella, las consultas de facturas de compra fallan.
