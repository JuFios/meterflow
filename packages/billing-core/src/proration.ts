const DAY_MS = 24 * 60 * 60 * 1000;

/** Charge for the part of a period that remains after `changeAt`. */
export function prorate(amountCents: number, changeAt: Date, periodEnd: Date): number {
  const remainingDays = Math.ceil((periodEnd.getTime() - changeAt.getTime()) / DAY_MS);
  return Math.round((amountCents * remainingDays) / 30);
}
