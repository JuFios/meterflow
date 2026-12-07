const DAY_MS = 24 * 60 * 60 * 1000;

/** Share of a monthly amount for the days [from, to). */
export function prorate(amountCents: bigint, from: Date, to: Date): bigint {
  const remainingDays = Math.ceil((to.getTime() - from.getTime()) / DAY_MS);
  return BigInt(Math.round((Number(amountCents) * remainingDays) / 30));
}
