const BASE_SECONDS = 60;
const MAX_SECONDS = 3600;

/**
 * Seconds to wait before the next attempt, after attempt number `attempt` (1 for the first) failed.
 * Exponential backoff with "equal jitter", capped at one hour: the delay is drawn from [cap / 2, cap], where cap
 * doubles with every attempt from one minute up to the limit. The lower bound keeps a retry from coming back
 * almost at once; the spread keeps receivers that failed together from being retried together.
 */
export function retryDelaySeconds(attempt: number, random: () => number = Math.random): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError('attempt must be an integer of at least 1');
  // 2^6 * 60 already exceeds the cap, so a large attempt never reaches an overflowing power.
  const cap = Math.min(MAX_SECONDS, BASE_SECONDS * 2 ** Math.min(attempt - 1, 20));
  return Math.round(cap * (0.5 + random() / 2));
}
