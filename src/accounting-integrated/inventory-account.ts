import { AccountingSystemKey, Prisma } from '@prisma/client';
import { resolveHistoricalInventoryAccountForProduct } from '../inventory-valuation/cogs-account-resolver';
import { businessConflict } from './common';

/**
 * R7 (cierre): cuenta de existencias de un producto para devoluciones. Orden: cuenta configurada en la
 * categoría > cuenta histórica de la compra (misma regla del costo de ventas) > clave de existencias de
 * reventa. Sin ninguna: 409 explícito (nunca se asume una cuenta).
 */
export async function resolveInventoryAccountId(
  tx: Prisma.TransactionClient,
  productId: string,
): Promise<string> {
  const product = await tx.product.findUniqueOrThrow({
    where: { id: productId },
    select: { category: { select: { inventoryAccountId: true } } },
  });
  if (product.category.inventoryAccountId !== null)
    return product.category.inventoryAccountId;
  const historical = await resolveHistoricalInventoryAccountForProduct(
    tx,
    productId,
  );
  if (historical !== null) return historical.accountId;
  const resale = await tx.account.findFirst({
    where: {
      systemKey: AccountingSystemKey.PURCHASE_RESALE_INVENTORY,
      status: 'ACTIVE',
    },
    select: { id: true },
  });
  if (resale !== null) return resale.id;
  throw businessConflict(
    'Configure la cuenta de existencias de la categoría o la clave PURCHASE_RESALE_INVENTORY',
    'INVENTORY_ACCOUNT_REQUIRED',
  );
}
