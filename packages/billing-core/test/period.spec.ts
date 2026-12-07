import { daysInPeriod, inPeriod, monthPeriod, periodFor } from '../src';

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

describe('month periods', () => {
  it('builds February 2026 with 28 days', () => {
    const period = monthPeriod('2026-02');
    expect(period.start.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(period.end.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(daysInPeriod(period)).toBe(28);
  });

  it('counts 29 days in a leap February', () => {
    expect(daysInPeriod(monthPeriod('2028-02'))).toBe(29);
  });

  it('keeps two-digit years as they are', () => {
    expect(monthPeriod('0050-01').start.toISOString()).toBe('0050-01-01T00:00:00.000Z');
  });

  it('rolls December over into the next year', () => {
    expect(monthPeriod('2026-12').end.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('counts the days of 31 and 30 day months', () => {
    expect(daysInPeriod(monthPeriod('2026-01'))).toBe(31);
    expect(daysInPeriod(monthPeriod('2026-04'))).toBe(30);
  });

  it.each(['2026-13', '2026-00', '2026-1', '26-01', '2026-01-01', ''])(
    'rejects the malformed month %j',
    (input) => {
      expect(() => monthPeriod(input)).toThrow(RangeError);
    },
  );

  it('rejects an invalid date', () => {
    expect(() => periodFor(new Date('not a date'))).toThrow(RangeError);
  });

  it('counts the days of the period containing an instant', () => {
    expect(daysInPeriod(periodFor(new Date('2026-07-15T12:00:00Z')))).toBe(31);
  });
});
