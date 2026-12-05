import { Matches } from 'class-validator';

/** Cadena decimal no negativa (p. ej. "4", "4.000"). Reemplaza a IsNumberString({no_symbols}) que rechaza el punto. */
export const IsDecimalString = (): PropertyDecorator =>
  Matches(/^\d+(\.\d{1,8})?$/, {
    message: 'Debe ser un número decimal no negativo',
  });
