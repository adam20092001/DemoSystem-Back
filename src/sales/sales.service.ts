import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AccountingEventType,
  AccountingSourceType,
  CategoryStatus,
  CustomerDocumentType,
  CustomerStage,
  CustomerStatus,
  CustomerType,
  DocumentType,
  ElectronicDocumentStatus,
  InventoryMovementOrigin,
  InventoryMovementType,
  LineDiscountType,
  Prisma,
  ProductStatus,
  QuoteStatus,
  SaleDeliveryStatus,
  SaleStatus,
  UnitStatus,
} from '@prisma/client';
import { AccountingEngine } from '../accounting/accounting.engine';
import { hasSaleEconomicActivity } from '../accounting/accounting-calculator';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService, PrismaExecutionClient } from '../audit/audit.service';
import {
  businessToday,
  endOfBusinessDayExclusiveUtc,
  isValidDateOnly,
  startOfBusinessDayUtc,
} from '../common/date/business-date';
import { ExcelColumn } from '../common/excel/excel-column';
import { EXPORT_PAGE_SIZE } from '../common/excel/excel-export.constants';
import { ExcelExportService } from '../common/excel/excel-export.service';
import { PaginatedResult } from '../common/types/paginated-result';
import { SettingsReader } from '../configuration/settings-reader.service';
import { PrismaService } from '../database/prisma.service';
import { DocumentSequenceService } from '../document-sequences/document-sequence.service';
import { resolveHistoricalInventoryAccountForProduct } from '../inventory-valuation/cogs-account-resolver';
import { InventoryValuationEngine } from '../inventory-valuation/inventory-valuation.engine';
import { StockMovementEngine } from '../inventory/stock-movement.engine';
import {
  PAYMENT_SAFE_SELECT,
  PaymentSafeRow,
} from '../payments/mappers/payment.mapper';
import {
  ParsedInitialPayment,
  parseInitialPayments,
} from '../payments/payment-calculator';
import { PaymentEngine } from '../payments/payment.engine';
import {
  assertCanOperateQuote,
  QuoteAccessRequester,
} from '../quotes/quote-access.policy';
import { effectiveStatus } from '../quotes/quote-calculator';
import {
  SALE_DETAIL_SELECT,
  SALE_INVENTORY_MOVEMENT_SELECT,
  SALE_LIST_SELECT,
  SaleInventoryMovementRow,
  toSafeSale,
  toSafeSaleListItem,
} from './mappers/sale.mapper';
import {
  assertQuantityAllowedForUnit,
  calculateLineTotal,
  calculateTaxInclusiveTotals,
  deriveDeliveryStatus,
  deriveSalePaymentSummary,
  parseDiscountAmount,
  parseQuantity,
} from './sale-calculator';
import { ConvertQuoteToSaleInput } from './types/convert-quote-to-sale.input';
import { CreateSaleInput } from './types/create-sale.input';
import {
  applySaleReadScope,
  assertCanOperateSale,
  assertCanReadSale,
  SALE_NOT_FOUND_MESSAGE,
  SaleAccessRequester,
  saleReadScopeWhere,
} from './sale-access.policy';
import { ListSalesQuery } from './types/list-sales.query';
import { CancelSaleInput, SaleActionInput } from './types/sale-action.input';
import { SafeSale, SafeSaleListItem } from './types/safe-sale';

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const CANCELLATION_REASON_MAX_LENGTH = 200;

/** Referencia polimórfica que StockMovementEngine asocia a la venta (§57 del plan aprobado, sin FK). */
const SALE_REFERENCE_TYPE = 'Sale';

const ZERO = new Prisma.Decimal(0);

/** 404 único de la conversión: cotización inexistente o ajena. */
const QUOTE_NOT_FOUND_MESSAGE = 'La cotización no existe';

interface LockedCustomerRow {
  id: string;
  isGeneric: boolean;
  status: CustomerStatus;
  customerStage: CustomerStage;
  customerType: CustomerType | null;
  documentType: CustomerDocumentType | null;
  documentNumber: string | null;
  name: string;
  address: string | null;
  // NR-02A: leído dentro del mismo SELECT ... FOR UPDATE que ya bloqueaba
  // esta fila (nunca una segunda consulta aparte): un ADMIN deshabilitando
  // crédito concurrentemente se serializa con esta transacción exactamente
  // igual que ya ocurría con status/isGeneric — ninguna lógica de bloqueo
  // nueva, solo una columna más en la misma lectura.
  creditEnabled: boolean;
}

interface LockedProductRow {
  productId: string;
  sku: string;
  name: string;
  salePrice: Prisma.Decimal;
  isInventoryTracked: boolean;
  stockCurrent: Prisma.Decimal;
  productStatus: ProductStatus;
  categoryId: string;
  categoryStatus: CategoryStatus;
  unitId: string;
  unitCode: string;
  unitName: string;
  unitAbbreviation: string;
  unitStatus: UnitStatus;
  allowDecimal: boolean;
}

interface LockedQuoteRow {
  id: string;
  number: string;
  status: QuoteStatus;
  customerId: string;
  customerType: CustomerType;
  customerDocumentType: CustomerDocumentType | null;
  customerDocumentNumber: string | null;
  customerName: string;
  customerAddress: string | null;
  sellerId: string;
  issueDate: Date;
  expirationDate: Date;
  subtotal: Prisma.Decimal;
  discountAmount: Prisma.Decimal;
  taxAmount: Prisma.Decimal;
  total: Prisma.Decimal;
  // Fase 11, Bloque B: contexto de moneda/impuesto, copiado VERBATIM a Sale
  // (§8 del kickoff aprobado) — nunca releído de CompanySettings al convertir.
  currencyCode: string;
  taxEnabled: boolean;
  taxRate: Prisma.Decimal;
  // R2-B1: semántica de precios de la cotización, copiada VERBATIM a Sale.
  pricesIncludeTax: boolean;
}

interface LockedSaleRow {
  id: string;
  number: string;
  status: SaleStatus;
  sellerId: string;
  deliveryStatus: SaleDeliveryStatus;
  subtotal: Prisma.Decimal;
  discountAmount: Prisma.Decimal;
  taxAmount: Prisma.Decimal;
  total: Prisma.Decimal;
}

interface QuoteItemRow {
  productId: string;
  productSku: string;
  productName: string;
  unitCode: string;
  unitName: string;
  unitAbbreviation: string;
  quantity: Prisma.Decimal;
  unitPrice: Prisma.Decimal;
  lineTotal: Prisma.Decimal;
  // NR-03: copiados EXACTAMENTE al SaleItem de destino, nunca recalculados.
  discountType: LineDiscountType | null;
  discountValue: Prisma.Decimal | null;
  discountAmount: Prisma.Decimal;
}

/** Línea validada/lista para persistir. `isInventoryTracked` siempre viene del Product VIGENTE (nunca del snapshot). */
interface SaleItemLine {
  productId: string;
  productSku: string;
  productName: string;
  unitCode: string;
  unitName: string;
  unitAbbreviation: string;
  quantity: Prisma.Decimal;
  unitPrice: Prisma.Decimal;
  lineTotal: Prisma.Decimal;
  // NR-03: null/null/0 en toda venta DIRECTA (CreateSaleItemDto no acepta
  // descuento de línea); copiados del QuoteItem de origen en una
  // conversión.
  discountType: LineDiscountType | null;
  discountValue: Prisma.Decimal | null;
  discountAmount: Prisma.Decimal;
  isInventoryTracked: boolean;
  /**
   * R2-ACT: ubicación de la salida (MAIN/DEFAULT resuelta internamente);
   * null en líneas no inventariables (servicios), que nunca mueven stock.
   */
  locationId: string | null;
}

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly documentSequenceService: DocumentSequenceService,
    private readonly stockMovementEngine: StockMovementEngine,
    private readonly inventoryValuationEngine: InventoryValuationEngine,
    private readonly paymentEngine: PaymentEngine,
    private readonly accountingEngine: AccountingEngine,
    private readonly settingsReader: SettingsReader,
    private readonly excelExportService: ExcelExportService,
  ) {}

  // ==================================================================
  // Venta directa
  // ==================================================================

  async createDirect(input: CreateSaleInput): Promise<SafeSale> {
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new BadRequestException('La venta debe tener al menos un ítem');
    }
    this.assertNoDuplicateProductIds(input.items.map((item) => item.productId));

    // R2-B4: descuento sobre el importe FINAL que ve el cliente.
    const customerDiscount = parseDiscountAmount(input.discountAmount);
    const parsedItems = input.items.map((item) => ({
      productId: item.productId,
      quantity: parseQuantity(item.quantity),
      locationId: item.locationId,
    }));
    // R1: `payment` (forma singular existente) o `payments` (lote), nunca
    // ambos. Parseo PURO fuera de la transacción: un lote malformado falla
    // con 400 sin abrir transacción ni consumir correlativo.
    const initialPayments = parseInitialPayments(input.payment, input.payments);

    return this.prisma.$transaction(async (tx) => {
      // A0-review (cierre de condición de carrera, simétrico con
      // ConfigurationService.updateConfiguration()): bloquea la fila
      // singleton de configuración ANTES de leer currencyCode para el
      // snapshot de esta venta. Sin este lock, bajo READ COMMITTED (el
      // nivel por defecto de Prisma, sin cambios aquí), un cambio de
      // moneda concurrente (A0.2) podría confirmar DESPUÉS de que esta
      // transacción ya leyó la moneda vieja pero ANTES de que el INSERT
      // de Sale se comprometa — dejando una venta nueva con la moneda
      // anterior sin que la guardia de A0.2 la detectara nunca (su
      // chequeo de "sin ventas" ya habría corrido antes de que esta venta
      // existiera). No aplica a createFromQuote(): esa conversión nunca
      // lee CompanySettings para currencyCode, copia el snapshot ya
      // congelado de la cotización.
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM company_settings WHERE singleton = true FOR UPDATE`,
      );

      // Bloque 10, B: snapshot ÚNICO de configuración para esta operación
      // (descuento máximo permitido en la venta DIRECTA). La conversión de
      // cotización (createFromQuote) NUNCA llama a SettingsReader para
      // esto — D18 aprobado: copia exacta del snapshot de la cotización.
      const settings = await this.settingsReader.getCurrent(tx);

      const customer = await this.lockCustomerForSale(tx, input.customerId);
      this.assertCustomerUsable(customer);

      // R2-ACT/R2-B3: orden global de bloqueos — Warehouse/Location FOR
      // SHARE de TODAS las líneas, en una sola operación determinista,
      // ANTES de bloquear productos. Ubicación por producto (omitida =>
      // MAIN/DEFAULT), asociada por productId (nunca por índice tras
      // ordenar).
      const locationByProduct = await this.lockSaleLocations(
        tx,
        parsedItems.map((item) => ({
          productId: item.productId,
          locationId: item.locationId,
        })),
      );

      const productIds = parsedItems.map((item) => item.productId);
      const lockedProducts = await this.lockProductsForSale(tx, productIds);
      for (const productId of productIds) {
        this.validateProductEligibility(
          this.requireLockedProduct(lockedProducts, productId),
        );
      }
      this.assertLocationsOnlyForTrackedProducts(
        lockedProducts,
        parsedItems.map((item) => ({
          productId: item.productId,
          locationId: item.locationId,
        })),
      );

      const lines: SaleItemLine[] = parsedItems.map((item) => {
        const locked = this.requireLockedProduct(
          lockedProducts,
          item.productId,
        );
        assertQuantityAllowedForUnit(item.quantity, locked.allowDecimal);
        this.assertSufficientStock(locked, item.quantity);
        return {
          productId: locked.productId,
          productSku: locked.sku,
          productName: locked.name,
          unitCode: locked.unitCode,
          unitName: locked.unitName,
          unitAbbreviation: locked.unitAbbreviation,
          quantity: item.quantity,
          unitPrice: locked.salePrice,
          lineTotal: calculateLineTotal(item.quantity, locked.salePrice),
          // NR-03: venta DIRECTA, nunca con descuento de línea (reservado a
          // Quotes — ver decisión funcional aprobada).
          discountType: null,
          discountValue: null,
          discountAmount: new Prisma.Decimal(0),
          isInventoryTracked: locked.isInventoryTracked,
          locationId: locked.isInventoryTracked
            ? (locationByProduct.get(locked.productId) ?? null)
            : null,
        };
      });

      // R2-B4: Product.salePrice es el precio FINAL al cliente (incluye IGV
      // cuando aplica). El IGV se DESGLOSA a nivel de documento con la misma
      // función que Cotizaciones (R2-B3), nunca se suma encima; el descuento
      // recibido es sobre el importe final y se persiste su equivalente
      // antes de impuesto. Mismo snapshot de configuración ya leído arriba
      // (descuento máximo + IGV), nunca una segunda lectura.
      const { subtotal, discountAmount, taxAmount, total } =
        calculateTaxInclusiveTotals({
          lineTotals: lines.map((line) => line.lineTotal),
          customerDiscount,
          taxEnabled: settings.taxEnabled,
          taxRate: settings.taxRate,
          maxDiscountPercent: settings.maxDiscountPercent,
        });

      // Pagos iniciales y reglas de deuda evaluados contra el total REAL
      // (importe a pagar con IGV incluido).
      this.assertInitialPaymentsWithinTotal(initialPayments.totalAmount, total);

      const { paymentStatus, paidAmount, balanceDue } =
        deriveSalePaymentSummary(total, initialPayments.totalAmount);
      this.assertCustomerDebtRules(customer, balanceDue);
      const deliveryStatus = deriveDeliveryStatus(
        lines.some((line) => line.isInventoryTracked),
      );

      const number = await this.documentSequenceService.next(
        tx,
        DocumentType.SALE,
      );
      const confirmedAt = new Date();

      const created = await tx.sale.create({
        data: {
          number,
          status: SaleStatus.ACTIVE,
          paymentStatus,
          deliveryStatus,
          customerId: customer.id,
          customerIsGeneric: customer.isGeneric,
          customerType: customer.customerType,
          customerDocumentType: customer.documentType,
          customerDocumentNumber: customer.documentNumber,
          customerName: customer.name,
          customerAddress: customer.address,
          sellerId: input.actorUserId,
          subtotal,
          discountAmount,
          taxAmount,
          total,
          // Fase 11, Bloque B: mismo snapshot ÚNICO de settings ya leído
          // arriba para taxAmount — nunca una segunda lectura de
          // SettingsReader (§9 del kickoff aprobado).
          currencyCode: settings.currencyCode,
          taxEnabled: settings.taxEnabled,
          taxRate: settings.taxRate,
          // R2-B4: montos calculados con precios finales (IGV incluido
          // cuando aplica). Identifica la SEMÁNTICA, no si el IGV está activo.
          pricesIncludeTax: true,
          paidAmount,
          balanceDue,
          confirmedAt,
          items: {
            create: lines.map((line) => ({
              productId: line.productId,
              productSku: line.productSku,
              productName: line.productName,
              unitCode: line.unitCode,
              unitName: line.unitName,
              unitAbbreviation: line.unitAbbreviation,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              lineTotal: line.lineTotal,
              discountType: line.discountType,
              discountValue: line.discountValue,
              discountAmount: line.discountAmount,
              locationId: line.locationId,
            })),
          },
        },
        select: SALE_DETAIL_SELECT,
      });

      // Reconocimiento contable de la venta (Fase 8, Bloque B), dentro de
      // la MISMA transacción: no-op documentado si la venta no tiene
      // actividad económica alguna (los cuatro montos en cero). Un pago
      // inicial, si existe, postea su propio asiento de cobro por separado
      // vía PaymentEngine.register más abajo — nunca combinados en un solo
      // asiento (plan final aprobado, §1/§33).
      await this.accountingEngine.postSaleRecognition(tx, {
        saleId: created.id,
        saleNumber: number,
        subtotal,
        discountAmount,
        taxAmount,
        total,
        postedAt: confirmedAt,
        actorUserId: input.actorUserId,
        ipAddress: input.ipAddress ?? null,
      });

      const payments = await this.registerInitialPayments(
        tx,
        created.id,
        number,
        initialPayments.items,
        paidAmount,
        input.actorUserId,
        input.ipAddress ?? null,
      );

      await this.applyOutboundMovements(
        tx,
        created.id,
        number,
        lines,
        created.items,
        confirmedAt,
        input.actorUserId,
        input.ipAddress ?? null,
      );

      await this.promoteProspectIfNeeded(
        tx,
        customer,
        input.actorUserId,
        input.ipAddress ?? null,
      );

      await this.auditService.record({
        userId: input.actorUserId,
        module: 'SALES',
        action: AuditAction.SALE_CONFIRMED,
        entityType: 'Sale',
        entityId: created.id,
        description: `Venta ${number} confirmada`,
        metadata: {
          saleNumber: number,
          source: 'DIRECT',
          itemCount: lines.length,
        },
        ipAddress: input.ipAddress ?? null,
        client: tx,
      });

      const movements = await this.fetchSaleInventoryMovements(tx, created.id);
      return toSafeSale(created, movements, payments);
    });
  }

  // ==================================================================
  // Venta desde cotización
  // ==================================================================

  /**
   * Permisos por vendedor (P6-A + P6-B2): convertir es operar la cotización.
   * TODA conversión (sin pagos, con `payment` o con `payments[]`) exige que
   * el solicitante pueda operar la cotización según su propietario
   * (Quote.sellerId, policy de cotizaciones): un SELLER solo las propias;
   * ADMIN todas. La comprobación ocurre sobre la cotización ya bloqueada y
   * ANTES de validar su estado o de cualquier escritura (numeración, venta,
   * stock, pagos, asientos, auditoría); una cotización ajena responde el
   * mismo 404 que una inexistente. La venta conserva el sellerId de la
   * cotización y los pagos registran al actor real.
   */
  async createFromQuote(
    input: ConvertQuoteToSaleInput & {
      actorRole: QuoteAccessRequester['role'];
    },
  ): Promise<SafeSale> {
    const businessDate = businessToday();
    // R1: mismo contrato `payment`/`payments` y mismo parseo puro previo a
    // la transacción que en la venta directa.
    const initialPayments = parseInitialPayments(input.payment, input.payments);

    return this.prisma.$transaction(async (tx) => {
      const quote = await this.lockQuoteForConversion(tx, input.quoteId);
      assertCanOperateQuote(
        { id: input.actorUserId, role: input.actorRole },
        quote.sellerId,
        QUOTE_NOT_FOUND_MESSAGE,
      );
      const effective = effectiveStatus(
        quote.status,
        quote.expirationDate,
        businessDate,
      );
      if (
        effective !== QuoteStatus.PENDING &&
        effective !== QuoteStatus.ACCEPTED
      ) {
        throw new ConflictException(
          'Solo una cotización pendiente o aceptada puede convertirse en venta',
        );
      }

      const existingSale = await tx.sale.findUnique({
        where: { quoteId: quote.id },
        select: { id: true },
      });
      if (existingSale !== null) {
        throw new ConflictException('La cotización ya generó una venta');
      }

      // A0-review (riesgo confirmado de A0.2): la cotización congela su
      // propia moneda en Quote.currencyCode al crearse (snapshot
      // intocado, nunca se reescribe aquí ni en ningún otro lugar), pero
      // A0.2 NUNCA bloquea un cambio de moneda por cotizaciones existentes
      // — solo por Sale/AccountingEntry (una cotización no tiene efecto
      // contable). Así que es perfectamente posible: 1) cotización creada
      // en PEN, 2) sin ventas/asientos todavía, 3) la moneda de la empresa
      // cambia a USD (permitido, A0.2 no lo bloquea), 4) esta conversión
      // crea una Sale/AccountingEntry en PEN mientras CompanySettings ya
      // dice USD — el mismo estado mixto que A0.2 existe para impedir,
      // alcanzado por una vía distinta. Se rechaza ANTES de leer items/
      // bloquear cliente/productos o escribir nada: ningún monto se
      // convierte nunca, la cotización histórica queda exactamente igual.
      //
      // Bloqueo explícito (mismo lock de A0.2, FOR UPDATE sobre la fila
      // singleton de company_settings) ANTES de leer currencyCode: sin
      // él, esta comparación tendría la MISMA ventana de carrera que
      // createDirect() tenía antes del cierre de A0.2 (un cambio de
      // moneda concurrente podría confirmar justo después de leerse aquí
      // el valor viejo, dejando esta conversión crear una Sale con una
      // moneda que ya no es la vigente sin que el guardia de
      // updateConfiguration() la hubiera visto todavía).
      const [{ currencyCode: currentCompanyCurrencyCode }] = await tx.$queryRaw<
        { currencyCode: string }[]
      >(
        Prisma.sql`SELECT currency_code AS "currencyCode" FROM company_settings WHERE singleton = true FOR UPDATE`,
      );
      if (currentCompanyCurrencyCode !== quote.currencyCode) {
        throw new ConflictException(
          `No se puede convertir la cotización: fue creada en ${quote.currencyCode}, pero la moneda vigente de la empresa ya cambió a ${currentCompanyCurrencyCode}`,
        );
      }

      const quoteItems: QuoteItemRow[] = await tx.quoteItem.findMany({
        where: { quoteId: quote.id },
        select: {
          productId: true,
          productSku: true,
          productName: true,
          unitCode: true,
          unitName: true,
          unitAbbreviation: true,
          quantity: true,
          unitPrice: true,
          lineTotal: true,
          discountType: true,
          discountValue: true,
          discountAmount: true,
        },
        orderBy: { createdAt: 'asc' },
      });

      const customer = await this.lockCustomerForSale(tx, quote.customerId);
      this.assertCustomerUsable(customer);
      if (customer.isGeneric) {
        // Estado estructuralmente imposible: una cotización nunca se emite
        // contra el cliente genérico (Fase 5). Falla segura en vez de
        // producir una venta con historia contradictoria.
        throw new ConflictException(
          'El cliente de la cotización ya no es válido para generar una venta',
        );
      }

      // R2-B3: `locations` solo puede referenciar productos de la
      // cotización (sin repetidos); el resto sale de MAIN/DEFAULT.
      const requestedLocations = this.indexQuoteLocations(
        input.locations,
        quoteItems.map((item) => item.productId),
      );

      // R2-ACT/R2-B3: orden global de bloqueos (catálogo de TODAS las
      // líneas, en una sola operación, antes de productos).
      const locationByProduct = await this.lockSaleLocations(
        tx,
        quoteItems.map((item) => ({
          productId: item.productId,
          locationId: requestedLocations.get(item.productId),
        })),
      );

      const productIds = quoteItems.map((item) => item.productId);
      const lockedProducts = await this.lockProductsForSale(tx, productIds);
      for (const productId of productIds) {
        this.validateProductEligibility(
          this.requireLockedProduct(lockedProducts, productId),
        );
      }
      this.assertLocationsOnlyForTrackedProducts(
        lockedProducts,
        quoteItems.map((item) => ({
          productId: item.productId,
          locationId: requestedLocations.get(item.productId),
        })),
      );

      const lines: SaleItemLine[] = quoteItems.map((item) => {
        const locked = this.requireLockedProduct(
          lockedProducts,
          item.productId,
        );
        this.assertCurrentAllowDecimalForConversion(
          item.quantity,
          locked.allowDecimal,
          locked.sku,
        );
        this.assertSufficientStock(locked, item.quantity);
        return {
          productId: item.productId,
          productSku: item.productSku,
          productName: item.productName,
          unitCode: item.unitCode,
          unitName: item.unitName,
          unitAbbreviation: item.unitAbbreviation,
          // Cantidad/precio/línea/descuento de línea copiados EXACTAMENTE
          // del QuoteItem histórico (D9, extendido por NR-03): nunca se
          // recalculan desde el catálogo ni la configuración vigente.
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          lineTotal: item.lineTotal,
          discountType: item.discountType,
          discountValue: item.discountValue,
          discountAmount: item.discountAmount,
          isInventoryTracked: locked.isInventoryTracked,
          locationId: locked.isInventoryTracked
            ? (locationByProduct.get(item.productId) ?? null)
            : null,
        };
      });

      // Montos comerciales copiados EXACTAMENTE del Quote (D9/D57): nunca
      // recalculados con el calculador de Ventas.
      const subtotal = quote.subtotal;
      const discountAmount = quote.discountAmount;
      const taxAmount = quote.taxAmount;
      const total = quote.total;

      this.assertInitialPaymentsWithinTotal(initialPayments.totalAmount, total);

      const { paymentStatus, paidAmount, balanceDue } =
        deriveSalePaymentSummary(total, initialPayments.totalAmount);
      this.assertCustomerDebtRules(customer, balanceDue);
      const deliveryStatus = deriveDeliveryStatus(
        lines.some((line) => line.isInventoryTracked),
      );

      const number = await this.documentSequenceService.next(
        tx,
        DocumentType.SALE,
      );
      const confirmedAt = new Date();

      const created = await tx.sale.create({
        data: {
          number,
          status: SaleStatus.ACTIVE,
          paymentStatus,
          deliveryStatus,
          customerId: customer.id,
          // D18 aprobado: la conversión de cotización nunca produce un Sale
          // con snapshot genérico (las cotizaciones no lo admiten).
          customerIsGeneric: false,
          customerType: quote.customerType,
          customerDocumentType: quote.customerDocumentType,
          customerDocumentNumber: quote.customerDocumentNumber,
          customerName: quote.customerName,
          customerAddress: quote.customerAddress,
          // D10: el vendedor es quien emitió la cotización, no quien ejecuta
          // la conversión (ese actor queda trazado en AuditLog.userId).
          sellerId: quote.sellerId,
          quoteId: quote.id,
          subtotal,
          discountAmount,
          taxAmount,
          total,
          // Fase 11, Bloque B: copiados VERBATIM de Quote (§8 del kickoff
          // aprobado), igual criterio que subtotal/discountAmount/taxAmount/
          // total arriba — nunca de CompanySettings vigente al convertir.
          currencyCode: quote.currencyCode,
          taxEnabled: quote.taxEnabled,
          taxRate: quote.taxRate,
          // R2-B1: copia VERBATIM de la semántica de precios de la
          // cotización, igual que sus montos — nunca reinterpretada.
          pricesIncludeTax: quote.pricesIncludeTax,
          paidAmount,
          balanceDue,
          confirmedAt,
          items: {
            create: lines.map((line) => ({
              productId: line.productId,
              productSku: line.productSku,
              productName: line.productName,
              unitCode: line.unitCode,
              unitName: line.unitName,
              unitAbbreviation: line.unitAbbreviation,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              lineTotal: line.lineTotal,
              discountType: line.discountType,
              discountValue: line.discountValue,
              discountAmount: line.discountAmount,
              locationId: line.locationId,
            })),
          },
        },
        select: SALE_DETAIL_SELECT,
      });

      // Reconocimiento contable de la venta (Fase 8, Bloque B), con los
      // montos EXACTOS copiados de la cotización (nunca recalculados) y el
      // mismo confirmedAt. Mismo criterio que createDirect: no-op si no hay
      // actividad económica; el pago inicial (si existe) postea su propio
      // asiento de cobro por separado.
      await this.accountingEngine.postSaleRecognition(tx, {
        saleId: created.id,
        saleNumber: number,
        subtotal,
        discountAmount,
        taxAmount,
        total,
        postedAt: confirmedAt,
        actorUserId: input.actorUserId,
        ipAddress: input.ipAddress ?? null,
      });

      const payments = await this.registerInitialPayments(
        tx,
        created.id,
        number,
        initialPayments.items,
        paidAmount,
        input.actorUserId,
        input.ipAddress ?? null,
      );

      await this.applyOutboundMovements(
        tx,
        created.id,
        number,
        lines,
        created.items,
        confirmedAt,
        input.actorUserId,
        input.ipAddress ?? null,
      );

      await tx.quote.update({
        where: { id: quote.id },
        data: { status: QuoteStatus.CONVERTED },
      });

      await this.promoteProspectIfNeeded(
        tx,
        customer,
        input.actorUserId,
        input.ipAddress ?? null,
      );

      await this.auditService.record({
        userId: input.actorUserId,
        module: 'SALES',
        action: AuditAction.SALE_CONFIRMED,
        entityType: 'Sale',
        entityId: created.id,
        description: `Venta ${number} confirmada desde cotización ${quote.number}`,
        metadata: {
          saleNumber: number,
          source: 'QUOTE',
          quoteId: quote.id,
          itemCount: lines.length,
        },
        ipAddress: input.ipAddress ?? null,
        client: tx,
      });

      await this.auditService.record({
        userId: input.actorUserId,
        module: 'QUOTES',
        action: AuditAction.QUOTE_CONVERTED,
        entityType: 'Quote',
        entityId: quote.id,
        description: `Cotización ${quote.number} convertida en venta ${number}`,
        metadata: { quoteNumber: quote.number, saleNumber: number },
        ipAddress: input.ipAddress ?? null,
        client: tx,
      });

      const movements = await this.fetchSaleInventoryMovements(tx, created.id);
      return toSafeSale(created, movements, payments);
    });
  }

  // ==================================================================
  // Anulación
  // ==================================================================

  async cancel(input: CancelSaleInput): Promise<SafeSale> {
    const reason = this.normalizeCancellationReason(input.reason);

    return this.prisma.$transaction(async (tx) => {
      const sale = await this.lockSale(tx, input.saleId);
      if (sale.status === SaleStatus.CANCELLED) {
        throw new ConflictException('La venta ya está anulada');
      }

      // A0.3 (post-MVP, dureza de integridad fiscal/contable; ampliado en
      // la revisión previa al commit — decisión del cliente: opción B).
      // Una venta con un comprobante electrónico "bloqueante" nunca se
      // anula directamente — ni este MVP ni este bloque implementan notas
      // de crédito. Bloqueante = CREATED/SUBMITTED/SUBMISSION_FAILED (una
      // emisión o reintento todavía puede resolver a ACCEPTED) o ACCEPTED
      // (ya resuelto, sin contraparte posible en Ventas/Inventario/
      // Contabilidad). REJECTED es el ÚNICO estado que permite anular: es
      // terminal sin ningún camino de reintento (transitionToSubmitted()
      // solo acepta SUBMISSION_FAILED como origen, nunca REJECTED) y el
      // índice único parcial electronic_documents_one_primary_per_sale
      // (migration.sql, Fase 11A) garantiza que jamás exista un segundo
      // documento primario "pendiente" en paralelo — así que "sin otra
      // emisión/reintento pendiente" se cumple automáticamente para
      // REJECTED, nunca hace falta una segunda consulta.
      //
      // Verificado ANTES de cualquier mutación (stock, pagos, contabilidad,
      // Sale.status): un rechazo aquí no revierte nada porque todavía no
      // se escribió nada. Cierre de la condición de carrera con la
      // emisión: createFiscalDocument() (Fase 1 de issue()) toma el MISMO
      // lock de la venta (FOR UPDATE) antes de decidir si puede crear el
      // documento — ver su comentario para el análisis completo de ambos
      // órdenes de llegada. Una vez que existe CUALQUIER fila con un
      // estado bloqueante, esta lectura plana (sin lock adicional) ya la
      // encuentra sin ninguna ventana: toda transición de estado del
      // documento ocurre en su propia transacción ya comprometida antes
      // de que el proveedor externo se llame (nunca con una transacción
      // abierta esperando al proveedor).
      const blockingDocument = await tx.electronicDocument.findFirst({
        where: {
          saleId: sale.id,
          status: {
            in: [
              ElectronicDocumentStatus.CREATED,
              ElectronicDocumentStatus.SUBMITTED,
              ElectronicDocumentStatus.SUBMISSION_FAILED,
              ElectronicDocumentStatus.ACCEPTED,
            ],
          },
        },
        select: { id: true },
      });
      if (blockingDocument !== null) {
        throw new ConflictException(
          'No se puede anular la venta: tiene un comprobante electrónico en curso o aceptado (CREATED/SUBMITTED/SUBMISSION_FAILED/ACCEPTED; sin soporte de nota de crédito en este sistema)',
        );
      }

      // R7: un ajuste comercial confirmado (con o sin devolución física) impide anular la venta completa.
      const confirmedAdjustment = await tx.salesAdjustment.count({
        where: { saleId: sale.id, status: 'CONFIRMED' },
      });
      if (confirmedAdjustment > 0) {
        throw new ConflictException(
          'No se puede anular la venta: tiene ajustes comerciales confirmados; anúlelos primero',
        );
      }

      // Instante ÚNICO de la operación de anulación completa (Fase 8,
      // Bloque B, plan final aprobado §30/§37/§38): se calcula una sola vez
      // aquí y se reutiliza para Sale.cancelledAt, cada
      // Payment.cancelledAt cancelado en cascada, el postedAt de cada
      // reversión contable de pago, y el postedAt de la reversión contable
      // de venta — nunca instantes independientes para el mismo evento.
      const cancelledAt = new Date();

      // Fuente de verdad de la reversa: los movimientos SALE/EXIT
      // ORIGINALES, nunca el estado vigente de isInventoryTracked (D22/§38
      // del plan aprobado). Ya vienen ordenados por productId ascendente:
      // como máximo un EXIT por producto por venta (unique(saleId,productId)).
      const originalMovements = await tx.inventoryMovement.findMany({
        where: {
          referenceType: SALE_REFERENCE_TYPE,
          referenceId: sale.id,
          origin: InventoryMovementOrigin.SALE,
          movementType: InventoryMovementType.EXIT,
        },
        select: { productId: true, quantity: true, locationId: true },
        orderBy: [{ productId: 'asc' }, { id: 'asc' }],
      });

      // R2-ACT: la reversa reingresa a la ubicación del movimiento ORIGINAL
      // (un movimiento histórico sin ubicación usa MAIN/DEFAULT). Orden
      // global de bloqueos: catálogo FOR SHARE antes de bloquear productos.
      await this.stockMovementEngine.lockLocationsShared(
        tx,
        originalMovements.map((movement) => movement.locationId),
      );

      // Fase A6.2: mapa productId->SaleItem.id de ESTA venta, para revertir
      // el consumo de costo de cada movimiento (si lo tuvo) sin exigir una
      // segunda referencia polimórfica.
      const saleItemsForCancellation = await tx.saleItem.findMany({
        where: { saleId: sale.id },
        select: { id: true, productId: true },
      });
      const saleItemIdByProductId = new Map(
        saleItemsForCancellation.map((item) => [item.productId, item.id]),
      );

      for (const movement of originalMovements) {
        const reversedMovement = await this.stockMovementEngine.apply(tx, {
          productId: movement.productId,
          quantity: movement.quantity,
          movementType: InventoryMovementType.ENTRY,
          origin: InventoryMovementOrigin.SALE_CANCELLATION,
          reason: `Reversa por anulación de venta ${sale.number}`,
          notes: null,
          actorUserId: input.actorUserId,
          ipAddress: input.ipAddress ?? null,
          referenceType: SALE_REFERENCE_TYPE,
          referenceId: sale.id,
          locationId: movement.locationId ?? undefined,
        });

        const saleItemId = saleItemIdByProductId.get(movement.productId);
        if (saleItemId === undefined) {
          throw new ConflictException(
            `No se encontró el ítem de venta del producto ${movement.productId}; invariante interno roto`,
          );
        }
        await this.inventoryValuationEngine.reverseForSaleItem(tx, {
          saleItemId,
          newInventoryMovementId: reversedMovement.id,
          actorUserId: input.actorUserId,
          ipAddress: input.ipAddress ?? null,
        });
      }

      // Fase A6.2: reversión del asiento de COGS, SOLO si esta venta llegó
      // a contabilizarlo al confirmarse (al menos una línea valorizada con
      // costo > 0) — su existencia es la única fuente de verdad, nunca
      // "¿hubo líneas con Product.valuationMethod configurado?" (un
      // producto valorizado con costo exactamente 0 nunca generó este
      // asiento). reverseOriginalForSource() reutiliza EXACTAMENTE las
      // líneas ya persistidas del ORIGINAL (invertResolvedLines) — nunca
      // vuelve a resolver cuentas aquí.
      const existingCogsEntry = await tx.accountingEntry.findFirst({
        where: {
          sourceType: AccountingSourceType.COGS,
          sourceId: sale.id,
          eventType: AccountingEventType.ORIGINAL,
        },
        select: { id: true },
      });
      if (existingCogsEntry !== null) {
        await this.accountingEngine.reverseOriginalForSource(tx, {
          sourceType: AccountingSourceType.COGS,
          sourceId: sale.id,
          sourceNumber: sale.number,
          postedAt: cancelledAt,
          actorUserId: input.actorUserId,
          ipAddress: input.ipAddress ?? null,
        });
      }

      // Anula en cascada todos los pagos ACTIVE de la venta (Fase 7, Bloque
      // B) y revierte el asiento contable de cobro de cada uno (Fase 8,
      // Bloque B, dentro de PaymentEngine). El resumen de pago de Sale NO
      // se recalcula: queda congelado con sus valores previos a la
      // anulación (§44/§45 del plan aprobado); por eso NO se llama a
      // paymentEngine.recalculateSaleSummary() aquí.
      await this.paymentEngine.cancelAllActiveForSale(tx, {
        saleId: sale.id,
        saleNumber: sale.number,
        actorUserId: input.actorUserId,
        ipAddress: input.ipAddress ?? null,
        cancelledAt,
      });

      // Reversión del asiento de reconocimiento de venta (Fase 8, Bloque
      // B), SOLO si la venta tuvo actividad económica al confirmarse — una
      // venta all-zero (los cuatro montos en cero) nunca tuvo un ORIGINAL
      // que revertir (plan final aprobado, §12/§24/§35): intentar
      // revertirla sería un invariante roto, no un no-op silencioso. Una
      // venta con descuento total (subtotal>0, total=0) SÍ tuvo actividad y
      // por lo tanto SÍ se revierte (§41).
      if (
        hasSaleEconomicActivity(
          sale.subtotal,
          sale.discountAmount,
          sale.taxAmount,
          sale.total,
        )
      ) {
        await this.accountingEngine.reverseOriginalForSource(tx, {
          sourceType: AccountingSourceType.SALE,
          sourceId: sale.id,
          sourceNumber: sale.number,
          postedAt: cancelledAt,
          actorUserId: input.actorUserId,
          ipAddress: input.ipAddress ?? null,
        });
      }

      const updated = await tx.sale.update({
        where: { id: sale.id },
        data: {
          status: SaleStatus.CANCELLED,
          cancelledAt,
          cancellationReason: reason,
          cancelledByUserId: input.actorUserId,
        },
        select: SALE_DETAIL_SELECT,
      });

      await this.auditService.record({
        userId: input.actorUserId,
        module: 'SALES',
        action: AuditAction.SALE_CANCELLED,
        entityType: 'Sale',
        entityId: sale.id,
        description: `Venta ${sale.number} anulada`,
        metadata: {
          saleNumber: sale.number,
          previousStatus: SaleStatus.ACTIVE,
        },
        ipAddress: input.ipAddress ?? null,
        client: tx,
      });

      const movements = await this.fetchSaleInventoryMovements(tx, sale.id);
      return toSafeSale(updated, movements);
    });
  }

  // ==================================================================
  // Entrega
  // ==================================================================

  /**
   * Permisos por vendedor (P3): solo el dueño de la venta (o un rol sin
   * restricción de propiedad, ADMIN) puede marcarla entregada. La
   * comprobación ocurre dentro de la transacción, sobre la fila ya
   * bloqueada y antes de cualquier escritura; una venta ajena responde el
   * mismo 404 "Venta no encontrada" que una inexistente.
   */
  async markDelivered(
    input: SaleActionInput & { actorRole: SaleAccessRequester['role'] },
  ): Promise<SafeSale> {
    return this.transitionDelivery(
      input,
      (current) => {
        if (
          current === SaleDeliveryStatus.PENDING ||
          current === SaleDeliveryStatus.OBSERVED
        ) {
          return SaleDeliveryStatus.DELIVERED;
        }
        throw new ConflictException(
          'No es posible marcar la venta como entregada en su estado actual',
        );
      },
      { id: input.actorUserId, role: input.actorRole },
    );
  }

  /**
   * Permisos por vendedor (P6-D): mismo criterio exacto que markDelivered()
   * (P3) — solo el dueño de la venta (o ADMIN, sin restricción) puede
   * marcarla observada. La comprobación ocurre dentro de la transacción,
   * sobre la fila ya bloqueada y antes de cualquier escritura; una venta
   * ajena responde el mismo 404 "Venta no encontrada" que una inexistente.
   */
  async markObserved(
    input: SaleActionInput & { actorRole: SaleAccessRequester['role'] },
  ): Promise<SafeSale> {
    return this.transitionDelivery(
      input,
      (current) => {
        if (current === SaleDeliveryStatus.PENDING) {
          return SaleDeliveryStatus.OBSERVED;
        }
        throw new ConflictException(
          'No es posible marcar la venta como observada en su estado actual',
        );
      },
      { id: input.actorUserId, role: input.actorRole },
    );
  }

  /**
   * `ownershipRequester` presente: exige propiedad (assertCanOperateSale)
   * con el sellerId de la fila bloqueada, antes de cualquier efecto.
   * Ausente: comportamiento previo, sin control de propiedad.
   */
  private async transitionDelivery(
    input: SaleActionInput,
    resolveNext: (current: SaleDeliveryStatus) => SaleDeliveryStatus,
    ownershipRequester?: SaleAccessRequester,
  ): Promise<SafeSale> {
    return this.prisma.$transaction(async (tx) => {
      const sale =
        ownershipRequester === undefined
          ? await this.lockSale(tx, input.saleId)
          : await this.lockSale(tx, input.saleId, SALE_NOT_FOUND_MESSAGE);
      if (ownershipRequester !== undefined) {
        assertCanOperateSale(ownershipRequester, sale.sellerId);
      }
      if (sale.status === SaleStatus.CANCELLED) {
        throw new ConflictException(
          'No es posible cambiar el estado de entrega de una venta anulada',
        );
      }

      const previousDeliveryStatus = sale.deliveryStatus;
      const deliveryStatus = resolveNext(previousDeliveryStatus);

      const updated = await tx.sale.update({
        where: { id: sale.id },
        data: { deliveryStatus },
        select: SALE_DETAIL_SELECT,
      });

      await this.auditService.record({
        userId: input.actorUserId,
        module: 'SALES',
        action: AuditAction.SALE_DELIVERY_STATUS_CHANGED,
        entityType: 'Sale',
        entityId: sale.id,
        description: `Venta ${sale.number} cambia estado de entrega`,
        metadata: {
          saleNumber: sale.number,
          previousDeliveryStatus,
          deliveryStatus,
        },
        ipAddress: input.ipAddress ?? null,
        client: tx,
      });

      const movements = await this.fetchSaleInventoryMovements(tx, sale.id);
      return toSafeSale(updated, movements);
    });
  }

  // ==================================================================
  // Lectura
  // ==================================================================

  /**
   * Permisos por vendedor (P2): el alcance obligatorio de la policy de
   * propiedad (SELLER -> solo sus ventas; ADMIN/MANAGEMENT -> todas;
   * WAREHOUSE/desconocido -> ninguna) se combina con AND con los filtros
   * comerciales, y el MISMO `where` alimenta findMany y count. `requester`
   * es siempre el usuario autenticado (id + rol activo), nunca un dato del
   * cliente.
   */
  async list(
    query: ListSalesQuery,
    requester: SaleAccessRequester,
  ): Promise<PaginatedResult<SafeSaleListItem>> {
    const page =
      query.page !== undefined && query.page > 0
        ? Math.floor(query.page)
        : DEFAULT_PAGE;
    const limit = Math.min(
      query.limit !== undefined && query.limit > 0
        ? Math.floor(query.limit)
        : DEFAULT_LIMIT,
      MAX_LIMIT,
    );
    const skip = (page - 1) * limit;

    if (saleReadScopeWhere(requester) === null) {
      // Rol sin ningún acceso a Sale (WAREHOUSE u otro no contemplado):
      // página vacía sin tocar Prisma. Defensa en profundidad; RolesGuard
      // igualmente rechaza esto con 403 en la capa HTTP.
      return { data: [], page, limit, total: 0, totalPages: 0 };
    }

    this.assertValidDateRangeQuery(query);

    const conditions: Prisma.SaleWhereInput[] = [];
    if (query.status !== undefined) {
      conditions.push({ status: query.status });
    }
    if (query.paymentStatus !== undefined) {
      conditions.push({ paymentStatus: query.paymentStatus });
    }
    if (query.deliveryStatus !== undefined) {
      conditions.push({ deliveryStatus: query.deliveryStatus });
    }
    if (query.customerId !== undefined) {
      conditions.push({ customerId: query.customerId });
    }
    if (query.sellerId !== undefined) {
      conditions.push({ sellerId: query.sellerId });
    }
    if (query.quoteId !== undefined) {
      conditions.push({ quoteId: query.quoteId });
    }
    if (query.confirmedFrom !== undefined) {
      conditions.push({
        confirmedAt: { gte: startOfBusinessDayUtc(query.confirmedFrom) },
      });
    }
    if (query.confirmedTo !== undefined) {
      conditions.push({
        confirmedAt: { lt: endOfBusinessDayExclusiveUtc(query.confirmedTo) },
      });
    }
    const term = query.search?.trim();
    if (term !== undefined && term.length > 0) {
      conditions.push({
        OR: [
          { number: { contains: term, mode: 'insensitive' } },
          { customerName: { contains: term, mode: 'insensitive' } },
          { customerDocumentNumber: { contains: term, mode: 'insensitive' } },
        ],
      });
    }

    const requested: Prisma.SaleWhereInput =
      conditions.length > 0 ? { AND: conditions } : {};
    // Alcance obligatorio AND filtros solicitados: un sellerId ajeno (o su
    // omisión, o un OR anidado) nunca amplía lo que un SELLER puede ver.
    const where = applySaleReadScope(requester, requested);
    if (where === null) {
      return { data: [], page, limit, total: 0, totalPages: 0 };
    }

    const [rows, total] = await Promise.all([
      this.prisma.sale.findMany({
        where,
        select: SALE_LIST_SELECT,
        orderBy: [{ confirmedAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.sale.count({ where }),
    ]);

    return {
      data: rows.map(toSafeSaleListItem),
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    };
  }

  /**
   * NR-06: exportación .xlsx de GET /sales. Reutiliza `list()` TAL CUAL —
   * mismo `where`/alcance por vendedor/orden/mapper seguro — en lotes de
   * EXPORT_PAGE_SIZE, nunca una consulta ni una policy nueva. La página 1
   * ya trae el `total` real (mismo `where`): se valida el máximo de NR-06
   * ANTES de pedir cualquier página adicional o construir ningún workbook,
   * así que un resultado demasiado grande nunca produce un archivo parcial.
   * Los montos ya vienen redondeados a 2 decimales por toSafeSaleListItem
   * (Prisma.Decimal.toFixed(2)): aquí solo se convierten a number para la
   * celda de Excel, nunca se recalculan.
   */
  async exportSalesXlsx(
    query: ListSalesQuery,
    requester: SaleAccessRequester,
  ): Promise<Buffer> {
    const firstPage = await this.list(
      { ...query, page: 1, limit: EXPORT_PAGE_SIZE },
      requester,
    );
    this.excelExportService.assertWithinExportLimit(firstPage.total, 'ventas');

    const rows: SafeSaleListItem[] = [...firstPage.data];
    for (let page = 2; page <= firstPage.totalPages; page++) {
      const next = await this.list(
        { ...query, page, limit: EXPORT_PAGE_SIZE },
        requester,
      );
      rows.push(...next.data);
    }

    const columns: ExcelColumn<SafeSaleListItem>[] = [
      {
        key: 'number',
        header: 'Número',
        type: 'identifier',
        value: (r) => r.number,
      },
      {
        key: 'status',
        header: 'Estado',
        type: 'string',
        value: (r) => r.status,
      },
      {
        key: 'paymentStatus',
        header: 'Estado de pago',
        type: 'string',
        value: (r) => r.paymentStatus,
      },
      {
        key: 'deliveryStatus',
        header: 'Estado de entrega',
        type: 'string',
        value: (r) => r.deliveryStatus,
      },
      {
        key: 'customerName',
        header: 'Cliente',
        type: 'string',
        value: (r) => r.customerName,
      },
      {
        key: 'customerDocumentNumber',
        header: 'Documento del cliente',
        type: 'identifier',
        value: (r) => r.customerDocumentNumber,
      },
      {
        key: 'seller',
        header: 'Vendedor',
        type: 'string',
        value: (r) => `${r.seller.firstName} ${r.seller.lastName}`,
      },
      {
        key: 'subtotal',
        header: 'Subtotal',
        type: 'number',
        value: (r) => Number(r.subtotal),
      },
      {
        key: 'discountAmount',
        header: 'Descuento del documento',
        type: 'number',
        value: (r) => Number(r.discountAmount),
      },
      {
        key: 'taxAmount',
        header: 'IGV',
        type: 'number',
        value: (r) => Number(r.taxAmount),
      },
      {
        key: 'total',
        header: 'Total',
        type: 'number',
        value: (r) => Number(r.total),
      },
      {
        key: 'currencyCode',
        header: 'Moneda',
        type: 'string',
        value: (r) => r.currencyCode,
      },
      {
        key: 'paidAmount',
        header: 'Pagado',
        type: 'number',
        value: (r) => Number(r.paidAmount),
      },
      {
        key: 'balanceDue',
        header: 'Saldo pendiente',
        type: 'number',
        value: (r) => Number(r.balanceDue),
      },
      {
        key: 'itemCount',
        header: 'Cantidad de ítems',
        type: 'number',
        value: (r) => r.itemCount,
      },
      {
        key: 'confirmedAt',
        header: 'Fecha de confirmación',
        type: 'date',
        value: (r) => r.confirmedAt,
      },
    ];

    return this.excelExportService.buildWorkbook('Ventas', columns, rows);
  }

  /**
   * Detalle de una venta (también lo usa GET /sales/:id/print). El alcance
   * de propiedad viaja DENTRO de la consulta: una venta ajena nunca se lee
   * para un SELLER, y responde exactamente igual que una inexistente (404
   * "Venta no encontrada"). assertCanReadSale queda como defensa en
   * profundidad sobre la fila obtenida, antes de leer movimientos.
   */
  async findOne(
    saleId: string,
    requester: SaleAccessRequester,
  ): Promise<SafeSale> {
    const scope = saleReadScopeWhere(requester);
    if (scope === null) {
      throw new NotFoundException(SALE_NOT_FOUND_MESSAGE);
    }
    const sale = await this.prisma.sale.findUnique({
      where: { id: saleId, AND: [scope] },
      select: SALE_DETAIL_SELECT,
    });
    if (sale === null) {
      throw new NotFoundException(SALE_NOT_FOUND_MESSAGE);
    }
    assertCanReadSale(requester, sale.seller.id);
    const movements = await this.fetchSaleInventoryMovements(
      this.prisma,
      saleId,
    );
    return toSafeSale(sale, movements);
  }

  // ==================================================================
  // Helpers privados — locks
  // ==================================================================

  /**
   * Cliente no genérico: bloqueado con SELECT ... FOR UPDATE (nunca FOR
   * SHARE seguido de UPDATE). Público general se lee SIN el lock normal
   * (D6/D15): es una fila prácticamente inmutable (Fase 4) y bloquearla en
   * cada venta rápida la convertiría en un cuello de botella global.
   */
  private async lockCustomerForSale(
    tx: Prisma.TransactionClient,
    customerId: string,
  ): Promise<LockedCustomerRow> {
    const probe = await tx.$queryRaw<LockedCustomerRow[]>(Prisma.sql`
      SELECT
        id,
        is_generic      AS "isGeneric",
        status,
        customer_stage  AS "customerStage",
        customer_type   AS "customerType",
        document_type   AS "documentType",
        document_number AS "documentNumber",
        name,
        address,
        credit_enabled  AS "creditEnabled"
      FROM customers
      WHERE id = ${customerId}::uuid
    `);
    const probeRow = probe[0];
    if (probeRow === undefined) {
      throw new NotFoundException('El cliente no existe');
    }
    if (probeRow.isGeneric) {
      return probeRow;
    }

    const locked = await tx.$queryRaw<LockedCustomerRow[]>(Prisma.sql`
      SELECT
        id,
        is_generic      AS "isGeneric",
        status,
        customer_stage  AS "customerStage",
        customer_type   AS "customerType",
        document_type   AS "documentType",
        document_number AS "documentNumber",
        name,
        address,
        credit_enabled  AS "creditEnabled"
      FROM customers
      WHERE id = ${customerId}::uuid
      FOR UPDATE
    `);
    const lockedRow = locked[0];
    if (lockedRow === undefined) {
      throw new NotFoundException('El cliente no existe');
    }
    return lockedRow;
  }

  /**
   * Bloquea cada Product en orden ascendente determinista de productId
   * (nunca el orden de entrada del arreglo), reduciendo el riesgo de
   * deadlock entre ventas concurrentes con productos solapados. Una
   * consulta por producto: no se asume que `WHERE id IN (...)` garantice
   * el orden de adquisición del lock.
   */
  private async lockProductsForSale(
    tx: Prisma.TransactionClient,
    productIds: string[],
  ): Promise<Map<string, LockedProductRow>> {
    const uniqueSortedIds = Array.from(new Set(productIds)).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const result = new Map<string, LockedProductRow>();

    for (const productId of uniqueSortedIds) {
      const rows = await tx.$queryRaw<LockedProductRow[]>(Prisma.sql`
        SELECT
          p.id                   AS "productId",
          p.sku                  AS "sku",
          p.name                 AS "name",
          p.sale_price           AS "salePrice",
          p.is_inventory_tracked AS "isInventoryTracked",
          p.stock_current        AS "stockCurrent",
          p.status                AS "productStatus",
          c.id                    AS "categoryId",
          c.status                AS "categoryStatus",
          u.id                    AS "unitId",
          u.code                  AS "unitCode",
          u.name                  AS "unitName",
          u.abbreviation           AS "unitAbbreviation",
          u.status                AS "unitStatus",
          u.allow_decimal          AS "allowDecimal"
        FROM products p
        JOIN categories c ON c.id = p.category_id
        JOIN units u ON u.id = p.unit_id
        WHERE p.id = ${productId}::uuid
        FOR UPDATE OF p
        FOR SHARE OF c, u
      `);
      const row = rows[0];
      if (row === undefined) {
        throw new NotFoundException(`El producto ${productId} no existe`);
      }
      result.set(productId, row);
    }

    return result;
  }

  private requireLockedProduct(
    locked: Map<string, LockedProductRow>,
    productId: string,
  ): LockedProductRow {
    const row = locked.get(productId);
    if (row === undefined) {
      throw new NotFoundException(`El producto ${productId} no existe`);
    }
    return row;
  }

  private async lockQuoteForConversion(
    tx: Prisma.TransactionClient,
    quoteId: string,
  ): Promise<LockedQuoteRow> {
    const rows = await tx.$queryRaw<LockedQuoteRow[]>(Prisma.sql`
      SELECT
        id,
        number,
        status,
        customer_id               AS "customerId",
        customer_type             AS "customerType",
        customer_document_type    AS "customerDocumentType",
        customer_document_number  AS "customerDocumentNumber",
        customer_name             AS "customerName",
        customer_address          AS "customerAddress",
        seller_id                 AS "sellerId",
        issue_date                AS "issueDate",
        expiration_date           AS "expirationDate",
        subtotal,
        discount_amount           AS "discountAmount",
        tax_amount                AS "taxAmount",
        total,
        currency_code             AS "currencyCode",
        tax_enabled               AS "taxEnabled",
        tax_rate                  AS "taxRate",
        prices_include_tax        AS "pricesIncludeTax"
      FROM quotes
      WHERE id = ${quoteId}::uuid
      FOR UPDATE
    `);
    const row = rows[0];
    if (row === undefined) {
      throw new NotFoundException(QUOTE_NOT_FOUND_MESSAGE);
    }
    return row;
  }

  /**
   * Bloquea la venta (SELECT ... FOR UPDATE). Incluye `seller_id` para que
   * la comprobación de propiedad (P3) ocurra dentro de la misma transacción,
   * sobre la fila ya bloqueada. `notFoundMessage` permite que un endpoint
   * con control de propiedad responda igual para inexistente y ajena; por
   * defecto conserva el mensaje histórico.
   */
  private async lockSale(
    tx: Prisma.TransactionClient,
    saleId: string,
    notFoundMessage = 'La venta no existe',
  ): Promise<LockedSaleRow> {
    const rows = await tx.$queryRaw<LockedSaleRow[]>(Prisma.sql`
      SELECT
        id,
        number,
        status,
        seller_id AS "sellerId",
        delivery_status AS "deliveryStatus",
        subtotal,
        discount_amount AS "discountAmount",
        tax_amount AS "taxAmount",
        total
      FROM sales
      WHERE id = ${saleId}::uuid
      FOR UPDATE
    `);
    const row = rows[0];
    if (row === undefined) {
      throw new NotFoundException(notFoundMessage);
    }
    return row;
  }

  // ==================================================================
  // Helpers privados — pago inicial (Fase 7, Bloque B)
  // ==================================================================

  /**
   * Regla de estado en vivo (necesita `total` ya calculado/copiado), por eso
   * se evalúa dentro de la transacción y no en el parseo puro: la SUMA de
   * todos los pagos iniciales nunca puede superar el total de la venta.
   * Mismo mensaje y código (409) que con el pago singular existente.
   */
  private assertInitialPaymentsWithinTotal(
    totalAmount: Prisma.Decimal,
    total: Prisma.Decimal,
  ): void {
    if (totalAmount.greaterThan(total)) {
      throw new ConflictException(
        'El monto del pago inicial no puede superar el total de la venta',
      );
    }
  }

  /**
   * Registra los pagos iniciales (0..N, ya normalizados por
   * parseInitialPayments) dentro de la MISMA transacción de confirmación de
   * la venta, después del INSERT de Sale (que ya lleva el resumen de pago
   * FINAL — D1 aprobado) y antes de los movimientos de inventario. R1: cada
   * pago pasa por PaymentEngine.register() en SECUENCIA y en el orden
   * recibido (nunca Promise.all: comparten el mismo cliente transaccional);
   * si cualquiera falla, la excepción revierte la transacción completa —
   * venta, pagos anteriores del lote, asientos, stock y auditoría. Reconcilia
   * SUM(Payment ACTIVE) contra el paidAmount ya calculado como defensa en
   * profundidad (§39 del plan aprobado): un desajuste solo puede significar
   * un error interno — 409, y toda la transacción revierte. Retorna los
   * pagos listos para toSafeSale(): `created.payments` (de tx.sale.create)
   * está vacío por construcción en este punto, así que nunca se reutiliza.
   */
  private async registerInitialPayments(
    tx: Prisma.TransactionClient,
    saleId: string,
    saleNumber: string,
    payments: ParsedInitialPayment[],
    expectedPaidAmount: Prisma.Decimal,
    actorUserId: string,
    ipAddress: string | null,
  ): Promise<PaymentSafeRow[]> {
    if (payments.length === 0) {
      return [];
    }

    for (const payment of payments) {
      await this.paymentEngine.register(tx, {
        saleId,
        saleNumber,
        method: payment.method,
        amount: payment.amount,
        reference: payment.reference,
        actorUserId,
        ipAddress,
      });
    }

    const activeSum = await this.paymentEngine.sumActiveForSale(tx, saleId);
    if (!activeSum.equals(expectedPaidAmount)) {
      throw new ConflictException(
        'Inconsistencia interna en el resumen de pago al confirmar la venta',
      );
    }

    return tx.payment.findMany({
      where: { saleId },
      select: PAYMENT_SAFE_SELECT,
      orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
    });
  }

  // ==================================================================
  // Helpers privados — validación
  // ==================================================================

  /**
   * R2-B3: resuelve y bloquea (FOR SHARE, en una sola operación del motor,
   * orden determinista por id) las ubicaciones de TODAS las líneas; las
   * omitidas usan MAIN/DEFAULT. Devuelve productId -> locationId. La
   * asociación se construye sobre la lista alineada con el resultado del
   * motor, nunca sobre una lista reordenada después.
   */
  private async lockSaleLocations(
    tx: Prisma.TransactionClient,
    items: { productId: string; locationId?: string }[],
  ): Promise<Map<string, string>> {
    const resolved = await this.stockMovementEngine.lockLocationsShared(
      tx,
      items.map((item) => item.locationId ?? null),
    );
    return new Map(
      items.map((item, index) => [item.productId, resolved[index]]),
    );
  }

  /** R2-B3: una ubicación explícita solo tiene sentido para productos inventariables. */
  private assertLocationsOnlyForTrackedProducts(
    lockedProducts: Map<string, LockedProductRow>,
    items: { productId: string; locationId?: string }[],
  ): void {
    for (const item of items) {
      if (item.locationId === undefined) continue;
      const locked = this.requireLockedProduct(lockedProducts, item.productId);
      if (!locked.isInventoryTracked) {
        throw new BadRequestException(
          `El producto ${locked.sku} no controla inventario: no admite ubicación de origen`,
        );
      }
    }
  }

  /** R2-B3: indexa `locations` de la conversión; repetidos o ajenos a la cotización → 400. */
  private indexQuoteLocations(
    locations: { productId: string; locationId: string }[] | undefined,
    quoteProductIds: string[],
  ): Map<string, string> {
    const result = new Map<string, string>();
    const inQuote = new Set(quoteProductIds);
    for (const entry of locations ?? []) {
      if (result.has(entry.productId)) {
        throw new BadRequestException(
          'No se puede repetir el mismo producto en las ubicaciones de origen',
        );
      }
      if (!inQuote.has(entry.productId)) {
        throw new BadRequestException(
          `El producto ${entry.productId} no pertenece a la cotización`,
        );
      }
      result.set(entry.productId, entry.locationId);
    }
    return result;
  }

  private assertNoDuplicateProductIds(productIds: string[]): void {
    const seen = new Set<string>();
    for (const productId of productIds) {
      if (seen.has(productId)) {
        throw new BadRequestException(
          'No se puede repetir el mismo producto en la venta',
        );
      }
      seen.add(productId);
    }
  }

  private assertCustomerUsable(customer: LockedCustomerRow): void {
    if (customer.status === CustomerStatus.INACTIVE) {
      throw new ConflictException(
        'El cliente debe estar activo o bloqueado para generar una venta',
      );
    }
  }

  /**
   * Reglas de deuda (D4/D5/D19 del plan aprobado): sin Payment en la Fase 6,
   * nunca se inventa dinero recibido. NR-02A añade la condición de
   * creditEnabled, evaluada DESPUÉS de isGeneric/BLOCKED (que ya lanzan por
   * su cuenta): solo puede alcanzarla un cliente identificado ACTIVE, el
   * único caso para el que creditEnabled tiene significado real. Sin
   * límite monetario ni vencimiento: fuera de alcance de NR-02A.
   */
  private assertCustomerDebtRules(
    customer: LockedCustomerRow,
    balanceDue: Prisma.Decimal,
  ): void {
    if (customer.isGeneric && balanceDue.greaterThan(0)) {
      throw new ConflictException(
        'El cliente "Público general" no puede generar una venta con saldo pendiente',
      );
    }
    if (
      customer.status === CustomerStatus.BLOCKED &&
      balanceDue.greaterThan(0)
    ) {
      throw new ConflictException(
        'Un cliente bloqueado no puede generar una venta con saldo pendiente',
      );
    }
    if (
      !customer.isGeneric &&
      !customer.creditEnabled &&
      balanceDue.greaterThan(0)
    ) {
      throw new ConflictException(
        'Este cliente no tiene crédito habilitado: no puede generar una venta con saldo pendiente',
      );
    }
  }

  private validateProductEligibility(locked: LockedProductRow): void {
    if (locked.productStatus !== ProductStatus.ACTIVE) {
      throw new ConflictException(
        `El producto ${locked.sku} debe estar activo`,
      );
    }
    if (locked.categoryStatus !== CategoryStatus.ACTIVE) {
      throw new ConflictException(
        `La categoría del producto ${locked.sku} debe estar activa`,
      );
    }
    if (locked.unitStatus !== UnitStatus.ACTIVE) {
      throw new ConflictException(
        `La unidad del producto ${locked.sku} debe estar activa`,
      );
    }
  }

  private assertSufficientStock(
    locked: LockedProductRow,
    quantity: Prisma.Decimal,
  ): void {
    if (locked.isInventoryTracked && locked.stockCurrent.lessThan(quantity)) {
      throw new ConflictException(
        `Stock insuficiente para el producto ${locked.sku}`,
      );
    }
  }

  /**
   * Solo para conversión de cotización (§14/§28 del plan aprobado): a
   * diferencia de una venta directa (donde una cantidad incompatible con
   * allowDecimal es un payload malformado, 400), aquí la cantidad ya era
   * históricamente válida cuando se creó la cotización — el conflicto es
   * que el catálogo VIGENTE cambió después, así que es 409, no 400.
   */
  private assertCurrentAllowDecimalForConversion(
    quantity: Prisma.Decimal,
    allowDecimal: boolean,
    sku: string,
  ): void {
    if (!allowDecimal && !quantity.isInteger()) {
      throw new ConflictException(
        `La unidad vigente del producto ${sku} ya no admite cantidades fraccionarias como las de la cotización original`,
      );
    }
  }

  private normalizeCancellationReason(reason: string): string {
    if (typeof reason !== 'string') {
      throw new BadRequestException('El motivo de anulación es obligatorio');
    }
    const trimmed = reason.trim();
    if (trimmed.length === 0) {
      throw new BadRequestException(
        'El motivo de anulación no puede estar vacío',
      );
    }
    if (trimmed.length > CANCELLATION_REASON_MAX_LENGTH) {
      throw new BadRequestException(
        `El motivo de anulación no puede superar los ${CANCELLATION_REASON_MAX_LENGTH} caracteres`,
      );
    }
    return trimmed;
  }

  private assertValidDateRangeQuery(query: ListSalesQuery): void {
    if (
      query.confirmedFrom !== undefined &&
      !isValidDateOnly(query.confirmedFrom)
    ) {
      throw new BadRequestException(
        'confirmedFrom debe ser una fecha válida en formato YYYY-MM-DD',
      );
    }
    if (
      query.confirmedTo !== undefined &&
      !isValidDateOnly(query.confirmedTo)
    ) {
      throw new BadRequestException(
        'confirmedTo debe ser una fecha válida en formato YYYY-MM-DD',
      );
    }
    if (
      query.confirmedFrom !== undefined &&
      query.confirmedTo !== undefined &&
      query.confirmedFrom > query.confirmedTo
    ) {
      throw new BadRequestException(
        'confirmedFrom no puede ser posterior a confirmedTo',
      );
    }
  }

  // ==================================================================
  // Helpers privados — inventario / auditoría auxiliares
  // ==================================================================

  /**
   * Solo ítems con Product.isInventoryTracked VIGENTE=true, en orden
   * ascendente de productId (mismo orden que el lock, D24/D25). Cada
   * llamada relockea la misma fila ya tomada FOR UPDATE por
   * lockProductsForSale (reentrante dentro de la misma transacción, sin
   * costo adicional real).
   *
   * Fase A6.2: tras cada salida física, consume costo vía
   * InventoryValuationEngine.recordSaleConsumption() — no-op (null) si el
   * producto no tiene Product.valuationMethod configurado, cero cambio de
   * comportamiento. Cuando SÍ consume costo, resuelve la ÚNICA cuenta
   * histórica de inventario que respalda el pool consumido
   * (resolveHistoricalInventoryAccountForProduct) y bloquea (409) ANTES de
   * cualquier posteo si es ambigua/incompatible/sin configurar — nunca
   * adivina (CLAUDE.md A6.2 §5). Al cierre, si CUALQUIER línea consumió
   * costo, postea UN solo asiento de COGS para toda la venta (agrupado por
   * cuenta de inventario real, varios productos pueden compartir cuenta).
   */
  private async applyOutboundMovements(
    tx: Prisma.TransactionClient,
    saleId: string,
    saleNumber: string,
    lines: SaleItemLine[],
    createdItems: { id: string; productId: string }[],
    postedAt: Date,
    actorUserId: string,
    ipAddress: string | null,
  ): Promise<void> {
    const trackedLines = lines
      .filter((line) => line.isInventoryTracked)
      .sort((a, b) =>
        a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0,
      );
    const saleItemIdByProductId = new Map(
      createdItems.map((item) => [item.productId, item.id]),
    );

    const inventoryAmountByAccountId = new Map<string, Prisma.Decimal>();
    const accountResolutionCache = new Map<
      string,
      { accountId: string } | null
    >();

    for (const line of trackedLines) {
      let movement: { id: string };
      try {
        movement = await this.stockMovementEngine.apply(tx, {
          productId: line.productId,
          quantity: line.quantity,
          movementType: InventoryMovementType.EXIT,
          origin: InventoryMovementOrigin.SALE,
          reason: `Salida por venta ${saleNumber}`,
          notes: null,
          actorUserId,
          ipAddress,
          referenceType: SALE_REFERENCE_TYPE,
          referenceId: saleId,
          locationId: line.locationId ?? undefined,
        });
      } catch (error) {
        throw await this.describeInsufficientLocationStock(tx, error, line);
      }

      const saleItemId = saleItemIdByProductId.get(line.productId);
      if (saleItemId === undefined) {
        throw new ConflictException(
          `No se encontró el ítem de venta del producto ${line.productId}; invariante interno roto`,
        );
      }

      const consumption =
        await this.inventoryValuationEngine.recordSaleConsumption(tx, {
          productId: line.productId,
          inventoryMovementId: movement.id,
          saleItemId,
          quantity: line.quantity,
          actorUserId,
          ipAddress,
        });
      if (consumption === null) {
        // Producto sin Product.valuationMethod configurado: cero cambio de
        // comportamiento, sin ningún efecto de costeo.
        continue;
      }

      let resolution = accountResolutionCache.get(line.productId);
      if (resolution === undefined) {
        resolution = await resolveHistoricalInventoryAccountForProduct(
          tx,
          line.productId,
        );
        accountResolutionCache.set(line.productId, resolution);
      }
      if (resolution === null) {
        throw new ConflictException(
          `No se puede costear la venta: el producto ${line.productSku} no tiene una cuenta contable de inventario histórica consistente o configurada para el costo de ventas`,
        );
      }

      inventoryAmountByAccountId.set(
        resolution.accountId,
        (inventoryAmountByAccountId.get(resolution.accountId) ?? ZERO).plus(
          consumption.totalCost,
        ),
      );
    }

    if (inventoryAmountByAccountId.size > 0) {
      await this.accountingEngine.postCogsRecognition(tx, {
        saleId,
        saleNumber,
        postedAt,
        inventoryLines: Array.from(inventoryAmountByAccountId.entries()).map(
          ([accountId, amount]) => ({ accountId, amount }),
        ),
        actorUserId,
        ipAddress,
      });
    }
  }

  /**
   * R2-B3: el motor sigue siendo la validación AUTORITATIVA. Solo enriquece
   * el mensaje de su 409 de stock insuficiente con el producto y la
   * ubicación (consulta únicamente en el camino de error; la transacción
   * se revierte igual). Cualquier otro error se relanza sin cambios.
   */
  private async describeInsufficientLocationStock(
    tx: Prisma.TransactionClient,
    error: unknown,
    line: SaleItemLine,
  ): Promise<unknown> {
    if (
      !(error instanceof ConflictException) ||
      !error.message.startsWith('Stock insuficiente') ||
      line.locationId === null
    ) {
      return error;
    }
    try {
      const location = await tx.warehouseLocation.findUnique({
        where: { id: line.locationId },
        select: { code: true, warehouse: { select: { code: true } } },
      });
      if (location !== null) {
        return new ConflictException(
          `Stock insuficiente para el producto ${line.productSku} en la ubicación ${location.warehouse.code}/${location.code}`,
        );
      }
    } catch {
      // Conserva el mensaje original del motor.
    }
    return error;
  }

  /** Promueve PROSPECT->CUSTOMER dentro de la MISMA transacción (D6/D20). Nunca llama a CustomersService.convertToCustomer(). */
  private async promoteProspectIfNeeded(
    tx: Prisma.TransactionClient,
    customer: LockedCustomerRow,
    actorUserId: string,
    ipAddress: string | null,
  ): Promise<void> {
    if (
      customer.isGeneric ||
      customer.customerStage !== CustomerStage.PROSPECT
    ) {
      return;
    }

    await tx.customer.update({
      where: { id: customer.id },
      data: { customerStage: CustomerStage.CUSTOMER },
    });

    await this.auditService.record({
      userId: actorUserId,
      module: 'CUSTOMERS',
      action: AuditAction.CUSTOMER_STAGE_CHANGED,
      entityType: 'Customer',
      entityId: customer.id,
      description: `Cliente ${customer.id} convertido de prospecto a cliente`,
      metadata: {
        previousStage: CustomerStage.PROSPECT,
        customerStage: CustomerStage.CUSTOMER,
      },
      ipAddress,
      client: tx,
    });
  }

  /**
   * Segunda consulta independiente (§53 del plan aprobado): Sale no puede
   * `include` InventoryMovement porque la referencia es polimórfica
   * (referenceType/referenceId como texto, sin FK). Orden determinista
   * createdAt ASC, id ASC.
   */
  private async fetchSaleInventoryMovements(
    client: PrismaExecutionClient,
    saleId: string,
  ): Promise<SaleInventoryMovementRow[]> {
    return client.inventoryMovement.findMany({
      where: {
        referenceType: SALE_REFERENCE_TYPE,
        referenceId: saleId,
        origin: {
          in: [
            InventoryMovementOrigin.SALE,
            InventoryMovementOrigin.SALE_CANCELLATION,
          ],
        },
      },
      select: SALE_INVENTORY_MOVEMENT_SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }
}
