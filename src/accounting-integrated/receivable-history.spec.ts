import { BadRequestException } from '@nestjs/common';
import {
  agingFor,
  dueDateFromTerms,
  optionalDateParam,
} from './receivable-history';

describe('receivable-history', () => {
  it.each([
    ['2026-03-31', 'NOT_DUE', 0],
    ['2026-03-15', 'NOT_DUE', 0],
    ['2026-04-01', 'D1_30', 1],
    ['2026-04-30', 'D1_30', 30],
    ['2026-05-01', 'D31_60', 31],
    ['2026-06-29', 'D61_90', 90],
    ['2026-06-30', 'D90_PLUS', 91],
  ])('al %s el tramo es %s', (asOf, bucket, daysPastDue) => {
    expect(agingFor(asOf, '2026-03-31')).toEqual({ bucket, daysPastDue });
  });

  it('sin vencimiento nunca está vencida', () => {
    expect(agingFor('2030-01-01', null)).toEqual({
      bucket: 'NO_DUE_DATE',
      daysPastDue: null,
    });
  });

  it('el plazo parte del día de Lima, no del día UTC', () => {
    // 20:00 en Lima del 1 de marzo = 2 de marzo en UTC.
    expect(dueDateFromTerms(new Date('2026-03-02T01:00:00Z'), 0)).toBe(
      '2026-03-01',
    );
    expect(dueDateFromTerms(new Date('2026-03-02T01:00:00Z'), 30)).toBe(
      '2026-03-31',
    );
    expect(dueDateFromTerms(new Date('2026-03-02T05:00:00Z'), 0)).toBe(
      '2026-03-02',
    );
  });

  it('valida el parámetro de fecha', () => {
    expect(optionalDateParam(undefined, 'asOf')).toBeUndefined();
    expect(optionalDateParam('', 'asOf')).toBeUndefined();
    expect(optionalDateParam('2026-02-28', 'asOf')).toBe('2026-02-28');
    for (const bad of ['2026-02-30', 'ayer', ['2026-01-01']])
      expect(() => optionalDateParam(bad, 'asOf')).toThrow(BadRequestException);
  });
});
