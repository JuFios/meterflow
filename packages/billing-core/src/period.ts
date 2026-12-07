export interface Period {
  start: Date;
  end: Date;
}

/** Billing period (calendar month) that contains `date`. */
export function periodFor(date: Date): Period {
  const start = new Date(date.getFullYear(), date.getMonth(), 1);
  const end = new Date(date.getFullYear(), date.getMonth() + 1, 1);
  return { start, end };
}

/** Periods are half-open: `start` belongs to the period, `end` already to the next one. */
export function inPeriod(ts: Date, period: Period): boolean {
  return ts >= period.start && ts < period.end;
}
