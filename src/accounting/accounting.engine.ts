import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import {
  Account,
  AccountingEventType,
  AccountingSourceType,
  AccountingSystemKey,
  AccountStatus,
  Prisma,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { ACCOUNTING_DESTINATION_TO_SYSTEM_KEY } from './constants/accounting.constants';
import {
  parseAccountingDateOnly,
  resolveAccountingDateParts,
} from './accounting-period.utils';
import {
  assertLinesBalanced,
  assertValidAccountingDescription,
  buildCogsOriginalDescription,
  buildCogsReversalDescription,
  buildManualReversalDescription,
  buildPaymentCollectionLines,
  buildPaymentOriginalDescription,
  buildPaymentReversalDescription,
  buildPurchaseReceiptReclassificationReversalDescription,
  buildPurchaseReversalDescription,
  buildSaleOriginalDescription,
  buildSaleRecognitionLines,
  buildSaleReversalDescription,
  buildSupplierPaymentReversalDescription,
  hasSaleEconomicActivity,
  invertResolvedLines,
} from './accounting-calculator';
import {
  PostCogsRecognitionCommand,
  PostGenericEntryCommand,
  PostClosingEntryCommand,
  PostManualEntryCommand,
  PostPaymentCollectionCommand,
  PostPurchaseReceiptReclassificationCommand,
  PostPurchaseRecognitionCommand,
  PostSaleRecognitionCommand,
  PostSupplierPaymentCollectionCommand,
  ReverseOriginalForSourceCommand,
} from './types/accounting-command';
import {
  AccountingLineInput,
  ResolvedAccountingLine,
} from './types/accounting-line';
import { PostedAccountingEntry } from './types/posted-accounting-entry';
import {
  AccountingMappingMissingException,
  FiscalYearClosedException,
  PeriodClosedException,
} from './accounting-errors';

const ACCOUNTING_ENTRY_RESULT_SELECT = {
  id: true,
  sourceType: true,
  sourceId: true,
  eventType: true,
  journalNumber: true,
  accountingDate: true,
} satisfies Prisma.AccountingEntrySelect;

/**
 * Único propietario de la escritura de AccountingEntry/AccountingEntryLine
 * y de su AuditLog (mismo criterio que StockMovementEngine/PaymentEngine).
 * Nunca abre transacción propia ni inyecta PrismaService: `tx` es siempre
 * la transacción del llamador (PaymentEngine para el cobro inicial/
 * posterior y sus anulaciones; SalesService para el reconocimiento de
 * venta y su reversión al anular). Resuelve las seis cuentas de sistema
 * fijas exclusivamente por AccountingSystemKey — nunca por nombre ni por
 * UUID hardcodeado (plan final aprobado, §7) — y jamás actualiza
 * Sale.paidAmount/balanceDue/paymentStatus/Payment.status/
 * Product.stockCurrent: es historia financiera aguas abajo, nunca la
 * fuente de verdad de esos campos.
 */
@Injectable()
export class AccountingEngine {
  constructor(private readonly auditService: AuditService) {}

  /**
   * Reconocimiento contable de una venta confirmada. No-op documentado
   * (retorna null, no crea nada) cuando la venta no tiene actividad
   * económica alguna (los cuatro montos en cero) — plan final aprobado,
   * §12/§20/§35. Una venta con descuento total (subtotal>0,
   * discountAmount=subtotal, total=0) SÍ produce un asiento (§36).
   */
  async postSaleRecognition(
    tx: Prisma.TransactionClient,
    command: PostSaleRecognitionCommand,
  ): Promise<PostedAccountingEntry | null> {
    if (
      !hasSaleEconomicActivity(
        command.subtotal,
        command.discountAmount,
        command.taxAmount,
        command.total,
      )
    ) {
      return null;
    }

    const lines = buildSaleRecognitionLines(
      command.subtotal,
      command.discountAmount,
      command.taxAmount,
      command.total,
    );

    return this.postOriginal(tx, {
      sourceType: AccountingSourceType.SALE,
      sourceId: command.saleId,
      description: buildSaleOriginalDescription(command.saleNumber),
      postedAt: command.postedAt,
      actorUserId: command.actorUserId,
      ipAddress: command.ipAddress,
      lines,
    });
  }

  /**
   * Reconocimiento contable de un cobro (pago inicial embebido en la
   * confirmación de una venta, o pago posterior). Ningún Payment de monto
   * 0 puede existir (invariante de la Fase 7), así que este método siempre
   * produce exactamente dos líneas — nunca un no-op.
   */
  async postPaymentCollection(
    tx: Prisma.TransactionClient,
    command: PostPaymentCollectionCommand,
  ): Promise<PostedAccountingEntry> {
    const lines = buildPaymentCollectionLines(
      command.accountingDestination,
      command.amount,
    );

    return this.postOriginal(tx, {
      sourceType: AccountingSourceType.PAYMENT,
      sourceId: command.paymentId,
      description: buildPaymentOriginalDescription(command.saleNumber),
      postedAt: command.postedAt,
      actorUserId: command.actorUserId,
      ipAddress: command.ipAddress,
      lines,
    });
  }

  /**
   * Contabiliza DEFINITIVAMENTE un borrador de asiento manual (Fase
   * A4.4) — único punto donde un ManualJournalDraft se convierte en una
   * fila real de AccountingEntry. A diferencia de postSaleRecognition/
   * postPaymentCollection:
   *   - Las cuentas se resuelven por `accountId` real (A4.3: el
   *     ACCOUNTANT elige la cuenta directamente del plan de cuentas),
   *     nunca por `systemKey` — ver resolveManualAccounts().
   *   - La fecha contable es la EXPLÍCITA del borrador (A4.4: "use the
   *     explicitly selected accounting date"), nunca derivada de
   *     `postedAt` — ver parseAccountingDateOnly().
   *   - El periodo debe existir y estar OPEN de antemano, salvo que sea
   *     el mes de negocio EN CURSO (mismo criterio de auto-creación ya
   *     usado por el posteo comercial) — ver
   *     resolveOpenPeriodIdForExplicitDate(): nunca se crea un periodo
   *     histórico arbitrario a partir de una fecha manual.
   * `sourceId` = `command.draftId`: el índice único parcial
   * accounting_entries_one_original_per_source (migration.sql, sin
   * código nuevo) ya impide por sí solo que un mismo borrador se
   * contabilice dos veces, incluso bajo una carrera que lograra evadir
   * el lock de fila que ManualJournalEntriesService sostiene sobre el
   * borrador.
   */
  async postManualEntry(
    tx: Prisma.TransactionClient,
    command: PostManualEntryCommand,
  ): Promise<PostedAccountingEntry> {
    assertValidAccountingDescription(command.description);

    const manualKind = command.entryKind ?? 'STANDARD';
    if (manualKind === 'CLOSING_RESULT' || manualKind === 'CLOSING_TRANSFER') {
      throw new InternalServerErrorException(
        'Un asiento manual no puede ser de cierre: use postClosingEntry()',
      );
    }
    const manualSourceType =
      manualKind === 'OPENING'
        ? AccountingSourceType.OPENING
        : AccountingSourceType.MANUAL;

    const existing = await tx.accountingEntry.findFirst({
      where: {
        sourceType: manualSourceType,
        sourceId: command.draftId,
        eventType: AccountingEventType.ORIGINAL,
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw new ConflictException(
        'Este borrador ya fue contabilizado anteriormente',
      );
    }

    const accountsById = await this.resolveManualAccounts(
      tx,
      command.lines.map((line) => line.accountId),
    );
    const resolvedLines: ResolvedAccountingLine[] = command.lines.map(
      (line) => ({
        accountId: this.requireManualAccount(accountsById, line.accountId).id,
        debitAmount: line.debitAmount,
        creditAmount: line.creditAmount,
      }),
    );
    // Defensa en profundidad: el servicio llamador (ManualJournalEntriesService)
    // ya valida este mismo cuadre con la misma función, traducido a
    // BadRequestException (400, un error de negocio del ACCOUNTANT) —
    // esto nunca debería fallar aquí; si lo hace, es un invariante
    // interno roto (500), no una entrada de usuario malformada que ya
    // debió rechazarse antes de llegar al motor.
    assertLinesBalanced(resolvedLines);

    const { accountingDate, year, month } = parseAccountingDateOnly(
      command.accountingDateOnly,
    );
    const periodId = await this.resolveOpenPeriodIdForExplicitDate(
      tx,
      year,
      month,
    );
    const journalNumber = await this.incrementJournalNumber(
      tx,
      periodId,
      year,
      month,
    );

    const created = await tx.accountingEntry.create({
      data: {
        sourceType: manualSourceType,
        sourceId: command.draftId,
        entryKind: manualKind,
        relatedEntryId: command.relatedEntryId ?? null,
        touchesControlAccount:
          manualSourceType === AccountingSourceType.MANUAL
            ? await this.accountsTouchControl(
                tx,
                resolvedLines.map((l) => l.accountId),
              )
            : false,
        eventType: AccountingEventType.ORIGINAL,
        description: command.description,
        postedAt: new Date(),
        accountingDate,
        periodId,
        journalNumber,
        createdByUserId: command.actorUserId,
        lineCount: resolvedLines.length,
        lines: {
          create: resolvedLines.map((line) => ({
            accountId: line.accountId,
            debitAmount: line.debitAmount,
            creditAmount: line.creditAmount,
          })),
        },
      },
      select: ACCOUNTING_ENTRY_RESULT_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'ACCOUNTING',
      action: AuditAction.ACCOUNTING_ENTRY_POSTED,
      entityType: 'AccountingEntry',
      entityId: created.id,
      description: command.description,
      metadata: {
        entryId: created.id,
        sourceType: created.sourceType,
        sourceId: created.sourceId,
        eventType: created.eventType,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    return created;
  }

  /**
   * Contabiliza DEFINITIVAMENTE una factura de compra confirmada (Fase
   * A5.2a) — único punto donde una PurchaseInvoice produce una fila real
   * de AccountingEntry (sourceType=PURCHASE). A diferencia de
   * postManualEntry() (cuentas elegidas a mano por el ACCOUNTANT), aquí
   * las líneas llegan YA resueltas por AccountingSystemKey — el destino
   * contable de cada línea es sistemático, decidido por
   * PurchasePurpose a través de un mapeo fijo (PURCHASE_PURPOSE_TO_SYSTEM_KEY
   * en purchase-invoice-calculator.ts), nunca un accountId discrecional.
   * Igual que postManualEntry(): fecha contable EXPLÍCITA (nunca derivada
   * de un instante) y mismo criterio de periodo (existente y OPEN, o
   * auto-creado solo si es el mes de negocio EN CURSO) — se reutiliza
   * resolveOpenPeriodIdForExplicitDate() sin duplicar esa lógica.
   *
   * A diferencia de resolveAccounts() (cuentas de SISTEMA ya activadas,
   * cuya ausencia es corrupción de configuración del servidor, 500): un
   * AccountingSystemKey de compra sin mapeo real todavía (ACCOUNTS_PAYABLE/
   * VAT_RECEIVABLE/PURCHASE_*, Fase A5.2a) es un estado de configuración
   * incompleta ESPERADO mientras el contador no lo haya aprobado y
   * activado — por eso resolvePurchaseDestinationAccounts() falla con
   * ConflictException (409 "mapeo contable no configurado"), nunca con el
   * 500 de resolveAccounts(). `creditableTaxAmount=0` en todas las líneas
   * NUNCA se interpreta como "no se requiere mapeo": ACCOUNTS_PAYABLE
   * sigue siendo obligatorio para cualquier compra, y cada
   * PURCHASE_* presente en las líneas se exige igual sin importar el
   * monto resultante.
   *
   * `sourceId` = `command.purchaseInvoiceId`: el mismo índice único
   * parcial accounting_entries_one_original_per_source (sin código nuevo)
   * impide por sí solo una doble contabilización.
   */
  async postPurchaseRecognition(
    tx: Prisma.TransactionClient,
    command: PostPurchaseRecognitionCommand,
  ): Promise<PostedAccountingEntry> {
    assertValidAccountingDescription(command.description);

    const existing = await tx.accountingEntry.findFirst({
      where: {
        sourceType: AccountingSourceType.PURCHASE,
        sourceId: command.purchaseInvoiceId,
        eventType: AccountingEventType.ORIGINAL,
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw new ConflictException(
        'Esta factura de compra ya fue contabilizada anteriormente',
      );
    }

    const accountsBySystemKey = await this.resolvePurchaseDestinationAccounts(
      tx,
      command.lines
        .map((line) => line.systemKey)
        .filter((key): key is AccountingSystemKey => key !== undefined),
    );
    // R7: cuentas de categorías de gasto (líneas por accountId): deben ser de gasto/costo, activas y de movimiento.
    const explicitIds = Array.from(
      new Set(
        command.lines
          .map((line) => line.accountId)
          .filter((id): id is string => id !== undefined),
      ),
    );
    const explicitAccounts =
      explicitIds.length > 0
        ? await tx.account.findMany({ where: { id: { in: explicitIds } } })
        : [];
    for (const id of explicitIds) {
      const account = explicitAccounts.find((a) => a.id === id);
      if (
        account === undefined ||
        account.status !== AccountStatus.ACTIVE ||
        !account.isPostable ||
        !['EXPENSE', 'COST'].includes(account.type)
      ) {
        throw new ConflictException(
          'La cuenta de la categoría de gasto ya no es válida (debe ser de gasto o costo, activa y de movimiento)',
        );
      }
    }
    const resolvedLines: ResolvedAccountingLine[] = command.lines.map(
      (line) => ({
        accountId:
          line.accountId ??
          this.requirePurchaseAccount(
            accountsBySystemKey,
            line.systemKey as AccountingSystemKey,
          ).id,
        debitAmount: line.debitAmount,
        creditAmount: line.creditAmount,
      }),
    );
    // Defensa en profundidad: PurchaseInvoicesService ya valida este mismo
    // cuadre al construir `command.lines` (buildPurchaseRecognitionLines()
    // garantiza el balance por construcción) — esto nunca debería fallar
    // aquí; si lo hace, es un invariante interno roto (500), no una
    // entrada de usuario malformada que ya debió rechazarse antes.
    assertLinesBalanced(resolvedLines);

    const { accountingDate, year, month } = parseAccountingDateOnly(
      command.accountingDateOnly,
    );
    const periodId = await this.resolveOpenPeriodIdForExplicitDate(
      tx,
      year,
      month,
    );
    const journalNumber = await this.incrementJournalNumber(
      tx,
      periodId,
      year,
      month,
    );

    const created = await tx.accountingEntry.create({
      data: {
        sourceType: AccountingSourceType.PURCHASE,
        sourceId: command.purchaseInvoiceId,
        eventType: AccountingEventType.ORIGINAL,
        description: command.description,
        postedAt: new Date(),
        accountingDate,
        periodId,
        journalNumber,
        createdByUserId: command.actorUserId,
        lineCount: resolvedLines.length,
        lines: {
          create: resolvedLines.map((line) => ({
            accountId: line.accountId,
            debitAmount: line.debitAmount,
            creditAmount: line.creditAmount,
          })),
        },
      },
      select: ACCOUNTING_ENTRY_RESULT_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'ACCOUNTING',
      action: AuditAction.ACCOUNTING_ENTRY_POSTED,
      entityType: 'AccountingEntry',
      entityId: created.id,
      description: command.description,
      metadata: {
        entryId: created.id,
        sourceType: created.sourceType,
        sourceId: created.sourceId,
        eventType: created.eventType,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    return created;
  }

  /**
   * Contabiliza DEFINITIVAMENTE una reclasificación por recepción física de
   * compra (Fase A5.2b) — ÚNICO punto donde una PurchaseReceipt produce una
   * fila real de AccountingEntry (sourceType=PURCHASE_RECEIPT). Siempre
   * OPCIONAL: PurchaseReceiptsService solo llama a este método cuando al
   * menos una línea recibida referencia una cuenta de destino configurada
   * como tránsito (Account.receiptReclassificationTargetAccountId); cuando
   * ninguna lo está (el caso predeterminado y seguro mientras no exista una
   * decisión del contador), este método nunca se invoca y la recepción no
   * tiene ningún efecto contable.
   *
   * A diferencia de postPurchaseRecognition() (sistemático, resuelto por
   * AccountingSystemKey): `lines` llega YA resuelto por `accountId` real,
   * mismo criterio que postManualEntry() — PurchaseReceiptsService ya
   * decidió, cuenta por cuenta, el par origen/destino exacto y ya verificó
   * que la cuenta de origen coincide con la que el asiento PURCHASE
   * original de la factura realmente debitó (nunca una resolución nueva
   * por systemKey aquí, que podría apuntar a una cuenta distinta si el
   * mapeo se reasignó después de confirmar la factura).
   *
   * `sourceId` = `command.purchaseReceiptId`, nunca el de la factura: el
   * mismo índice único parcial accounting_entries_one_original_per_source
   * (sin código nuevo) impide por sí solo una doble reclasificación de la
   * misma recepción, y cancelar una recepción revierte EXCLUSIVAMENTE este
   * asiento — jamás el PURCHASE original de la factura.
   */
  async postPurchaseReceiptReclassification(
    tx: Prisma.TransactionClient,
    command: PostPurchaseReceiptReclassificationCommand,
  ): Promise<PostedAccountingEntry> {
    assertValidAccountingDescription(command.description);

    const existing = await tx.accountingEntry.findFirst({
      where: {
        sourceType: AccountingSourceType.PURCHASE_RECEIPT,
        sourceId: command.purchaseReceiptId,
        eventType: AccountingEventType.ORIGINAL,
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw new ConflictException(
        'Esta recepción ya fue reclasificada contablemente antes',
      );
    }

    const accountsById = await this.resolveManualAccounts(
      tx,
      command.lines.map((line) => line.accountId),
    );
    const resolvedLines: ResolvedAccountingLine[] = command.lines.map(
      (line) => ({
        accountId: this.requireManualAccount(accountsById, line.accountId).id,
        debitAmount: line.debitAmount,
        creditAmount: line.creditAmount,
      }),
    );
    // Defensa en profundidad: PurchaseReceiptsService ya construye estas
    // líneas balanceadas por pares origen/destino de igual monto — esto
    // nunca debería fallar aquí; si lo hace, es un invariante interno roto
    // (500), no una entrada de usuario malformada.
    assertLinesBalanced(resolvedLines);

    const { accountingDate, year, month } = parseAccountingDateOnly(
      command.accountingDateOnly,
    );
    const periodId = await this.resolveOpenPeriodIdForExplicitDate(
      tx,
      year,
      month,
    );
    const journalNumber = await this.incrementJournalNumber(
      tx,
      periodId,
      year,
      month,
    );

    const created = await tx.accountingEntry.create({
      data: {
        sourceType: AccountingSourceType.PURCHASE_RECEIPT,
        sourceId: command.purchaseReceiptId,
        eventType: AccountingEventType.ORIGINAL,
        description: command.description,
        postedAt: new Date(),
        accountingDate,
        periodId,
        journalNumber,
        createdByUserId: command.actorUserId,
        lineCount: resolvedLines.length,
        lines: {
          create: resolvedLines.map((line) => ({
            accountId: line.accountId,
            debitAmount: line.debitAmount,
            creditAmount: line.creditAmount,
          })),
        },
      },
      select: ACCOUNTING_ENTRY_RESULT_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'ACCOUNTING',
      action: AuditAction.ACCOUNTING_ENTRY_POSTED,
      entityType: 'AccountingEntry',
      entityId: created.id,
      description: command.description,
      metadata: {
        entryId: created.id,
        sourceType: created.sourceType,
        sourceId: created.sourceId,
        eventType: created.eventType,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    return created;
  }

  /**
   * Contabiliza DEFINITIVAMENTE un pago a proveedor (Fase A5.3) — único
   * punto donde un SupplierPayment produce una fila real de AccountingEntry
   * (sourceType=SUPPLIER_PAYMENT). A diferencia de postPaymentCollection()
   * (cobro de cliente, ambos lados sistemáticos por systemKey): el lado
   * CASH/BANK SÍ se resuelve por AccountingSystemKey (igual que el cobro de
   * cliente: cuentas de sistema originales, 500 si faltan), pero el lado de
   * PASIVO llega YA resuelto por `accountId` real —
   * SupplierPaymentsService ya determinó, factura por factura, cuál cuenta
   * acreditó realmente su asiento PURCHASE original (nunca el mapeo VIGENTE
   * de ACCOUNTS_PAYABLE) y ya agrupó los montos por esa cuenta histórica.
   * Nunca vuelve a reconocer la compra ni el IGV, nunca toca inventario.
   *
   * `sourceId` = `command.supplierPaymentId`: el mismo índice único parcial
   * accounting_entries_one_original_per_source (sin código nuevo) impide
   * por sí solo una doble contabilización.
   */
  async postSupplierPaymentCollection(
    tx: Prisma.TransactionClient,
    command: PostSupplierPaymentCollectionCommand,
  ): Promise<PostedAccountingEntry> {
    assertValidAccountingDescription(command.description);

    const existing = await tx.accountingEntry.findFirst({
      where: {
        sourceType: AccountingSourceType.SUPPLIER_PAYMENT,
        sourceId: command.supplierPaymentId,
        eventType: AccountingEventType.ORIGINAL,
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw new ConflictException(
        'Este pago a proveedor ya fue contabilizado anteriormente',
      );
    }

    const cashBankSystemKey =
      ACCOUNTING_DESTINATION_TO_SYSTEM_KEY[command.accountingDestination];
    let cashBankAccount: Account;
    if (command.creditAccountId !== undefined) {
      const byId = await this.resolveManualAccounts(tx, [
        command.creditAccountId,
      ]);
      cashBankAccount = this.requireManualAccount(
        byId,
        command.creditAccountId,
      );
    } else {
      const systemAccounts = await this.resolveAccounts(tx, [
        cashBankSystemKey,
      ]);
      cashBankAccount = this.requireAccount(systemAccounts, cashBankSystemKey);
    }

    const liabilityAccountsById = await this.resolveManualAccounts(
      tx,
      command.liabilityLines.map((line) => line.accountId),
    );
    const totalAmount = command.liabilityLines.reduce(
      (sum, line) => sum.plus(line.amount),
      new Prisma.Decimal(0),
    );
    // R4: diferencia de cambio realizada (pagado - valor en libros), en la
    // moneda de la empresa. >0 pérdida (Debe), <0 ganancia (Haber).
    const fxDifference = command.fxDifferenceAmount ?? new Prisma.Decimal(0);
    let fxAccount: Account | null = null;
    if (!fxDifference.equals(0)) {
      const fxKey = fxDifference.greaterThan(0)
        ? AccountingSystemKey.FX_LOSS_REALIZED
        : AccountingSystemKey.FX_GAIN_REALIZED;
      // Sin mapeo: 409 controlado (estado esperado hasta que ADMIN lo asigne);
      // la transacción completa se revierte: nunca un pago registrado a medias.
      const fxAccounts = await this.resolvePurchaseDestinationAccounts(tx, [
        fxKey,
      ]);
      fxAccount = this.requirePurchaseAccount(fxAccounts, fxKey);
    }
    // Lo efectivamente pagado (moneda de la empresa) = valor en libros + diferencia.
    const paidBaseAmount = totalAmount.plus(fxDifference);
    const resolvedLines: ResolvedAccountingLine[] = [
      ...command.liabilityLines.map((line) => ({
        accountId: this.requireManualAccount(
          liabilityAccountsById,
          line.accountId,
        ).id,
        debitAmount: line.amount,
        creditAmount: new Prisma.Decimal(0),
      })),
      ...(fxAccount !== null && fxDifference.greaterThan(0)
        ? [
            {
              accountId: fxAccount.id,
              debitAmount: fxDifference,
              creditAmount: new Prisma.Decimal(0),
            },
          ]
        : []),
      {
        accountId: cashBankAccount.id,
        debitAmount: new Prisma.Decimal(0),
        creditAmount: paidBaseAmount,
      },
      ...(fxAccount !== null && fxDifference.lessThan(0)
        ? [
            {
              accountId: fxAccount.id,
              debitAmount: new Prisma.Decimal(0),
              creditAmount: fxDifference.negated(),
            },
          ]
        : []),
    ];
    // Defensa en profundidad: SupplierPaymentsService ya garantiza que
    // Σ liabilityLines = SupplierPayment.amount (validado al construir las
    // asignaciones) — esto nunca debería fallar aquí.
    assertLinesBalanced(resolvedLines);

    const { accountingDate, year, month } = parseAccountingDateOnly(
      command.accountingDateOnly,
    );
    const periodId = await this.resolveOpenPeriodIdForExplicitDate(
      tx,
      year,
      month,
    );
    const journalNumber = await this.incrementJournalNumber(
      tx,
      periodId,
      year,
      month,
    );

    const created = await tx.accountingEntry.create({
      data: {
        sourceType: AccountingSourceType.SUPPLIER_PAYMENT,
        sourceId: command.supplierPaymentId,
        eventType: AccountingEventType.ORIGINAL,
        description: command.description,
        postedAt: new Date(),
        accountingDate,
        periodId,
        journalNumber,
        createdByUserId: command.actorUserId,
        lineCount: resolvedLines.length,
        lines: {
          create: resolvedLines.map((line) => ({
            accountId: line.accountId,
            debitAmount: line.debitAmount,
            creditAmount: line.creditAmount,
          })),
        },
      },
      select: ACCOUNTING_ENTRY_RESULT_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'ACCOUNTING',
      action: AuditAction.ACCOUNTING_ENTRY_POSTED,
      entityType: 'AccountingEntry',
      entityId: created.id,
      description: command.description,
      metadata: {
        entryId: created.id,
        sourceType: created.sourceType,
        sourceId: created.sourceId,
        eventType: created.eventType,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    return created;
  }

  /**
   * Contabiliza DEFINITIVAMENTE el costo de ventas (COGS) de una venta
   * confirmada con al menos una línea valorizada (Fase A6.2) — único punto
   * donde se produce una fila real de AccountingEntry con sourceType=COGS.
   * `sourceId` = `command.saleId`: una tupla (sourceType, sourceId)
   * DISTINTA de (SALE, Sale.id), así que el índice único parcial
   * accounting_entries_one_original_per_source (sin código nuevo) permite
   * que ambos asientos coexistan sin conflicto y a la vez impide por sí
   * solo una doble contabilización de COGS.
   *
   * Débito: COST_OF_GOODS_SOLD, resuelto por AccountingSystemKey — un
   * mapeo sin configurar todavía es el estado NORMAL y ESPERADO mientras
   * el contador no lo apruebe (409, nunca el 500 de las 6 cuentas de
   * sistema originales), mismo criterio exacto que
   * resolvePurchaseDestinationAccounts(). Crédito: `inventoryLines`, YA
   * resuelto por `accountId` real por el llamador (SalesService, vía
   * cogs-account-resolver.ts) — la(s) cuenta(s) histórica(s) de inventario
   * que el pool valorizado consumido realmente respalda, nunca el mapeo
   * VIGENTE de PURCHASE_RESALE_INVENTORY por sí solo.
   */
  async postCogsRecognition(
    tx: Prisma.TransactionClient,
    command: PostCogsRecognitionCommand,
  ): Promise<PostedAccountingEntry> {
    const description = buildCogsOriginalDescription(command.saleNumber);
    assertValidAccountingDescription(description);

    const existing = await tx.accountingEntry.findFirst({
      where: {
        sourceType: AccountingSourceType.COGS,
        sourceId: command.saleId,
        eventType: AccountingEventType.ORIGINAL,
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw new ConflictException(
        'El costo de ventas de esta venta ya fue contabilizado anteriormente',
      );
    }

    const cogsAccount = await this.resolveCostOfGoodsSoldAccount(tx);
    const inventoryAccountsById = await this.resolveManualAccounts(
      tx,
      command.inventoryLines.map((line) => line.accountId),
    );
    const totalAmount = command.inventoryLines.reduce(
      (sum, line) => sum.plus(line.amount),
      new Prisma.Decimal(0),
    );
    const resolvedLines: ResolvedAccountingLine[] = [
      {
        accountId: cogsAccount.id,
        debitAmount: totalAmount,
        creditAmount: new Prisma.Decimal(0),
      },
      ...command.inventoryLines.map((line) => ({
        accountId: this.requireManualAccount(
          inventoryAccountsById,
          line.accountId,
        ).id,
        debitAmount: new Prisma.Decimal(0),
        creditAmount: line.amount,
      })),
    ];
    // Defensa en profundidad: SalesService ya garantiza que Σ inventoryLines
    // = Σ costos consumidos de esta venta — esto nunca debería fallar aquí.
    assertLinesBalanced(resolvedLines);

    const { accountingDate, periodId, journalNumber } =
      await this.resolvePeriodAndAssignNumber(tx, command.postedAt);

    const created = await tx.accountingEntry.create({
      data: {
        sourceType: AccountingSourceType.COGS,
        sourceId: command.saleId,
        eventType: AccountingEventType.ORIGINAL,
        description,
        postedAt: command.postedAt,
        accountingDate,
        periodId,
        journalNumber,
        createdByUserId: command.actorUserId,
        lineCount: resolvedLines.length,
        lines: {
          create: resolvedLines.map((line) => ({
            accountId: line.accountId,
            debitAmount: line.debitAmount,
            creditAmount: line.creditAmount,
          })),
        },
      },
      select: ACCOUNTING_ENTRY_RESULT_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'ACCOUNTING',
      action: AuditAction.ACCOUNTING_ENTRY_POSTED,
      entityType: 'AccountingEntry',
      entityId: created.id,
      description,
      metadata: {
        entryId: created.id,
        sourceType: created.sourceType,
        sourceId: created.sourceId,
        eventType: created.eventType,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    return created;
  }

  /**
   * Revierte el asiento ORIGINAL de un evento de negocio (Sale o Payment),
   * identificado por su fuente (sourceType/sourceId) — API orientada a la
   * fuente (plan final aprobado, §22): el llamador nunca necesita conocer
   * ni consultar el id del AccountingEntry de antemano. Si no existe un
   * ORIGINAL para esa fuente, es corrupción de invariante interna (nunca
   * "no hay nada que hacer"): en operación normal prospectiva de la Fase 8
   * todo Payment/Sale con actividad económica tiene su ORIGINAL. Única
   * excepción deliberada (Fase A5.2b): PURCHASE_RECEIPT puede legítimamente
   * no tener NUNCA un ORIGINAL (la reclasificación es opcional — ver
   * postPurchaseReceiptReclassification()); por eso
   * PurchaseReceiptsService.cancel() solo llama a este método cuando
   * `PurchaseReceipt.reclassificationEntryId` no es null, nunca
   * incondicionalmente como SalesService/PaymentEngine.
   */
  async reverseOriginalForSource(
    tx: Prisma.TransactionClient,
    command: ReverseOriginalForSourceCommand,
  ): Promise<PostedAccountingEntry> {
    const original = await tx.accountingEntry.findFirst({
      where: {
        sourceType: command.sourceType,
        sourceId: command.sourceId,
        eventType: AccountingEventType.ORIGINAL,
      },
      include: { lines: true },
    });
    if (original === null) {
      throw new InternalServerErrorException(
        'No existe un asiento contable ORIGINAL para este evento de negocio; no se puede revertir',
      );
    }

    const existingReversal = await tx.accountingEntry.findFirst({
      where: { reversesEntryId: original.id },
      select: { id: true },
    });
    if (existingReversal !== null) {
      throw new ConflictException(
        'Este asiento contable ya fue revertido anteriormente',
      );
    }

    const originalLines: ResolvedAccountingLine[] = original.lines.map(
      (line) => ({
        accountId: line.accountId,
        debitAmount: line.debitAmount,
        creditAmount: line.creditAmount,
      }),
    );
    const invertedLines = invertResolvedLines(originalLines);
    assertLinesBalanced(invertedLines);

    // Fase A4.5/A5.2a/A5.2b/A5.3: MANUAL nunca tiene número de documento
    // comercial propio y reutiliza la propia descripción del ORIGINAL ya
    // cargado arriba; el resto sí tiene un identificador propio (número
    // NV, serie-número de proveedor, el id de recepción, o la etiqueta del
    // proveedor pagado), que viaja en `command.sourceNumber`.
    let description: string;
    switch (command.sourceType) {
      case AccountingSourceType.SALE:
        description = buildSaleReversalDescription(command.sourceNumber);
        break;
      case AccountingSourceType.PAYMENT:
        description = buildPaymentReversalDescription(command.sourceNumber);
        break;
      case AccountingSourceType.PURCHASE:
        description = buildPurchaseReversalDescription(command.sourceNumber);
        break;
      case AccountingSourceType.PURCHASE_RECEIPT:
        description = buildPurchaseReceiptReclassificationReversalDescription(
          command.sourceNumber,
        );
        break;
      case AccountingSourceType.SUPPLIER_PAYMENT:
        description = buildSupplierPaymentReversalDescription(
          command.sourceNumber,
        );
        break;
      case AccountingSourceType.MANUAL:
      case AccountingSourceType.OPENING:
      case AccountingSourceType.CLOSING_RESULT:
      case AccountingSourceType.CLOSING_TRANSFER:
        description = buildManualReversalDescription(original.description);
        break;
      case AccountingSourceType.COGS:
        description = buildCogsReversalDescription(command.sourceNumber);
        break;
      default:
        // R7: documentos nuevos (anticipos, ajustes, capitalización, tesorería, depreciación...)
        // reutilizan la descripción del asiento original, igual que los asientos manuales.
        description = buildManualReversalDescription(original.description);
        break;
    }
    assertValidAccountingDescription(description);

    // A2.2: el asiento REVERSAL usa la fecha contable de SU PROPIO
    // postedAt (el instante de la anulación), nunca la del asiento
    // ORIGINAL que revierte — command.postedAt es siempre un instante
    // nuevo generado por el llamador en el momento de anular (ver
    // SalesService.cancel()/PaymentEngine.cancel()), no el postedAt del
    // `original` leído arriba.
    // R6: con fecha contable explícita (reapertura anual) la reversión se
    // registra en el periodo de esa fecha; postedAt sigue siendo el
    // instante REAL del registro (auditoría).
    let accountingDate: Date;
    let periodId: string;
    let journalNumber: number;
    if (command.accountingDateOnly !== undefined) {
      const parts = parseAccountingDateOnly(command.accountingDateOnly);
      accountingDate = parts.accountingDate;
      periodId = await this.resolveOpenPeriodIdForExplicitDate(
        tx,
        parts.year,
        parts.month,
      );
      journalNumber = await this.incrementJournalNumber(
        tx,
        periodId,
        parts.year,
        parts.month,
      );
    } else {
      ({ accountingDate, periodId, journalNumber } =
        await this.resolvePeriodAndAssignNumber(tx, command.postedAt));
    }

    const created = await tx.accountingEntry.create({
      data: {
        sourceType: command.sourceType,
        sourceId: command.sourceId,
        entryKind: original.entryKind,
        eventType: AccountingEventType.REVERSAL,
        reversesEntryId: original.id,
        description,
        postedAt: command.postedAt,
        accountingDate,
        periodId,
        journalNumber,
        createdByUserId: command.actorUserId,
        lineCount: invertedLines.length,
        lines: {
          create: invertedLines.map((line) => ({
            accountId: line.accountId,
            debitAmount: line.debitAmount,
            creditAmount: line.creditAmount,
          })),
        },
      },
      select: ACCOUNTING_ENTRY_RESULT_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'ACCOUNTING',
      action: AuditAction.ACCOUNTING_ENTRY_REVERSED,
      entityType: 'AccountingEntry',
      entityId: created.id,
      description,
      metadata: {
        entryId: created.id,
        sourceType: created.sourceType,
        sourceId: created.sourceId,
        eventType: created.eventType,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    return created;
  }

  // ==================================================================
  // Helpers privados
  // ==================================================================

  /**
   * R6: resuelve INCOME_SUMMARY y RETAINED_EARNINGS (cierre anual). Sin
   * asignación activa y postable responde 409 ACCOUNTING_MAPPING_MISSING.
   */
  async resolveClosingAccounts(
    tx: Prisma.TransactionClient,
  ): Promise<{ incomeSummary: Account; retainedEarnings: Account }> {
    const map = await this.resolvePurchaseDestinationAccounts(tx, [
      AccountingSystemKey.INCOME_SUMMARY,
      AccountingSystemKey.RETAINED_EARNINGS,
    ]);
    return {
      incomeSummary: this.requirePurchaseAccount(
        map,
        AccountingSystemKey.INCOME_SUMMARY,
      ),
      retainedEarnings: this.requirePurchaseAccount(
        map,
        AccountingSystemKey.RETAINED_EARNINGS,
      ),
    };
  }

  /**
   * R6: contabiliza un asiento de cierre anual (CLOSING_RESULT /
   * CLOSING_TRANSFER). sourceId = id del ciclo de cierre: un nuevo cierre
   * tras reapertura usa otro ciclo, así el índice único de original por
   * fuente permanece intacto. Fecha contable EXPLÍCITA (31/12); postedAt es
   * el instante real del registro.
   */
  async postClosingEntry(
    tx: Prisma.TransactionClient,
    command: PostClosingEntryCommand,
  ): Promise<PostedAccountingEntry> {
    assertValidAccountingDescription(command.description);
    const sourceType =
      command.kind === 'CLOSING_RESULT'
        ? AccountingSourceType.CLOSING_RESULT
        : AccountingSourceType.CLOSING_TRANSFER;

    const resolvedLines: ResolvedAccountingLine[] = command.lines.map(
      (line) => ({
        accountId: line.accountId,
        debitAmount: line.debitAmount,
        creditAmount: line.creditAmount,
      }),
    );
    assertLinesBalanced(resolvedLines);

    const { accountingDate, year, month } = parseAccountingDateOnly(
      command.accountingDateOnly,
    );
    const periodId = await this.resolveOpenPeriodIdForExplicitDate(
      tx,
      year,
      month,
    );
    const journalNumber = await this.incrementJournalNumber(
      tx,
      periodId,
      year,
      month,
    );

    const created = await tx.accountingEntry.create({
      data: {
        sourceType,
        sourceId: command.cycleId,
        entryKind: command.kind,
        eventType: AccountingEventType.ORIGINAL,
        description: command.description,
        postedAt: new Date(),
        accountingDate,
        periodId,
        journalNumber,
        createdByUserId: command.actorUserId,
        lineCount: resolvedLines.length,
        lines: {
          create: resolvedLines.map((line) => ({
            accountId: line.accountId,
            debitAmount: line.debitAmount,
            creditAmount: line.creditAmount,
          })),
        },
      },
      select: ACCOUNTING_ENTRY_RESULT_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'ACCOUNTING',
      action: AuditAction.ACCOUNTING_ENTRY_POSTED,
      entityType: 'AccountingEntry',
      entityId: created.id,
      description: command.description,
      metadata: {
        entryId: created.id,
        sourceType: created.sourceType,
        sourceId: created.sourceId,
        eventType: created.eventType,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    return created;
  }

  /**
   * Operación interna compartida por postSaleRecognition/
   * postPaymentCollection (plan final aprobado, §19): valida descripción y
   * cuadre, verifica duplicidad de ORIGINAL bajo el mismo tx, resuelve las
   * cuentas requeridas por systemKey, crea el asiento + sus líneas, y
   * audita exactamente una vez. Único punto de la clase que hace INSERT en
   * accounting_entries/accounting_entry_lines.
   */
  /**
   * R7: posteo genérico de un asiento ORIGINAL para los documentos de Nivel 2. Reutiliza las
   * mismas reglas del motor (partida doble, periodo OPEN, ejercicio abierto, numeración sin
   * huecos, unicidad (sourceType, sourceId) ORIGINAL, auditoría). Las líneas se resuelven por
   * `systemKey` o por `accountId`; las líneas en cero se descartan.
   */
  async postGeneric(
    tx: Prisma.TransactionClient,
    command: PostGenericEntryCommand,
  ): Promise<PostedAccountingEntry> {
    assertValidAccountingDescription(command.description);
    const lines = command.lines.filter(
      (l) => !l.debitAmount.isZero() || !l.creditAmount.isZero(),
    );

    const existing = await tx.accountingEntry.findFirst({
      where: {
        sourceType: command.sourceType,
        sourceId: command.sourceId,
        eventType: AccountingEventType.ORIGINAL,
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw new ConflictException(
        'Ya existe un asiento contable ORIGINAL para este evento de negocio',
      );
    }

    const keys = lines
      .map((l) => l.systemKey)
      .filter((k): k is AccountingSystemKey => k !== undefined);
    const ids = lines
      .map((l) => l.accountId)
      .filter((i): i is string => i !== undefined);
    const byKey =
      keys.length > 0
        ? await this.resolvePurchaseDestinationAccounts(tx, keys)
        : new Map<AccountingSystemKey, Account>();
    const byId =
      ids.length > 0
        ? await this.resolveManualAccounts(tx, ids)
        : new Map<string, Account>();
    const resolved: ResolvedAccountingLine[] = lines.map((l) => {
      if ((l.systemKey === undefined) === (l.accountId === undefined)) {
        throw new InternalServerErrorException(
          'Una línea de asiento debe indicar exactamente systemKey o accountId',
        );
      }
      const accountId =
        l.systemKey !== undefined
          ? this.requirePurchaseAccount(byKey, l.systemKey).id
          : this.requireManualAccount(byId, l.accountId as string).id;
      return {
        accountId,
        debitAmount: l.debitAmount,
        creditAmount: l.creditAmount,
      };
    });
    assertLinesBalanced(resolved);

    let accountingDate: Date;
    let periodId: string;
    let journalNumber: number;
    const postedAt = command.postedAt ?? new Date();
    if (command.accountingDateOnly !== undefined) {
      const parts = parseAccountingDateOnly(command.accountingDateOnly);
      accountingDate = parts.accountingDate;
      periodId = await this.resolveOpenPeriodIdForExplicitDate(
        tx,
        parts.year,
        parts.month,
      );
      journalNumber = await this.incrementJournalNumber(
        tx,
        periodId,
        parts.year,
        parts.month,
      );
    } else {
      ({ accountingDate, periodId, journalNumber } =
        await this.resolvePeriodAndAssignNumber(tx, postedAt));
    }

    const created = await tx.accountingEntry.create({
      data: {
        sourceType: command.sourceType,
        sourceId: command.sourceId,
        eventType: AccountingEventType.ORIGINAL,
        description: command.description,
        postedAt,
        accountingDate,
        periodId,
        journalNumber,
        createdByUserId: command.actorUserId,
        lineCount: resolved.length,
        lines: {
          create: resolved.map((line) => ({
            accountId: line.accountId,
            debitAmount: line.debitAmount,
            creditAmount: line.creditAmount,
          })),
        },
      },
      select: ACCOUNTING_ENTRY_RESULT_SELECT,
    });

    await this.auditService.record({
      userId: command.actorUserId,
      module: 'ACCOUNTING',
      action: AuditAction.ACCOUNTING_ENTRY_POSTED,
      entityType: 'AccountingEntry',
      entityId: created.id,
      description: command.description,
      metadata: {
        entryId: created.id,
        sourceType: created.sourceType,
        sourceId: created.sourceId,
        eventType: created.eventType,
      },
      ipAddress: command.ipAddress,
      client: tx,
    });

    return created;
  }

  /**
   * R7 (D-07): indica si alguna de las cuentas es de CONTROL (cuentas por cobrar/pagar, anticipos,
   * efectivo/bancos, existencias, cuentas de cuentas financieras y de activos fijos). Un asiento
   * manual que las toca queda marcado y aparece como causa en las conciliaciones.
   */
  async accountsTouchControl(
    tx: Prisma.TransactionClient,
    accountIds: string[],
  ): Promise<boolean> {
    if (accountIds.length === 0) {
      return false;
    }
    const ids = Array.from(new Set(accountIds));
    const [keyed, financial, categories, assetCats] = await Promise.all([
      tx.account.count({
        where: {
          id: { in: ids },
          systemKey: {
            in: [
              AccountingSystemKey.ACCOUNTS_RECEIVABLE,
              AccountingSystemKey.ACCOUNTS_PAYABLE,
              AccountingSystemKey.CUSTOMER_ADVANCES,
              AccountingSystemKey.SUPPLIER_ADVANCES,
              AccountingSystemKey.CASH,
              AccountingSystemKey.BANK,
              AccountingSystemKey.PURCHASE_RESALE_INVENTORY,
              AccountingSystemKey.MERCHANDISE_IN_TRANSIT,
              AccountingSystemKey.PURCHASE_IMPORT_COST_CLEARING,
            ],
          },
        },
      }),
      tx.financialAccount.count({ where: { accountId: { in: ids } } }),
      tx.category.count({ where: { inventoryAccountId: { in: ids } } }),
      tx.fixedAssetCategory.count({
        where: {
          OR: [
            { assetAccountId: { in: ids } },
            { accumulatedAccountId: { in: ids } },
          ],
        },
      }),
    ]);
    return keyed + financial + categories + assetCats > 0;
  }

  private async postOriginal(
    tx: Prisma.TransactionClient,
    input: {
      sourceType: AccountingSourceType;
      sourceId: string;
      description: string;
      postedAt: Date;
      actorUserId: string;
      ipAddress: string | null;
      lines: AccountingLineInput[];
    },
  ): Promise<PostedAccountingEntry> {
    assertValidAccountingDescription(input.description);
    assertLinesBalanced(input.lines);

    const existing = await tx.accountingEntry.findFirst({
      where: {
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        eventType: AccountingEventType.ORIGINAL,
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw new ConflictException(
        'Ya existe un asiento contable ORIGINAL para este evento de negocio',
      );
    }

    const accountsBySystemKey = await this.resolveAccounts(
      tx,
      input.lines.map((line) => line.systemKey),
    );

    const { accountingDate, periodId, journalNumber } =
      await this.resolvePeriodAndAssignNumber(tx, input.postedAt);

    const created = await tx.accountingEntry.create({
      data: {
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        eventType: AccountingEventType.ORIGINAL,
        description: input.description,
        postedAt: input.postedAt,
        accountingDate,
        periodId,
        journalNumber,
        createdByUserId: input.actorUserId,
        lineCount: input.lines.length,
        lines: {
          create: input.lines.map((line) => ({
            accountId: this.requireAccount(accountsBySystemKey, line.systemKey)
              .id,
            debitAmount: line.debitAmount,
            creditAmount: line.creditAmount,
          })),
        },
      },
      select: ACCOUNTING_ENTRY_RESULT_SELECT,
    });

    await this.auditService.record({
      userId: input.actorUserId,
      module: 'ACCOUNTING',
      action: AuditAction.ACCOUNTING_ENTRY_POSTED,
      entityType: 'AccountingEntry',
      entityId: created.id,
      description: input.description,
      metadata: {
        entryId: created.id,
        sourceType: created.sourceType,
        sourceId: created.sourceId,
        eventType: created.eventType,
      },
      ipAddress: input.ipAddress,
      client: tx,
    });

    return created;
  }

  /**
   * Resuelve todas las cuentas de sistema requeridas en una sola consulta
   * bajo el `tx` del llamador (nunca cachea IDs globalmente/estáticamente:
   * pos_db y pos_db_test difieren, y cada transacción debe resolver contra
   * su propio contexto — plan final aprobado, §7). Si falta una cuenta
   * requerida, es corrupción de configuración del servidor: falla con
   * InternalServerErrorException, nunca con un 400 de negocio ni omitiendo
   * la línea en silencio.
   */
  private async resolveAccounts(
    tx: Prisma.TransactionClient,
    systemKeys: AccountingSystemKey[],
  ): Promise<Map<AccountingSystemKey, Account>> {
    const uniqueKeys = Array.from(new Set(systemKeys));
    // A1-review: filtro explícito por status ACTIVE e isPostable=true —
    // defensa en profundidad del motor, nunca confiando únicamente en que
    // la capa de administración (ChartOfAccountsService) ya lo garantizó.
    // Mismo criterio que el resto del dominio (CHECK de base de datos como
    // última línea de defensa aunque el servicio ya valide): si una cuenta
    // de sistema terminara inactiva o no postable por cualquier vía — un
    // bug futuro, un acceso directo a la base, una migración manual — este
    // filtro la excluye de la resolución en vez de postear silenciosamente
    // contra una cuenta inválida; el `for` de abajo la trata entonces como
    // "falta la cuenta requerida" (500 explícito, mismo mensaje y camino
    // que una cuenta de sistema ausente por completo).
    const rows = await tx.account.findMany({
      where: {
        systemKey: { in: uniqueKeys },
        status: AccountStatus.ACTIVE,
        isPostable: true,
      },
    });

    const bySystemKey = new Map<AccountingSystemKey, Account>();
    for (const row of rows) {
      // A1 (PCGE): systemKey es nullable en el schema desde la Fase A1,
      // pero el `where` de arriba (`systemKey: { in: uniqueKeys }`, nunca
      // incluye null) garantiza en runtime que toda fila devuelta tiene un
      // valor — Prisma simplemente no estrecha el tipo según el filtro.
      // Un null aquí sería corrupción de datos, no un caso de negocio.
      if (row.systemKey === null) {
        throw new InternalServerErrorException(
          'Se encontró una cuenta sin systemKey al resolver cuentas de sistema; invariante de datos roto',
        );
      }
      bySystemKey.set(row.systemKey, row);
    }

    const missing = uniqueKeys.filter((key) => !bySystemKey.has(key));
    if (missing.length > 0) {
      throw new AccountingMappingMissingException(missing);
    }

    return bySystemKey;
  }

  private requireAccount(
    accounts: Map<AccountingSystemKey, Account>,
    systemKey: AccountingSystemKey,
  ): Account {
    const account = accounts.get(systemKey);
    if (account === undefined) {
      throw new AccountingMappingMissingException([systemKey]);
    }
    return account;
  }

  // ==================================================================
  // Periodos contables, fecha contable y numeración (Fase A2)
  // ==================================================================

  /**
   * Punto único (A2.4) donde se resuelve el periodo contable de
   * `postedAt`, se valida que esté OPEN y se asigna el siguiente número de
   * asiento DENTRO de ese periodo — todo en un único UPDATE ... RETURNING
   * sobre la fila de AccountingPeriod (mismo patrón exacto que
   * DocumentSequenceService.next()): el propio UPDATE toma el lock de fila
   * y lo mantiene hasta el commit/rollback de `tx`, sin ventana entre leer
   * y escribir. Esto resuelve simultáneamente las dos condiciones de
   * carrera críticas de A2.4:
   *   - Posteo vs. cierre del mismo periodo: si CLOSED ya confirmó cuando
   *     este UPDATE corre, el WHERE status='OPEN' no matchea ninguna fila
   *     (0 RETURNING) y se rechaza con 409; si este UPDATE ya tiene el
   *     lock, el UPDATE de cierre espera hasta que esta transacción
   *     termine, así que un cierre nunca "alcanza" a un asiento que ya
   *     estaba en vuelo.
   *   - Dos posteos simultáneos en el mismo periodo: PostgreSQL serializa
   *     ambos UPDATE sobre la misma fila; cada uno recibe un
   *     lastJournalNumber distinto y consecutivo, nunca duplicado.
   * Si la transacción que llama a este método se revierte, el UPDATE de
   * abajo revierte con ella (es una fila normal, no una secuencia de
   * PostgreSQL): nunca deja huecos en la numeración ya comprometida.
   */
  private async resolvePeriodAndAssignNumber(
    tx: Prisma.TransactionClient,
    postedAt: Date,
  ): Promise<{
    accountingDate: Date;
    periodId: string;
    journalNumber: number;
  }> {
    const { accountingDate, year, month } =
      resolveAccountingDateParts(postedAt);
    const periodId = await this.resolveOrCreateOpenPeriodId(tx, year, month);
    const journalNumber = await this.incrementJournalNumber(
      tx,
      periodId,
      year,
      month,
    );

    return { accountingDate, periodId, journalNumber };
  }

  /**
   * Paso atómico compartido (A2.4/A4.4/A5.2a) de "avanzar el contador de
   * asientos de un periodo ya resuelto, validando que esté OPEN" — único
   * UPDATE ... RETURNING, extraído de resolvePeriodAndAssignNumber() para
   * que postManualEntry()/postPurchaseRecognition() lo reutilicen
   * exactamente igual tras resolver su periodo con una regla distinta
   * (resolveOpenPeriodIdForExplicitDate(), nunca auto-creación arbitraria
   * de un periodo histórico). Ver el docblock de
   * resolvePeriodAndAssignNumber() para el análisis completo de
   * concurrencia: sigue aplicando sin cambios, el UPDATE es el mismo.
   */
  private async incrementJournalNumber(
    tx: Prisma.TransactionClient,
    periodId: string,
    year: number,
    month: number,
  ): Promise<number> {
    // R6 — orden global de locks: ejercicio -> periodo. El FOR SHARE sobre el
    // ejercicio se serializa contra el cierre anual (FOR UPDATE) y evita el
    // deadlock ejercicio<->periodo entre posteo y cierre.
    const fiscalRows = await tx.$queryRaw<{ status: string; year: number }[]>(
      Prisma.sql`
        SELECT fy.status::text AS status, fy.year AS year
        FROM accounting_periods p
        JOIN fiscal_years fy ON fy.id = p.fiscal_year_id
        WHERE p.id = ${periodId}::uuid
        FOR SHARE OF fy
      `,
    );
    const fiscal = fiscalRows[0];
    if (fiscal !== undefined && fiscal.status === 'CLOSED') {
      throw new FiscalYearClosedException(fiscal.year);
    }

    const rows = await tx.$queryRaw<{ lastJournalNumber: number }[]>(Prisma.sql`
      UPDATE accounting_periods
      SET last_journal_number = last_journal_number + 1,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ${periodId}::uuid AND status = 'OPEN'
      RETURNING last_journal_number AS "lastJournalNumber"
    `);
    const row = rows[0];
    if (row === undefined) {
      throw new PeriodClosedException(year, month);
    }
    return row.lastJournalNumber;
  }

  /**
   * Resuelve el periodo de un asiento con fecha contable EXPLÍCITA (Fase
   * A4.4, reutilizado sin cambios por A5.2a): si ya existe, se usa tal
   * cual (OPEN o CLOSED — es incrementJournalNumber() quien decide si se
   * puede postear). Si NO existe, solo se auto-crea cuando la fecha
   * solicitada cae en el mes de negocio EN CURSO (reutilizando
   * resolveOrCreateOpenPeriodId(), idéntico criterio que un posteo
   * comercial de hoy — nunca una regla paralela). Para cualquier OTRO mes
   * sin periodo todavía, se rechaza explícitamente: ni un asiento manual
   * ni una factura de compra pueden crear automáticamente un periodo
   * histórico arbitrario; ADMIN debe abrirlo primero
   * (POST /accounting/periods, A2.6).
   */
  private async resolveOpenPeriodIdForExplicitDate(
    tx: Prisma.TransactionClient,
    year: number,
    month: number,
  ): Promise<string> {
    const existing = await tx.accountingPeriod.findUnique({
      where: { year_month: { year, month } },
      select: { id: true },
    });
    if (existing !== null) {
      return existing.id;
    }

    const current = resolveAccountingDateParts(new Date());
    if (year === current.year && month === current.month) {
      return this.resolveOrCreateOpenPeriodId(tx, year, month);
    }

    throw new NotFoundException(
      `No existe el periodo contable ${year}-${String(month).padStart(2, '0')}; cree el periodo primero (POST /api/v1/accounting/periods) antes de contabilizar con esa fecha`,
    );
  }

  /**
   * Resuelve cuentas por `accountId` REAL (Fase A4.3/A4.4) — nunca por
   * `systemKey`: un asiento manual referencia la cuenta que el
   * ACCOUNTANT/ADMIN eligió directamente del plan de cuentas. A
   * diferencia de resolveAccounts() (cuentas de SISTEMA, cuya ausencia es
   * corrupción de configuración del servidor, 500), aquí una cuenta
   * inexistente/inactiva/no postable es un error de ENTRADA del usuario:
   * BadRequestException (400), nunca 500.
   */
  private async resolveManualAccounts(
    tx: Prisma.TransactionClient,
    accountIds: string[],
  ): Promise<Map<string, Account>> {
    const uniqueIds = Array.from(new Set(accountIds));
    const rows = await tx.account.findMany({
      where: {
        id: { in: uniqueIds },
        status: AccountStatus.ACTIVE,
        isPostable: true,
      },
    });

    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of uniqueIds) {
      if (!byId.has(id)) {
        throw new BadRequestException(
          `La cuenta ${id} no existe, no está activa o no es postable`,
        );
      }
    }
    return byId;
  }

  private requireManualAccount(
    accounts: Map<string, Account>,
    accountId: string,
  ): Account {
    const account = accounts.get(accountId);
    if (account === undefined) {
      throw new BadRequestException(
        `La cuenta ${accountId} no existe, no está activa o no es postable`,
      );
    }
    return account;
  }

  /**
   * Resuelve cuentas de compra por AccountingSystemKey (Fase A5.2a) — misma
   * forma exacta que resolveAccounts() (filtro ACTIVE+isPostable, misma
   * consulta), pero con semántica de excepción DISTINTA a propósito: un
   * ACCOUNTS_PAYABLE/VAT_RECEIVABLE/PURCHASE_* sin mapeo real todavía
   * (ningún Account.systemKey apunta ahí) es el estado NORMAL y ESPERADO
   * mientras el contador no lo haya aprobado y ADMIN no lo haya activado
   * — nunca una corrupción de configuración del servidor como las 6
   * cuentas de sistema originales (Fase 8). Por eso ConflictException
   * (409, "mapeo contable no configurado"), nunca el
   * InternalServerErrorException (500) de resolveAccounts(): esto es lo
   * que permite que PurchaseInvoicesService.confirm() falle CERRADO con
   * un error de negocio claro en vez de un 500 opaco, exactamente como
   * exige el requerimiento de A5.2a.
   */
  private async resolvePurchaseDestinationAccounts(
    tx: Prisma.TransactionClient,
    systemKeys: AccountingSystemKey[],
  ): Promise<Map<AccountingSystemKey, Account>> {
    const uniqueKeys = Array.from(new Set(systemKeys));
    const rows = await tx.account.findMany({
      where: {
        systemKey: { in: uniqueKeys },
        status: AccountStatus.ACTIVE,
        isPostable: true,
      },
    });

    const bySystemKey = new Map<AccountingSystemKey, Account>();
    for (const row of rows) {
      if (row.systemKey === null) {
        continue;
      }
      bySystemKey.set(row.systemKey, row);
    }

    const missing = uniqueKeys.filter((key) => !bySystemKey.has(key));
    if (missing.length > 0) {
      throw new AccountingMappingMissingException(missing);
    }

    return bySystemKey;
  }

  private requirePurchaseAccount(
    accounts: Map<AccountingSystemKey, Account>,
    systemKey: AccountingSystemKey,
  ): Account {
    const account = accounts.get(systemKey);
    if (account === undefined) {
      throw new AccountingMappingMissingException([systemKey]);
    }
    return account;
  }

  /**
   * Resuelve la cuenta de costo de ventas por AccountingSystemKey
   * (COST_OF_GOODS_SOLD, Fase A6.2) — mismo criterio exacto de excepción
   * que resolvePurchaseDestinationAccounts(): sin mapeo configurado
   * todavía es el estado NORMAL y ESPERADO mientras el contador no lo
   * apruebe, nunca una corrupción de configuración del servidor (409,
   * nunca el 500 de resolveAccounts()).
   */
  private async resolveCostOfGoodsSoldAccount(
    tx: Prisma.TransactionClient,
  ): Promise<Account> {
    const account = await tx.account.findFirst({
      where: {
        systemKey: AccountingSystemKey.COST_OF_GOODS_SOLD,
        status: AccountStatus.ACTIVE,
        isPostable: true,
      },
    });
    if (account === null) {
      throw new AccountingMappingMissingException(
        [AccountingSystemKey.COST_OF_GOODS_SOLD],
        'Es necesaria para confirmar ventas con costeo.',
      );
    }
    return account;
  }

  /**
   * Resuelve el id del periodo (year, month), creándolo como OPEN si
   * todavía no existe (A2.1: "safe automatic creation of the current
   * period as OPEN when an accounting event needs it" — la actividad
   * comercial normal nunca debe bloquearse porque nadie inicializó
   * manualmente el mes vigente). `INSERT ... ON CONFLICT DO NOTHING` es
   * atómico: si dos transacciones intentan crear el mismo (year, month)
   * por primera vez a la vez, una gana el INSERT y la otra simplemente no
   * inserta nada (sin lanzar error ni bloquear), y ambas terminan leyendo
   * el mismo id ya creado por la ganadora. Nunca reabre un periodo CLOSED:
   * si ya existe, se devuelve su id tal cual (OPEN o CLOSED) y es
   * `resolvePeriodAndAssignNumber()` quien decide si se puede postear.
   */
  private async resolveOrCreateOpenPeriodId(
    tx: Prisma.TransactionClient,
    year: number,
    month: number,
  ): Promise<string> {
    const existing = await tx.accountingPeriod.findUnique({
      where: { year_month: { year, month } },
      select: { id: true },
    });
    if (existing !== null) {
      return existing.id;
    }

    const candidateId = randomUUID();
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO accounting_periods (id, year, month, status, last_journal_number, created_at, updated_at)
      VALUES (${candidateId}::uuid, ${year}, ${month}, 'OPEN', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT (year, month) DO NOTHING
    `);

    const resolved = await tx.accountingPeriod.findUnique({
      where: { year_month: { year, month } },
      select: { id: true },
    });
    if (resolved === null) {
      throw new InternalServerErrorException(
        `No se pudo resolver ni crear el periodo contable ${year}-${String(month).padStart(2, '0')}`,
      );
    }
    return resolved.id;
  }
}
