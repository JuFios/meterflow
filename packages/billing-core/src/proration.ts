import { divRoundHalfAwayFromZero } from './decimal';
import { daysInPeriod, periodFor } from './period';

const DAY_MS = 86_400_000;

function isUtcMidnight(date: Date): boolean {
  const t = date.getTime();
  return Number.isFinite(t) && ((t % DAY_MS) + DAY_MS) % DAY_MS === 0;
}

function formatInstant(date: Date): string {
  return Number.isNaN(date.getTime()) ? 'Invalid Date' : date.toISOString();
}

/**
 * Share of a monthly amount for the whole UTC days [from, to) of one month:
 * amount × days / days in that month, rounded half away from zero (a credit is the exact mirror of a charge).
 */
export function prorate(amountCents: bigint, from: Date, to: Date): bigint {
  if (!isUtcMidnight(from)) {
    throw new RangeError(`prorate: from must be a valid date at midnight UTC, got ${formatInstant(from)}`);
  }
  if (!isUtcMidnight(to)) {
    throw new RangeError(`prorate: to must be a valid date at midnight UTC, got ${formatInstant(to)}`);
  }
  if (from.getTime() >= to.getTime()) {
    throw new RangeError(`prorate: from must be before to, got ${formatInstant(from)} and ${formatInstant(to)}`);
  }
  const period = periodFor(from);
  if (to.getTime() > period.end.getTime()) {
    throw new RangeError(
      `prorate: to must not be after the end of the month of from (${formatInstant(period.end)}), got ${formatInstant(to)}`,
    );
  }
  const days = BigInt((to.getTime() - from.getTime()) / DAY_MS);
  return divRoundHalfAwayFromZero(amountCents * days, BigInt(daysInPeriod(period)));
}
