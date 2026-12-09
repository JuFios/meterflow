import { retryDelaySeconds } from '../src/webhook-retry';

describe('retryDelaySeconds', () => {
  it('starts between 30 and 60 seconds', () => {
    expect(retryDelaySeconds(1, () => 0)).toBe(30);
    expect(retryDelaySeconds(1, () => 0.999999)).toBe(60);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])('stays within [cap / 2, cap] for attempt %i', (attempt) => {
    const cap = Math.min(3600, 60 * 2 ** (attempt - 1));
    for (const random of [0, 0.5, 0.999999]) {
      const delay = retryDelaySeconds(attempt, () => random);
      expect(Number.isInteger(delay)).toBe(true);
      expect(delay).toBeGreaterThanOrEqual(cap / 2);
      expect(delay).toBeLessThanOrEqual(cap);
    }
  });

  it.each([7, 20, 2000])('never exceeds one hour (attempt %i)', (attempt) => {
    expect(retryDelaySeconds(attempt, () => 0.999999)).toBeLessThanOrEqual(3600);
    expect(retryDelaySeconds(attempt, () => 0)).toBeGreaterThanOrEqual(1800);
  });

  it.each([0, -1, 1.5, NaN])('rejects attempt %p', (attempt) => {
    expect(() => retryDelaySeconds(attempt)).toThrow(RangeError);
  });
});
