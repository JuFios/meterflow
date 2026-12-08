import { loadMonthCloseConfig } from '../src/config';
import { closableMonth } from '../src/month-close';

describe('closableMonth', () => {
  const cases: Array<[string, number, string]> = [
    ['2026-12-01T00:59:59Z', 60, '2026-10'],
    ['2026-12-01T01:00:00Z', 60, '2026-11'],
    ['2026-12-01T00:00:00Z', 0, '2026-11'],
    ['2026-11-30T23:59:59.999Z', 0, '2026-10'],
    ['2028-03-01T00:30:00Z', 0, '2028-02'],
    ['2027-01-01T00:00:00Z', 0, '2026-12'],
    ['2027-01-01T00:30:00Z', 60, '2026-11'],
  ];
  it.each(cases)('at %s with a delay of %i minutes closes %s', (now, delay, expected) => {
    expect(closableMonth(new Date(now), delay)).toBe(expected);
  });
});

describe('loadMonthCloseConfig', () => {
  it('uses the defaults', () => {
    expect(loadMonthCloseConfig({})).toEqual({ startDelayMs: 5000, intervalMs: 300_000, delayMinutes: 60 });
  });

  it('reads custom values', () => {
    expect(loadMonthCloseConfig({ BILLING_CLOSE_INTERVAL_MS: '1000', BILLING_CLOSE_DELAY_MINUTES: '0' })).toEqual({
      startDelayMs: 5000,
      intervalMs: 1000,
      delayMinutes: 0,
    });
  });

  it.each(['999', '86400001', 'abc', '1.5'])('rejects BILLING_CLOSE_INTERVAL_MS %s', (value) => {
    expect(() => loadMonthCloseConfig({ BILLING_CLOSE_INTERVAL_MS: value })).toThrow('BILLING_CLOSE_INTERVAL_MS');
  });

  it.each(['-1', '10081', 'abc', '1.5'])('rejects BILLING_CLOSE_DELAY_MINUTES %s', (value) => {
    expect(() => loadMonthCloseConfig({ BILLING_CLOSE_DELAY_MINUTES: value })).toThrow('BILLING_CLOSE_DELAY_MINUTES');
  });
});
