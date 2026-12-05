import { DepreciationMethod, Prisma } from '@prisma/client';
import { monthlyDepreciation } from '../accounting-integrated/fixed-assets.service';
import { planFifoConsumption, splitByAvailability } from './fifo';

const d = (v: string): Prisma.Decimal => new Prisma.Decimal(v);

describe('R7 — cálculos monetarios puros', () => {
  describe('planFifoConsumption', () => {
    const layers = [
      { id: 'a', remainingQuantity: d('10'), remainingValue: d('1000.00') },
      { id: 'b', remainingQuantity: d('10'), remainingValue: d('1200.00') },
    ];
    it('consume primero la capa más antigua y completa con la siguiente', () => {
      const plan = planFifoConsumption(layers, d('12'));
      expect(plan?.totalCost.toFixed(2)).toBe('1240.00');
      expect(
        plan?.allocations.map(
          (a) => `${a.layerId}:${a.quantity.toFixed(3)}:${a.value.toFixed(2)}`,
        ),
      ).toEqual(['a:10.000:1000.00', 'b:2.000:240.00']);
    });
    it('una capa consumida por completo aporta exactamente su valor restante (sin residuo de redondeo)', () => {
      const odd = [
        { id: 'x', remainingQuantity: d('3'), remainingValue: d('100.00') },
      ];
      expect(planFifoConsumption(odd, d('3'))?.totalCost.toFixed(2)).toBe(
        '100.00',
      );
      expect(planFifoConsumption(odd, d('1'))?.totalCost.toFixed(2)).toBe(
        '33.33',
      );
    });
    it('no consume parcialmente: si las capas no alcanzan devuelve null', () => {
      expect(planFifoConsumption(layers, d('21'))).toBeNull();
    });
  });

  describe('splitByAvailability (capitalización de mercadería parcialmente vendida)', () => {
    it('reparte en proporción a lo disponible y el residuo exacto va a costo de ventas', () => {
      const r = splitByAvailability(d('100.00'), d('10'), d('6'));
      expect([r.toInventory.toFixed(2), r.toCostOfSales.toFixed(2)]).toEqual([
        '60.00',
        '40.00',
      ]);
      const odd = splitByAvailability(d('100.00'), d('3'), d('1'));
      expect(odd.toInventory.plus(odd.toCostOfSales).toFixed(2)).toBe('100.00');
    });
    it('todo disponible → todo a inventario; nada disponible → todo a costo de ventas', () => {
      expect(
        splitByAvailability(d('50.00'), d('5'), d('5')).toCostOfSales.toFixed(
          2,
        ),
      ).toBe('0.00');
      expect(
        splitByAvailability(d('50.00'), d('5'), d('0')).toInventory.toFixed(2),
      ).toBe('0.00');
    });
  });

  describe('monthlyDepreciation', () => {
    const base = {
      cost: d('1200.00'),
      residual: d('0.00'),
      accumulated: d('0.00'),
      lifeMonths: 12,
      monthsElapsed: 0,
      method: DepreciationMethod.STRAIGHT_LINE,
      annualRate: null,
    };
    it('línea recta: cuota mensual y el último mes absorbe el residuo exacto', () => {
      expect(monthlyDepreciation(base).toFixed(2)).toBe('100.00');
      const third = { ...base, cost: d('1000.00'), lifeMonths: 3 };
      const m1 = monthlyDepreciation(third);
      const m2 = monthlyDepreciation({
        ...third,
        monthsElapsed: 1,
        accumulated: m1,
      });
      const m3 = monthlyDepreciation({
        ...third,
        monthsElapsed: 2,
        accumulated: m1.plus(m2),
      });
      expect(m1.plus(m2).plus(m3).toFixed(2)).toBe('1000.00');
    });
    it('nunca supera el valor depreciable restante ni el residual', () => {
      expect(
        monthlyDepreciation({
          ...base,
          residual: d('200.00'),
          accumulated: d('1000.00'),
        }).toFixed(2),
      ).toBe('0.00');
      expect(
        monthlyDepreciation({
          ...base,
          accumulated: d('1150.00'),
          monthsElapsed: 3,
        }).toFixed(2),
      ).toBe('50.00');
    });
    it('saldo decreciente sobre el valor en libros con tasa informada', () => {
      const dec = {
        ...base,
        method: DepreciationMethod.DECLINING_BALANCE,
        annualRate: d('0.24'),
      };
      expect(monthlyDepreciation(dec).toFixed(2)).toBe('24.00');
    });
  });
});
