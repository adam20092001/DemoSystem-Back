import { Prisma } from '@prisma/client';

const ZERO = new Prisma.Decimal(0);

export interface FifoLayerState {
  id: string;
  remainingQuantity: Prisma.Decimal;
  remainingValue: Prisma.Decimal;
}

export interface FifoAllocation {
  layerId: string;
  quantity: Prisma.Decimal;
  value: Prisma.Decimal;
}

export interface FifoPlan {
  allocations: FifoAllocation[];
  totalCost: Prisma.Decimal;
  unitCost: Prisma.Decimal;
}

/**
 * R7 (D-04): plan FIFO puro. Consume las capas en el orden recibido (más antigua primero).
 * Una capa consumida por completo aporta exactamente su valor restante; una capa consumida
 * parcialmente aporta `valor restante × cantidad / cantidad restante` (HALF_UP a 2 decimales).
 * Devuelve null si las capas no alcanzan para la cantidad pedida (nunca consume parcialmente).
 */
export function planFifoConsumption(
  layers: FifoLayerState[],
  quantity: Prisma.Decimal,
): FifoPlan | null {
  let pending = quantity;
  let totalCost = ZERO;
  const allocations: FifoAllocation[] = [];
  for (const layer of layers) {
    if (pending.lessThanOrEqualTo(0)) {
      break;
    }
    if (layer.remainingQuantity.lessThanOrEqualTo(0)) {
      continue;
    }
    const take = Prisma.Decimal.min(pending, layer.remainingQuantity);
    const value = take.equals(layer.remainingQuantity)
      ? layer.remainingValue
      : layer.remainingValue
          .mul(take)
          .dividedBy(layer.remainingQuantity)
          .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    allocations.push({ layerId: layer.id, quantity: take, value });
    totalCost = totalCost.plus(value);
    pending = pending.minus(take);
  }
  if (pending.greaterThan(0)) {
    return null;
  }
  const unitCost = quantity.isZero()
    ? ZERO
    : totalCost
        .dividedBy(quantity)
        .toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP);
  return { allocations, totalCost, unitCost };
}

/**
 * Reparte un importe entre la parte que sigue en existencias y la ya consumida/vendida, en
 * proporción a cantidades. La parte "disponible" se redondea a 2 decimales (HALF_UP) y la
 * "vendida" absorbe el residuo exacto, de modo que la suma siempre iguala el importe.
 */
export function splitByAvailability(
  amount: Prisma.Decimal,
  receivedQuantity: Prisma.Decimal,
  availableQuantity: Prisma.Decimal,
): { toInventory: Prisma.Decimal; toCostOfSales: Prisma.Decimal } {
  if (receivedQuantity.lessThanOrEqualTo(0) || amount.isZero()) {
    return { toInventory: ZERO, toCostOfSales: amount };
  }
  const available = Prisma.Decimal.min(
    Prisma.Decimal.max(availableQuantity, ZERO),
    receivedQuantity,
  );
  const toInventory = available.equals(receivedQuantity)
    ? amount
    : amount
        .mul(available)
        .dividedBy(receivedQuantity)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return { toInventory, toCostOfSales: amount.minus(toInventory) };
}
