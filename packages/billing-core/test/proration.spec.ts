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
});
