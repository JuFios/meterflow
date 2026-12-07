import { inPeriod, periodFor } from '../src';

describe('periods', () => {
  it('excludes the next period start from the current period', () => {
    const period = periodFor(new Date(2026, 10, 15));
    expect(inPeriod(period.end, period)).toBe(false);
  });

  it('includes the first instant of the period', () => {
    const period = periodFor(new Date(2026, 10, 15));
    expect(inPeriod(period.start, period)).toBe(true);
  });

  it.each([
    ['2026-11-30T23:59:59.999Z', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'],
    ['2026-12-01T00:00:00Z', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'],
    ['2026-12-01T01:30:00+02:00', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'],
    ['2026-11-30T20:00:00-05:00', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'],
    ['2028-02-29T12:00:00Z', '2028-02-01T00:00:00.000Z', '2028-03-01T00:00:00.000Z'],
  ])('puts an instant into its UTC calendar month (%s)', (instant, start, end) => {
    const period = periodFor(new Date(instant));
    expect({ start: period.start.toISOString(), end: period.end.toISOString() }).toEqual({ start, end });
  });
});
