import { prorate } from '../src';

const utc = (day: string) => new Date(`${day}T00:00:00Z`);

describe('proration', () => {
  it.each([
    ['half of February 2026 (14 of 28 days)', 3000n, '2026-02-15', '2026-03-01', 1500n],
    ['a whole 31-day month', 3100n, '2026-01-01', '2026-02-01', 3100n],
    ['a whole leap February (29 days)', 2900n, '2028-02-01', '2028-03-01', 2900n],
    ['one day of a 31-day month', 1000n, '2026-01-31', '2026-02-01', 32n],
  ])('prorates by the exact days of the month: %s', (_name, amount, from, to, expected) => {
    expect(prorate(amount, utc(from), utc(to))).toBe(expected);
  });

  it('credits unused days as the exact mirror of the charge', () => {
    expect(prorate(-3000n, utc('2026-02-15'), utc('2026-03-01'))).toBe(-1500n);
  });

  it('rounds half a cent away from zero for charges and credits alike', () => {
    expect(prorate(1n, utc('2026-04-01'), utc('2026-04-16'))).toBe(1n);
    expect(prorate(-1n, utc('2026-04-01'), utc('2026-04-16'))).toBe(-1n);
  });

  it.each([
    ['from is not at midnight', new Date('2026-02-15T12:00:00Z'), utc('2026-03-01')],
    ['to is not at midnight', utc('2026-02-15'), new Date('2026-02-20T00:00:01Z')],
    ['from equals to', utc('2026-02-15'), utc('2026-02-15')],
    ['from is after to', utc('2026-02-20'), utc('2026-02-15')],
    ['to is after the end of the month of from', utc('2026-02-15'), utc('2026-03-02')],
    ['from is an invalid date', new Date('nope'), utc('2026-03-01')],
    ['to is an invalid date', utc('2026-02-15'), new Date('nope')],
  ])('rejects an invalid segment: %s', (_name, from, to) => {
    expect(() => prorate(3000n, from, to)).toThrow(RangeError);
  });

  it.each([
    ['2026-02-15', 1500n],
    ['2028-02-15', 1552n],
    ['2026-01-31', 97n],
  ])('splits a base fee of 3000 at a plan change on %s into a mirrored credit and charge', (day, share) => {
    const change = utc(day);
    const monthEnd = new Date(Date.UTC(change.getUTCFullYear(), change.getUTCMonth() + 1, 1));
    expect(prorate(-3000n, change, monthEnd)).toBe(-share);
    expect(prorate(3000n, change, monthEnd)).toBe(share);
  });

  it('accepts a segment ending exactly at the end of the month', () => {
    expect(prorate(3100n, utc('2026-12-31'), utc('2027-01-01'))).toBe(100n);
  });
});
