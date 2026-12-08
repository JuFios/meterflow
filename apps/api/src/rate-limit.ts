interface Bucket {
  tokens: number;
  at: number;
}

/** A token bucket per key: starts full, refills continuously at `ratePerSecond` up to `burst`. */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly ratePerSecond: number;
  private readonly burst: number;
  private readonly now: () => number;

  constructor(opts: { ratePerSecond: number; burst: number; now?: () => number }) {
    this.ratePerSecond = opts.ratePerSecond;
    this.burst = opts.burst;
    this.now = opts.now ?? Date.now;
  }

  /** Takes `tokens` from `key`'s bucket if it holds that many; otherwise takes nothing. */
  take(key: string, tokens: number): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    if (tokens > this.burst) throw new Error(`cannot take ${tokens} tokens from a bucket of ${this.burst}`);
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      bucket = { tokens: this.burst, at: now };
      this.buckets.set(key, bucket);
    } else {
      const elapsedSeconds = Math.max(0, now - bucket.at) / 1000;
      bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSeconds * this.ratePerSecond);
      bucket.at = now;
    }
    if (bucket.tokens >= tokens) {
      bucket.tokens -= tokens;
      return { allowed: true };
    }
    const retryAfterSeconds = Math.max(1, Math.ceil((tokens - bucket.tokens) / this.ratePerSecond));
    return { allowed: false, retryAfterSeconds };
  }
}
