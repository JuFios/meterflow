import { TokenBucketLimiter } from '../src/rate-limit';

describe('TokenBucketLimiter', () => {
  let now: number;
  let limiter: TokenBucketLimiter;

  beforeEach(() => {
    now = 1_000_000;
    limiter = new TokenBucketLimiter({ ratePerSecond: 2, burst: 10, now: () => now });
  });

  it('starts full', () => {
    expect(limiter.take('a', 10)).toEqual({ allowed: true });
  });

  it('refuses when empty and rounds the wait up to whole seconds', () => {
    limiter.take('a', 10);
    expect(limiter.take('a', 3)).toEqual({ allowed: false, retryAfterSeconds: 2 });
    expect(limiter.take('a', 1)).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });

  it('refills over time', () => {
    limiter.take('a', 10);
    now += 1500;
    expect(limiter.take('a', 3)).toEqual({ allowed: true });
    expect(limiter.take('a', 1)).toMatchObject({ allowed: false });
  });

  it('never holds more than burst after a long idle', () => {
    limiter.take('a', 10);
    now += 3_600_000;
    expect(limiter.take('a', 10)).toEqual({ allowed: true });
    expect(limiter.take('a', 1)).toMatchObject({ allowed: false });
  });

  it('keeps keys independent', () => {
    limiter.take('a', 10);
    expect(limiter.take('b', 10)).toEqual({ allowed: true });
  });

  it('takes nothing when it refuses', () => {
    limiter.take('a', 8);
    expect(limiter.take('a', 5)).toMatchObject({ allowed: false });
    expect(limiter.take('a', 2)).toEqual({ allowed: true });
  });

  it('throws when asked for more than burst', () => {
    expect(() => limiter.take('a', 11)).toThrow();
  });
});
