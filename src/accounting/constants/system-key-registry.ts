import { AccountingSystemKey, AccountType } from '@prisma/client';

/**
 * R6 (A2): registro ÚNICO y completo de las claves de asignación del motor
 * contable. Una prueba unitaria exige que cubra exactamente cada valor del
 * enum Prisma `AccountingSystemKey` (para que no se repita el desfase de
 * claves invisibles). `central` = clave que mueve ventas, cobros, compras o
 * costos: solo ADMIN puede desasignarla (reasignarla, con motivo, también
 * puede ACCOUNTANT).
 */
export interface SystemKeyDefinition {
  key: AccountingSystemKey;
  label: string;
  /** Evento(s) de negocio que dejan de poder contabilizarse si falta. */
  usedBy: string;
  /** Tipos de cuenta compatibles. */
  compatibleTypes: readonly AccountType[];
  /** Requerida para operar el módulo que la usa. */
  required: boolean;
  central: boolean;
}

const A = AccountType;

export const SYSTEM_KEY_REGISTRY: readonly SystemKeyDefinition[] = [
  {
    key: AccountingSystemKey.CASH,
    label: 'Caja',
    usedBy: 'Cobros en efectivo',
    compatibleTypes: [A.ASSET],
    required: true,
    central: true,
  },
  {
    key: AccountingSystemKey.BANK,
    label: 'Bancos',
    usedBy: 'Cobros bancarios / digitales',
    compatibleTypes: [A.ASSET],
    required: true,
    central: true,
  },
  {
    key: AccountingSystemKey.ACCOUNTS_RECEIVABLE,
    label: 'Cuentas por cobrar',
    usedBy: 'Ventas y cobros',
    compatibleTypes: [A.ASSET],
    required: true,
    central: true,
  },
  {
    key: AccountingSystemKey.VAT_PAYABLE,
    label: 'IGV por pagar',
    usedBy: 'Ventas',
    compatibleTypes: [A.LIABILITY],
    required: true,
    central: true,
  },
  {
    key: AccountingSystemKey.SALES_REVENUE,
    label: 'Ingresos por ventas',
    usedBy: 'Ventas',
    compatibleTypes: [A.REVENUE],
    required: true,
    central: true,
  },
  {
    key: AccountingSystemKey.DISCOUNTS,
    label: 'Descuentos',
    usedBy: 'Ventas con descuento',
    compatibleTypes: [A.CONTRA_REVENUE, A.EXPENSE],
    required: true,
    central: true,
  },
  {
    key: AccountingSystemKey.ACCOUNTS_PAYABLE,
    label: 'Cuentas por pagar',
    usedBy: 'Facturas de compra y pagos a proveedores',
    compatibleTypes: [A.LIABILITY],
    required: false,
    central: true,
  },
  {
    key: AccountingSystemKey.VAT_RECEIVABLE,
    label: 'IGV crédito fiscal',
    usedBy: 'Facturas de compra',
    compatibleTypes: [A.ASSET],
    required: false,
    central: true,
  },
  {
    key: AccountingSystemKey.PURCHASE_RESALE_INVENTORY,
    label: 'Compras para reventa (inventario)',
    usedBy: 'Líneas de compra con destino reventa',
    compatibleTypes: [A.ASSET, A.COST, A.EXPENSE],
    required: false,
    central: false,
  },
  {
    key: AccountingSystemKey.PURCHASE_INTERNAL_CONSUMPTION,
    label: 'Compras de consumo interno',
    usedBy: 'Líneas de compra de consumo interno',
    compatibleTypes: [A.ASSET, A.COST, A.EXPENSE],
    required: false,
    central: false,
  },
  {
    key: AccountingSystemKey.PURCHASE_FIXED_ASSET,
    label: 'Compras de activo fijo',
    usedBy: 'Líneas de compra de activo fijo',
    compatibleTypes: [A.ASSET],
    required: false,
    central: false,
  },
  {
    key: AccountingSystemKey.PURCHASE_OPERATING_EXPENSE,
    label: 'Compras de gasto operativo',
    usedBy: 'Líneas de compra de gasto',
    compatibleTypes: [A.EXPENSE, A.COST, A.ASSET],
    required: false,
    central: false,
  },
  {
    key: AccountingSystemKey.PURCHASE_OTHER,
    label: 'Otras compras',
    usedBy: 'Líneas de compra de otro destino',
    compatibleTypes: [A.ASSET, A.COST, A.EXPENSE],
    required: false,
    central: false,
  },
  {
    key: AccountingSystemKey.COST_OF_GOODS_SOLD,
    label: 'Costo de ventas',
    usedBy: 'Ventas con costeo',
    compatibleTypes: [A.COST, A.EXPENSE],
    required: false,
    central: true,
  },
  {
    key: AccountingSystemKey.FX_GAIN_REALIZED,
    label: 'Diferencia de cambio realizada (ganancia)',
    usedBy: 'Pagos a proveedores en moneda extranjera',
    compatibleTypes: [A.REVENUE],
    required: false,
    central: false,
  },
  {
    key: AccountingSystemKey.FX_LOSS_REALIZED,
    label: 'Diferencia de cambio realizada (pérdida)',
    usedBy: 'Pagos a proveedores en moneda extranjera',
    compatibleTypes: [A.EXPENSE],
    required: false,
    central: false,
  },
  {
    key: AccountingSystemKey.INCOME_SUMMARY,
    label: 'Resumen de resultados (determinación)',
    usedBy: 'Cierre anual',
    compatibleTypes: [A.EQUITY],
    required: false,
    central: false,
  },
  {
    key: AccountingSystemKey.RETAINED_EARNINGS,
    label: 'Resultados acumulados',
    usedBy: 'Cierre anual',
    compatibleTypes: [A.EQUITY],
    required: false,
    central: false,
  },
];

export const SYSTEM_KEY_BY_NAME: ReadonlyMap<
  AccountingSystemKey,
  SystemKeyDefinition
> = new Map(SYSTEM_KEY_REGISTRY.map((d) => [d.key, d]));

export function systemKeyDefinition(
  key: AccountingSystemKey,
): SystemKeyDefinition {
  const def = SYSTEM_KEY_BY_NAME.get(key);
  if (def === undefined) {
    throw new Error(`Clave del motor sin definición en el registro: ${key}`);
  }
  return def;
}
