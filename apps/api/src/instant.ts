// RFC 3339 date-time with an explicit offset; up to six fractional digits, the precision Postgres keeps.
const INSTANT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

// Postgres itself fails beyond ±15:59; a real UTC offset never exceeds 14:00.
const MAX_OFFSET_MINUTES = 14 * 60;

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  fraction: string;
  offsetMinutes: number;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

// Range checks are explicit: Date.parse accepts some impossible dates and would decide nothing here.
function parse(text: unknown): Parts | null {
  if (typeof text !== 'string') return null;
  const m = INSTANT_PATTERN.exec(text);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  // Postgres refuses year 0000; there is no leap second.
  if (year < 1 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offsetMinutes = 0;
  if (m[8] !== undefined) {
    const offsetMinute = Number(m[10]);
    const total = Number(m[9]) * 60 + offsetMinute;
    if (offsetMinute > 59 || total > MAX_OFFSET_MINUTES) return null;
    offsetMinutes = m[8] === '-' ? -total : total;
  }
  return { year, month, day, hour, minute, second, fraction: m[7] ?? '', offsetMinutes };
}

/**
 * True for an RFC 3339 date-time with an explicit offset that Postgres stores exactly: a real calendar date,
 * years 0001–9999, no leap second, at most six fractional digits, an offset within ±14:00.
 */
export function isInstant(text: unknown): text is string {
  return parse(text) !== null;
}

// Days since 1970-01-01 of a proleptic Gregorian date (days-from-civil).
function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

/** Microseconds since 1970-01-01T00:00:00Z of a text accepted by `isInstant`; exact, no floats. */
export function instantMicros(text: string): bigint {
  const p = parse(text);
  if (p === null) throw new RangeError('not an RFC 3339 date-time with an offset');
  const seconds =
    BigInt(daysFromCivil(p.year, p.month, p.day)) * 86400n + BigInt(p.hour * 3600 + p.minute * 60 + p.second);
  const fractionMicros = BigInt(p.fraction.padEnd(6, '0'));
  return seconds * 1_000_000n + fractionMicros - BigInt(p.offsetMinutes) * 60_000_000n;
}
