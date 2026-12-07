export interface Period {
  start: Date;
  end: Date;
}

const MS_PER_DAY = 86_400_000;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

// setUTCFullYear, unlike Date.UTC, does not map the years 0-99 to 1900-1999.
function utcMidnight(year: number, monthIndex: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, 1);
  return date;
}

function utcMonth(year: number, monthIndex: number): Period {
  return { start: utcMidnight(year, monthIndex), end: utcMidnight(year, monthIndex + 1) };
}

/** UTC calendar month containing `instant`, as [start, end). Throws RangeError for an invalid Date. */
export function periodFor(instant: Date): Period {
  if (Number.isNaN(instant.getTime())) {
    throw new RangeError('Invalid date');
  }
  return utcMonth(instant.getUTCFullYear(), instant.getUTCMonth());
}

/** UTC calendar month for "YYYY-MM" (month 01-12), as [start, end). Throws RangeError otherwise. */
export function monthPeriod(month: string): Period {
  if (typeof month !== 'string' || !MONTH_PATTERN.test(month)) {
    throw new RangeError(`Invalid month ${JSON.stringify(month)}, expected YYYY-MM`);
  }
  return utcMonth(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1);
}

/** Number of whole UTC days in the period. */
export function daysInPeriod(period: Period): number {
  return (period.end.getTime() - period.start.getTime()) / MS_PER_DAY;
}

/** Periods are half-open: `start` belongs to the period, `end` already to the next one. */
export function inPeriod(ts: Date, period: Period): boolean {
  return ts >= period.start && ts < period.end;
}
