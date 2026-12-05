import {
  AccountingEntryKind,
  AccountingSourceType,
  AccountingSystemKey,
  PaymentMethodAccountingDestination,
  Prisma,
} from '@prisma/client';

/**
 * Comando interno de AccountingEngine.postSaleRecognition() (Fase 8,
 * Bloque B). No es un DTO HTTP: sin decoradores de class-validator, no se
 * construye en ningún controller (no existe ninguno todavía). Los cuatro
 * montos ya son exactamente los persistidos/por persistir en Sale — nunca
 * se recalculan aquí. `postedAt` es el instante factual del evento de
 * negocio (Sale.confirmedAt), nunca `new Date()` dentro del motor: el
 * llamador lo fija explícitamente (plan final aprobado, §23).
 */
export interface PostSaleRecognitionCommand {
  saleId: string;
  saleNumber: string;
  subtotal: Prisma.Decimal;
  discountAmount: Prisma.Decimal;
  taxAmount: Prisma.Decimal;
  total: Prisma.Decimal;
  postedAt: Date;
  actorUserId: string;
  ipAddress: string | null;
}

/**
 * Comando interno de AccountingEngine.postPaymentCollection(). `saleNumber`
 * viaja explícito (el motor nunca consulta Sale/Payment por sí mismo: no
 * abre transacción ni inyecta PrismaService) únicamente para construir la
 * descripción del asiento. `postedAt` es Payment.paidAt, el mismo instante
 * ya persistido para el pago — nunca un instante independiente.
 *
 * `accountingDestination` (Ticket C, Bloque C3) reemplaza al antiguo
 * `method: PaymentMethod`: el llamador (PaymentEngine) ya resolvió el
 * PaymentMethod dinámico y le pasa aquí ÚNICAMENTE su
 * accountingDestination (CASH|BANK) — AccountingEngine nunca conoce el
 * concepto de "método de pago" ni consulta `payment_methods` por sí mismo.
 */
export interface PostPaymentCollectionCommand {
  paymentId: string;
  saleNumber: string;
  accountingDestination: PaymentMethodAccountingDestination;
  amount: Prisma.Decimal;
  postedAt: Date;
  actorUserId: string;
  ipAddress: string | null;
}

/**
 * Comando interno de AccountingEngine.reverseOriginalForSource() (plan
 * final aprobado, §22): API orientada a la fuente de negocio, no al id del
 * AccountingEntry — el llamador (PaymentEngine/SalesService) conoce
 * naturalmente su Sale/Payment, nunca tiene por qué consultar el asiento
 * contable primero. `sourceNumber` es siempre el número NV de la venta
 * (tanto para revertir un asiento de venta como uno de cobro), usado
 * exclusivamente para la descripción del asiento REVERSAL.
 */
export interface ReverseOriginalForSourceCommand {
  sourceType: AccountingSourceType;
  sourceId: string;
  sourceNumber: string;
  postedAt: Date;
  actorUserId: string;
  ipAddress: string | null;
  /**
   * R6: fecha contable EXPLÍCITA (YYYY-MM-DD) de la reversión. Solo la usa
   * la reapertura anual para revertir asientos de cierre en la fecha del
   * original (diciembre del ejercicio reabierto); `postedAt` sigue siendo
   * el instante REAL del registro. Por omisión la fecha deriva de postedAt.
   */
  accountingDateOnly?: string;
}

/**
 * Comando interno de AccountingEngine.postManualEntry() (Fase A4.4).
 * `draftId` es el `ManualJournalDraft.id` — se usa tal cual como
 * `AccountingEntry.sourceId` (sourceType=MANUAL), reutilizando el mismo
 * polimorfismo sin FK ya usado por SALE/PAYMENT. A diferencia de los dos
 * comandos de arriba, `accountingDateOnly` es una fecha YA explícita
 * (elegida por el ACCOUNTANT/ADMIN al crear el borrador), nunca derivada
 * de un instante — y `lines` referencia cuentas por `accountId` real,
 * nunca por `systemKey` (el ACCOUNTANT elige la cuenta directamente del
 * plan de cuentas, A4.3).
 */
export interface PostManualEntryCommand {
  /** R6: tipo de asiento; OPENING se postea con sourceType=OPENING. Por omisión STANDARD. */
  entryKind?: AccountingEntryKind;
  relatedEntryId?: string | null;
  draftId: string;
  description: string;
  accountingDateOnly: string;
  lines: {
    accountId: string;
    debitAmount: Prisma.Decimal;
    creditAmount: Prisma.Decimal;
  }[];
  actorUserId: string;
  ipAddress: string | null;
}

/**
 * Comando interno de AccountingEngine.postPurchaseRecognition() (Fase
 * A5.2a). `purchaseInvoiceId` es el `PurchaseInvoice.id` — se usa tal cual
 * como `AccountingEntry.sourceId` (sourceType=PURCHASE), mismo polimorfismo
 * sin FK que SALE/PAYMENT/MANUAL. `accountingDateOnly` es SIEMPRE explícita
 * (elegida por quien registra la factura), mismo criterio que
 * PostManualEntryCommand — nunca derivada de un instante como SALE/PAYMENT.
 * `lines` llega YA resuelto por `AccountingSystemKey` (nunca por
 * `accountId` elegido a mano, a diferencia de PostManualEntryCommand): el
 * reconocimiento de compra es un evento sistemático — el destino contable
 * de cada línea lo decide `purchasePurpose` vía un mapeo fijo
 * (PURCHASE_PURPOSE_TO_SYSTEM_KEY en purchase-invoice-calculator.ts), nunca
 * un `accountId` discrecional.
 */
export interface PostPurchaseRecognitionCommand {
  purchaseInvoiceId: string;
  description: string;
  accountingDateOnly: string;
  /**
   * R7: cada línea se resuelve por `systemKey` (destino del propósito) o, solo para gastos con categoría,
   * por `accountId` real de la categoría (validado por el motor: activa, de movimiento, de gasto o costo).
   */
  lines: {
    systemKey?: AccountingSystemKey;
    accountId?: string;
    debitAmount: Prisma.Decimal;
    creditAmount: Prisma.Decimal;
  }[];
  actorUserId: string;
  ipAddress: string | null;
}

/**
 * Comando interno de AccountingEngine.postPurchaseReceiptReclassification()
 * (Fase A5.2b). `purchaseReceiptId` es el `PurchaseReceipt.id` — se usa tal
 * cual como `AccountingEntry.sourceId` (sourceType=PURCHASE_RECEIPT), mismo
 * polimorfismo sin FK que el resto del dominio. A diferencia de
 * PostPurchaseRecognitionCommand (sistemático, resuelto por
 * AccountingSystemKey), `lines` llega YA resuelto por `accountId` real —
 * mismo criterio que PostManualEntryCommand: PurchaseReceiptsService ya
 * decidió, cuenta por cuenta, cuál es de tránsito
 * (Account.receiptReclassificationTargetAccountId) y verificó que esa
 * cuenta de origen coincide exactamente con la que el asiento ORIGINAL de
 * la factura realmente debitó — AccountingEngine nunca vuelve a resolver
 * por systemKey aquí, para no reclasificar desde una cuenta que el
 * systemKey pueda haber reasignado después de confirmar la factura.
 * Opcional por diseño: este comando SOLO se construye y envía cuando al
 * menos una línea recibida requiere reclasificación; si ninguna la
 * requiere, PurchaseReceiptsService simplemente nunca llama a este método.
 */
export interface PostPurchaseReceiptReclassificationCommand {
  purchaseReceiptId: string;
  description: string;
  accountingDateOnly: string;
  lines: {
    accountId: string;
    debitAmount: Prisma.Decimal;
    creditAmount: Prisma.Decimal;
  }[];
  actorUserId: string;
  ipAddress: string | null;
}

/**
 * Comando interno de AccountingEngine.postSupplierPaymentCollection() (Fase
 * A5.3). `supplierPaymentId` es el `SupplierPayment.id` — se usa tal cual
 * como `AccountingEntry.sourceId` (sourceType=SUPPLIER_PAYMENT). HÍBRIDO
 * deliberado entre los dos estilos de resolución ya existentes:
 * `liabilityLines` llega YA resuelto por `accountId` real (mismo criterio
 * que PostManualEntryCommand/PostPurchaseReceiptReclassificationCommand) —
 * SupplierPaymentsService ya agrupó cada factura pagada por la cuenta de
 * pasivo que su asiento PURCHASE original REALMENTE acreditó, nunca por el
 * mapeo VIGENTE de ACCOUNTS_PAYABLE; `accountingDestination` en cambio SÍ
 * se resuelve por `AccountingSystemKey` DENTRO del motor (mismo criterio
 * sistemático que PostPaymentCollectionCommand, Fase 7/Ticket C): CASH/BANK
 * son cuentas de sistema originales, un invariante de despliegue (500 si
 * falta), nunca una decisión histórica por factura. `accountingDateOnly`
 * es SIEMPRE explícita (elegida por quien registra el pago), mismo
 * criterio que PostManualEntryCommand/PostPurchaseRecognitionCommand.
 */
export interface PostSupplierPaymentCollectionCommand {
  supplierPaymentId: string;
  description: string;
  accountingDateOnly: string;
  accountingDestination: PaymentMethodAccountingDestination;
  /**
   * Valor en libros (moneda de la EMPRESA, a la tasa histórica de cada factura)
   * que cancela el pago, por cuenta de pasivo histórica.
   */
  liabilityLines: {
    accountId: string;
    amount: Prisma.Decimal;
  }[];
  /**
   * R4: diferencia de cambio REALIZADA = importe pagado (a la tasa del pago) −
   * valor en libros cancelado, en moneda de la empresa. >0 pérdida (Debe
   * FX_LOSS_REALIZED); <0 ganancia (Haber FX_GAIN_REALIZED); 0/omitido: sin
   * línea de diferencia. Nunca modifica el costo del inventario.
   */
  fxDifferenceAmount?: Prisma.Decimal;
  /** R7: cuenta contable de la cuenta financiera que paga (reemplaza a la cuenta de sistema CASH/BANK). */
  creditAccountId?: string;
  actorUserId: string;
  ipAddress: string | null;
}

/**
 * Comando interno de AccountingEngine.postCogsRecognition() (Fase A6.2).
 * `saleId` es el `Sale.id` — se usa tal cual como `AccountingEntry.sourceId`
 * (sourceType=COGS), una tupla (sourceType, sourceId) DISTINTA de
 * (SALE, Sale.id): coexiste sin conflicto con el asiento de reconocimiento
 * de ingresos de la misma venta. HÍBRIDO, mismo criterio exacto que
 * PostSupplierPaymentCollectionCommand pero invertido: el lado DÉBITO
 * (costo de ventas) se resuelve por `AccountingSystemKey` DENTRO del motor
 * (COST_OF_GOODS_SOLD, 409 si no está configurado — mismo criterio que
 * PURCHASE_*, nunca el 500 de las 6 cuentas de sistema originales); el
 * lado CRÉDITO (`inventoryLines`) llega YA resuelto por `accountId` real —
 * SalesService ya verificó, producto por producto, cuál es la ÚNICA cuenta
 * histórica de inventario que respalda el pool valorizado vigente
 * (InventoryValuationEngine/cogs-account-resolver.ts), nunca el mapeo
 * VIGENTE de PURCHASE_RESALE_INVENTORY por sí solo. `postedAt` es el mismo
 * instante factual de la venta (Sale.confirmedAt) — periodo/fecha contable
 * derivados de él, igual criterio que PostSaleRecognitionCommand, nunca una
 * fecha explícita como los comandos de compra/pago a proveedor.
 */
export interface PostCogsRecognitionCommand {
  saleId: string;
  saleNumber: string;
  postedAt: Date;
  inventoryLines: {
    accountId: string;
    amount: Prisma.Decimal;
  }[];
  actorUserId: string;
  ipAddress: string | null;
}

/**
 * R6: comando de AccountingEngine.postClosingEntry() (cierre anual). Las
 * cuentas de resultado se indican por accountId (las determina el servicio
 * de ejercicios); INCOME_SUMMARY/RETAINED_EARNINGS se resuelven por clave.
 */
export interface PostClosingEntryCommand {
  kind: 'CLOSING_RESULT' | 'CLOSING_TRANSFER';
  /** Id del ciclo de cierre (FiscalYearCloseCycle): evita colisionar en reciclos. */
  cycleId: string;
  description: string;
  accountingDateOnly: string;
  lines: {
    accountId: string;
    debitAmount: Prisma.Decimal;
    creditAmount: Prisma.Decimal;
  }[];
  actorUserId: string;
  ipAddress: string | null;
}

/**
 * R7: línea de un asiento genérico. Se resuelve por `systemKey` (claves del motor,
 * configuradas por el contador) o por `accountId` (cuenta elegida explícitamente, p. ej. la
 * cuenta de una cuenta financiera o de una categoría de activo). Exactamente una de las dos.
 */
export interface GenericEntryLine {
  systemKey?: AccountingSystemKey;
  accountId?: string;
  debitAmount: Prisma.Decimal;
  creditAmount: Prisma.Decimal;
}

/**
 * R7: comando del posteo genérico de AccountingEngine.postGeneric(), usado por los documentos
 * de Nivel 2 (anticipos, ajustes, tesorería, capitalización, revaluación, depreciación...).
 * `accountingDateOnly` fija la fecha contable (YYYY-MM-DD, periodo existente y OPEN, o el mes
 * en curso); si se omite, deriva de `postedAt`. Las líneas con ambos importes en cero se omiten.
 */
export interface PostGenericEntryCommand {
  sourceType: AccountingSourceType;
  sourceId: string;
  description: string;
  accountingDateOnly?: string;
  postedAt?: Date;
  actorUserId: string;
  ipAddress: string | null;
  lines: GenericEntryLine[];
}
