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
});
