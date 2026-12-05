import {
  AccountType,
  AccountingSystemKey,
  CustomerStage,
  CustomerStatus,
  DocumentType,
  FiscalDocumentType,
  PaymentMethodAccountingDestination,
  Prisma,
  PrismaClient,
  RoleName,
} from '@prisma/client';
import { assertPasswordPolicy } from '../src/common/security/password-policy';
import { hashPassword } from '../src/common/security/password.service';

const prisma = new PrismaClient();

const ROLE_DESCRIPTIONS: Record<RoleName, string> = {
  ADMIN: 'Acceso total, configuración y administración de usuarios',
  SELLER: 'Cotizaciones, ventas, pagos y clientes',
  WAREHOUSE: 'Productos, categorías, unidades e inventario',
  MANAGEMENT: 'Dashboard y reportes de lectura y análisis',
  ACCOUNTANT:
    'Lectura contable global y ciclo de vida completo de asientos manuales',
  PURCHASING:
    'Compras: proveedores y facturas de compra en borrador; consulta de recepciones y cuentas por pagar',
};

/**
 * Categorías raíz de demostración (Fase 2, Bloque A). No se inventan
 * subcategorías aquí: la jerarquía se probará en un bloque posterior.
 */
const SEED_CATEGORIES: ReadonlyArray<{ code: string; name: string }> = [
  { code: 'MAQ_CONSTRUCCION', name: 'Máquinas de construcción' },
  { code: 'GASF_TUBERIAS', name: 'Gasfitería y tuberías' },
  { code: 'SIST_AGUA', name: 'Sistemas de agua' },
  { code: 'EQ_HIDRAULICOS', name: 'Equipos hidráulicos' },
  { code: 'PINTURA', name: 'Pintura' },
  { code: 'REPUESTOS', name: 'Repuestos' },
  { code: 'SERVICIOS', name: 'Servicios' },
];

/** Unidades de medida base. allowDecimal solo para las continuas. */
const SEED_UNITS: ReadonlyArray<{
  code: string;
  name: string;
  abbreviation: string;
  allowDecimal: boolean;
}> = [
  { code: 'UND', name: 'Unidad', abbreviation: 'und', allowDecimal: false },
  { code: 'MTR', name: 'Metro', abbreviation: 'm', allowDecimal: true },
  { code: 'KG', name: 'Kilogramo', abbreviation: 'kg', allowDecimal: true },
  { code: 'LTR', name: 'Litro', abbreviation: 'L', allowDecimal: true },
  { code: 'GLN', name: 'Galón', abbreviation: 'gal', allowDecimal: true },
  { code: 'CJ', name: 'Caja', abbreviation: 'cj', allowDecimal: false },
  { code: 'JGO', name: 'Juego', abbreviation: 'jgo', allowDecimal: false },
  { code: 'PAR', name: 'Par', abbreviation: 'par', allowDecimal: false },
  { code: 'RLL', name: 'Rollo', abbreviation: 'rll', allowDecimal: false },
  { code: 'SER', name: 'Servicio', abbreviation: 'ser', allowDecimal: false },
];

/**
 * Plan de cuentas básico (Fase 8, Bloque A — Documento Maestro §17).
 * Exactamente las seis cuentas de sistema aprobadas: sin PCGE, sin cuentas
 * personalizadas, sin mapeo configurable. code/name en este arreglo son la
 * fuente de verdad de los valores canónicos.
 */
const SEED_ACCOUNTS: ReadonlyArray<{
  systemKey: AccountingSystemKey;
  code: string;
  name: string;
  type: AccountType;
}> = [
  {
    systemKey: AccountingSystemKey.CASH,
    code: 'CASH',
    name: 'Caja',
    type: AccountType.ASSET,
  },
  {
    systemKey: AccountingSystemKey.BANK,
    code: 'BANK',
    name: 'Bancos',
    type: AccountType.ASSET,
  },
  {
    systemKey: AccountingSystemKey.ACCOUNTS_RECEIVABLE,
    code: 'AR',
    name: 'Cuentas por cobrar',
    type: AccountType.ASSET,
  },
  {
    systemKey: AccountingSystemKey.VAT_PAYABLE,
    code: 'VAT',
    name: 'IGV por pagar',
    type: AccountType.LIABILITY,
  },
  {
    systemKey: AccountingSystemKey.SALES_REVENUE,
    code: 'SALES',
    name: 'Ventas',
    type: AccountType.REVENUE,
  },
  {
    systemKey: AccountingSystemKey.DISCOUNTS,
    code: 'DISCOUNTS',
    name: 'Descuentos',
    type: AccountType.CONTRA_REVENUE,
  },
];

/**
 * Métodos de pago dinámicos baseline (Ticket C post-MVP, Bloque C1 —
 * EXPAND). Mismas 9 filas que ya inserta migration.sql de
 * `20260902213416_expand_payment_methods` (5 activas + 4 legacy inactivas,
 * mapeo 1:1 no destructivo con el enum PaymentMethod existente) — este
 * arreglo es la fuente de verdad de esos valores DENTRO de la aplicación
 * (nunca se leen de la migración), y `code` es la única clave de upsert:
 * nunca el UUID fijo que usa la migración. A diferencia de SEED_ACCOUNTS
 * (cuentas de sistema, sin CRUD posible), estos valores SÍ son
 * configuración editable por ADMIN a partir del Bloque C2 — por eso
 * seedPaymentMethods() usa `update: {}` (ver función abajo), nunca
 * `update: { name, active, ... }` como seedAccounts().
 */
const SEED_PAYMENT_METHODS: ReadonlyArray<{
  code: string;
  name: string;
  active: boolean;
  requiresReference: boolean;
  affectsCashDrawer: boolean;
  accountingDestination: PaymentMethodAccountingDestination;
  sortOrder: number;
}> = [
  {
    code: 'CASH',
    name: 'Efectivo',
    active: true,
    requiresReference: false,
    affectsCashDrawer: true,
    accountingDestination: PaymentMethodAccountingDestination.CASH,
    sortOrder: 10,
  },
  {
    code: 'CARD',
    name: 'Tarjeta',
    active: true,
    requiresReference: false,
    affectsCashDrawer: false,
    accountingDestination: PaymentMethodAccountingDestination.BANK,
    sortOrder: 20,
  },
  {
    code: 'TRANSFER',
    name: 'Transferencia',
    active: true,
    requiresReference: false,
    affectsCashDrawer: false,
    accountingDestination: PaymentMethodAccountingDestination.BANK,
    sortOrder: 30,
  },
  {
    code: 'YAPE',
    name: 'Yape',
    active: true,
    requiresReference: false,
    affectsCashDrawer: false,
    accountingDestination: PaymentMethodAccountingDestination.BANK,
    sortOrder: 40,
  },
  {
    code: 'PLIN',
    name: 'Plin',
    active: true,
    requiresReference: false,
    affectsCashDrawer: false,
    accountingDestination: PaymentMethodAccountingDestination.BANK,
    sortOrder: 50,
  },
  // Legacy inactivas: mapeo 1:1 no destructivo con los 4 valores del enum
  // PaymentMethod que no se conservan como método activo hoy mismo (nunca
  // consolidados entre sí ni renombrados a TRANSFER/YAPE/PLIN).
  {
    code: 'BANK_TRANSFER',
    name: 'Transferencia bancaria (legacy)',
    active: false,
    requiresReference: true,
    affectsCashDrawer: false,
    accountingDestination: PaymentMethodAccountingDestination.BANK,
    sortOrder: 900,
  },
  {
    code: 'BANK_DEPOSIT',
    name: 'Depósito bancario (legacy)',
    active: false,
    requiresReference: true,
    affectsCashDrawer: false,
    accountingDestination: PaymentMethodAccountingDestination.BANK,
    sortOrder: 901,
  },
  {
    code: 'DIGITAL_WALLET',
    name: 'Billetera digital (legacy)',
    active: false,
    requiresReference: false,
    affectsCashDrawer: false,
    accountingDestination: PaymentMethodAccountingDestination.BANK,
    sortOrder: 902,
  },
  {
    code: 'OTHER',
    name: 'Otro (legacy)',
    active: false,
    requiresReference: false,
    affectsCashDrawer: false,
    accountingDestination: PaymentMethodAccountingDestination.BANK,
    sortOrder: 903,
  },
];

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(
      `${name} es obligatorio para ejecutar el seed. Defínelo en .env.`,
    );
  }
  return value;
}

async function seedRoles(): Promise<void> {
  for (const name of Object.values(RoleName)) {
    await prisma.role.upsert({
      where: { name },
      update: {},
      create: { name, description: ROLE_DESCRIPTIONS[name] },
    });
  }
  console.log(
    'Roles verificados: ADMIN, SELLER, WAREHOUSE, MANAGEMENT, ACCOUNTANT, PURCHASING',
  );
}

async function seedInitialAdmin(): Promise<void> {
  const rawUsername = requireEnv('INITIAL_ADMIN_USERNAME');
  const rawEmail = requireEnv('INITIAL_ADMIN_EMAIL');
  const rawPassword = requireEnv('INITIAL_ADMIN_PASSWORD');

  assertPasswordPolicy(
    rawPassword,
    (violations) =>
      `INITIAL_ADMIN_PASSWORD no cumple la política de contraseñas: ${violations.join(', ')}.`,
  );

  const username = normalize(rawUsername);
  const email = normalize(rawEmail);

  const [byUsername, byEmail] = await Promise.all([
    prisma.user.findUnique({ where: { username } }),
    prisma.user.findUnique({ where: { email } }),
  ]);

  if (byUsername === null && byEmail === null) {
    const adminRole = await prisma.role.findUniqueOrThrow({
      where: { name: RoleName.ADMIN },
    });
    const passwordHash = await hashPassword(rawPassword);

    // KAN-18, Bloque A: la asignación de rol ahora vive en UserRole, creada
    // en la MISMA operación (nested create) — nunca una fila de usuario
    // transitoriamente sin ningún rol.
    await prisma.user.create({
      data: {
        firstName: 'Administrador',
        lastName: 'Inicial',
        username,
        email,
        passwordHash,
        status: 'ACTIVE',
        mustChangePassword: true,
        roles: { create: { roleId: adminRole.id } },
      },
    });
    console.log(`Administrador inicial creado: ${username}`);
    return;
  }

  if (byUsername !== null && byEmail !== null && byUsername.id === byEmail.id) {
    console.log(
      `Administrador inicial ya existe (${username}); se conserva su contraseña.`,
    );
    return;
  }

  throw new Error(
    'Conflicto en el seed: INITIAL_ADMIN_USERNAME e INITIAL_ADMIN_EMAIL ' +
      'corresponden a usuarios distintos ya existentes. Revisa los valores ' +
      'en .env o los registros en la base de datos antes de reintentar.',
  );
}

/**
 * Categorías raíz de demostración. upsert por code: no duplica en
 * reejecuciones y no sobrescribe cambios que un administrador haya hecho
 * después (update: {} — igual que seedRoles()).
 */
async function seedCategories(): Promise<void> {
  for (const category of SEED_CATEGORIES) {
    await prisma.category.upsert({
      where: { code: category.code },
      update: {},
      create: {
        code: category.code,
        name: category.name,
      },
    });
  }
  console.log(`Categorías verificadas: ${SEED_CATEGORIES.length}`);
}

/** Unidades de medida base. Mismo criterio de idempotencia que seedCategories(). */
async function seedUnits(): Promise<void> {
  for (const unit of SEED_UNITS) {
    await prisma.unit.upsert({
      where: { code: unit.code },
      update: {},
      create: {
        code: unit.code,
        name: unit.name,
        abbreviation: unit.abbreviation,
        allowDecimal: unit.allowDecimal,
      },
    });
  }
  console.log(`Unidades verificadas: ${SEED_UNITS.length}`);
}

/**
 * Cliente genérico "Público general" (Fase 4, Bloque A). A diferencia del
 * resto de seeds de este archivo, el `update` NO está vacío: los valores de
 * sistema del genérico (nombre, isGeneric, ausencia de tipo/documento,
 * etapa y estado) son invariantes de dominio, no datos editables por un
 * administrador, así que cada ejecución del seed los restaura si alguien
 * los alteró directamente en la base. Los campos de contacto opcionales
 * (tradeName, contactName, phone, email, address, internalNotes) no se
 * tocan en el update para no pisar anotaciones legítimas.
 */
async function seedGenericCustomer(): Promise<void> {
  await prisma.customer.upsert({
    where: { code: 'PUBLIC_GENERAL' },
    update: {
      name: 'Público general',
      isGeneric: true,
      customerType: null,
      customerStage: CustomerStage.CUSTOMER,
      status: CustomerStatus.ACTIVE,
      documentType: null,
      documentNumber: null,
      // NR-02A: irrelevante en la práctica (assertCustomerDebtRules bloquea
      // al genérico de forma incondicional por isGeneric, nunca por este
      // campo), pero se restaura igual que el resto de valores de sistema.
      creditEnabled: false,
    },
    create: {
      code: 'PUBLIC_GENERAL',
      name: 'Público general',
      isGeneric: true,
      customerType: null,
      customerStage: CustomerStage.CUSTOMER,
      status: CustomerStatus.ACTIVE,
      documentType: null,
      documentNumber: null,
      creditEnabled: false,
    },
  });
  console.log('Cliente genérico verificado: Público general (PUBLIC_GENERAL)');
}

/**
 * Secuencias de correlativos COT (Fase 5) y NV (Fase 6, Bloque A). `update:
 * {}` a propósito en ambas (igual que seedCategories()/seedUnits()): a
 * diferencia del cliente genérico, current_number/prefix/padding son
 * configuración operativa, no invariantes de dominio protegidas. Reejecutar
 * el seed jamás debe tocar current_number — una vez emitido un COT o NV,
 * retroceder el contador produciría números duplicados. El upsert por
 * documentType solo garantiza que la fila exista la primera vez; después
 * queda intacta.
 */
async function seedDocumentSequences(): Promise<void> {
  await prisma.documentSequence.upsert({
    where: { documentType: DocumentType.QUOTE },
    update: {},
    create: {
      documentType: DocumentType.QUOTE,
      prefix: 'COT-',
      currentNumber: 0,
      padding: 6,
    },
  });
  console.log('Secuencia de documento verificada: QUOTE (COT-)');

  // Secuencia del correlativo NV (Fase 6, Bloque A). Mismo criterio exacto
  // que QUOTE: update: {} para no tocar jamás current_number en una
  // reejecución del seed.
  await prisma.documentSequence.upsert({
    where: { documentType: DocumentType.SALE },
    update: {},
    create: {
      documentType: DocumentType.SALE,
      prefix: 'NV-',
      currentNumber: 0,
      padding: 6,
    },
  });
  console.log('Secuencia de documento verificada: SALE (NV-)');
}

/**
 * Serie fiscal de demostración por tipo de documento electrónico (Fase 11,
 * Bloque B — fundación fiscal, sin emisión todavía). Mismo criterio EXACTO
 * que seedDocumentSequences(): `update: {}` a propósito — currentNumber es
 * el ÚLTIMO número emitido y jamás debe retroceder en una reejecución del
 * seed; el upsert por (documentType, series) solo garantiza que la fila
 * exista la primera vez, después queda intacta. Este seed NUNCA crea filas
 * de ElectronicDocument.
 */
async function seedFiscalSeries(): Promise<void> {
  await prisma.fiscalSeries.upsert({
    where: {
      documentType_series: {
        documentType: FiscalDocumentType.FACTURA,
        series: 'F001',
      },
    },
    update: {},
    create: {
      documentType: FiscalDocumentType.FACTURA,
      series: 'F001',
      currentNumber: 0,
      active: true,
    },
  });
  console.log('Serie fiscal verificada: FACTURA / F001');

  await prisma.fiscalSeries.upsert({
    where: {
      documentType_series: {
        documentType: FiscalDocumentType.BOLETA,
        series: 'B001',
      },
    },
    update: {},
    create: {
      documentType: FiscalDocumentType.BOLETA,
      series: 'B001',
      currentNumber: 0,
      active: true,
    },
  });
  console.log('Serie fiscal verificada: BOLETA / B001');
}

/**
 * Cuentas de sistema del plan de cuentas básico (Fase 8, Bloque A). R6: el
 * seed solo CREA las cuentas ausentes (instalación nueva); nunca restaura ni
 * sobrescribe código, nombre, tipo ni asignación de una cuenta existente,
 * porque la empresa puede haberlas adecuado (códigos legados) o desasignado
 * a propósito. Sin AccountingEntry/AccountingEntryLine aquí: este seed jamás
 * crea historial financiero.
 */
async function seedAccounts(): Promise<void> {
  let created = 0;
  for (const account of SEED_ACCOUNTS) {
    const existing = await prisma.account.findFirst({
      where: {
        OR: [
          { systemKey: account.systemKey },
          { code: account.code },
          { legacyCode: account.code },
        ],
      },
      select: { id: true },
    });
    if (existing !== null) {
      continue;
    }
    await prisma.account.create({
      data: {
        systemKey: account.systemKey,
        code: account.code,
        name: account.name,
        type: account.type,
        origin: 'LEGACY_SYSTEM',
      },
    });
    created += 1;
  }
  console.log(
    `Cuentas contables verificadas: ${SEED_ACCOUNTS.length} (creadas: ${created})`,
  );
}

/**
 * Métodos de pago dinámicos baseline (Ticket C post-MVP, Bloque C1). A
 * diferencia de seedAccounts()/seedGenericCustomer() (invariantes de
 * dominio, `update` restaura los valores canónicos en cada reejecución),
 * estos SÍ son configuración operativa editable por ADMIN desde el Bloque
 * C2 (nombre, activo/inactivo, requiresReference, affectsCashDrawer,
 * accountingDestination, sortOrder) — mismo criterio que
 * seedCompanySettings(): `update: {}` a propósito, NUNCA los campos
 * canónicos, para que reejecutar el seed después de que un administrador
 * haya personalizado un método jamás reactive uno desactivado, le cambie
 * el nombre, ni le resetee ninguna de sus 4 propiedades de configuración.
 * `code` es la única clave de upsert — nunca el UUID fijo que usa
 * migration.sql de `20260902213416_expand_payment_methods` (que ya insertó
 * estas mismas 9 filas para poder hacer backfill de Payment histórico
 * antes de que este seed exista o se ejecute); por eso este seed es, en la
 * práctica, un no-op en cualquier entorno donde esa migración ya corrió —
 * existe para que una base de datos de desarrollo reseteada por completo
 * (`prisma migrate reset`) reciba las mismas 9 filas sin depender de
 * reproducir el historial completo de migraciones a mano, y como fuente de
 * verdad legible de "cuáles son los valores baseline" sin tener que leer
 * SQL crudo.
 */
async function seedPaymentMethods(): Promise<void> {
  for (const method of SEED_PAYMENT_METHODS) {
    await prisma.paymentMethod.upsert({
      where: { code: method.code },
      update: {},
      create: {
        code: method.code,
        name: method.name,
        active: method.active,
        requiresReference: method.requiresReference,
        affectsCashDrawer: method.affectsCashDrawer,
        accountingDestination: method.accountingDestination,
        sortOrder: method.sortOrder,
      },
    });
  }
  console.log(`Métodos de pago verificados: ${SEED_PAYMENT_METHODS.length}`);
}

/**
 * Configuración de la empresa (Fase 10, Bloque A): fila singleton única.
 * Mismo criterio de idempotencia que seedDocumentSequences() — `update: {}`
 * a propósito: businessName/tradeName/taxId/address/phone/email/
 * currencyCode/currencySymbol son configuración operativa editable por
 * ADMIN vía PATCH /api/v1/configuration, nunca invariantes de dominio
 * protegidas (a diferencia de seedGenericCustomer()/seedAccounts()).
 * Reejecutar el seed después de que un administrador haya personalizado la
 * configuración jamás debe restaurar los valores de fábrica. taxEnabled/
 * taxRate/quoteValidityDays/maxDiscountPercent tampoco se tocan en el
 * update por el mismo motivo, aunque en el Bloque A todavía no son
 * editables por PATCH.
 */
async function seedCompanySettings(): Promise<void> {
  await prisma.companySettings.upsert({
    where: { singleton: true },
    update: {},
    create: {
      singleton: true,
      businessName: 'Empresa Comercial Demo S.A.C.',
      tradeName: 'Comercial Demo',
      taxId: null,
      address: null,
      phone: null,
      email: null,
      currencyCode: 'PEN',
      currencySymbol: 'S/',
      taxEnabled: false,
      taxRate: new Prisma.Decimal('18.00'),
      quoteValidityDays: 15,
      maxDiscountPercent: new Prisma.Decimal('100.00'),
    },
  });
  console.log('Configuración de la empresa verificada (fila singleton)');
}

async function main(): Promise<void> {
  await seedRoles();
  await seedInitialAdmin();
  await seedCategories();
  await seedUnits();
  await seedGenericCustomer();
  await seedDocumentSequences();
  await seedAccounts();
  await seedPaymentMethods();
  await seedCompanySettings();
  await seedFiscalSeries();
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
