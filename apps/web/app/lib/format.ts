const INTEGER = /^-?\d+$/;

/** Formats integer cents as dollars using only string/BigInt arithmetic. */
export function formatCents(cents: string | bigint): string {
  const text = typeof cents === 'bigint' ? cents.toString() : cents;
  if (!INTEGER.test(text)) throw new Error(`Not an integer amount of cents: "${text}"`);
  const value = BigInt(text);
  const abs = value < 0n ? -value : value;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fraction = (abs % 100n).toString().padStart(2, '0');
  return `${value < 0n ? '-' : ''}$${whole}.${fraction}`;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `YYYY-MM-DD` of the UTC calendar day. */
export function formatDay(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** `YYYY-MM-DD HH:mm UTC`. */
export function formatUtc(iso: string): string {
  const d = new Date(iso);
  return `${formatDay(iso)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

/** Compares two decimal strings exactly (-1, 0 or 1), without going through binary floats. */
export function compareDecimals(a: string, b: string): number {
  const [x, y] = [DECIMAL.exec(a), DECIMAL.exec(b)];
  if (!x || !y) throw new Error(`Not a decimal: "${x ? b : a}"`);
  const scale = Math.max((x[3] ?? '').length, (y[3] ?? '').length);
  const scaled = (m: RegExpExecArray) => BigInt(`${m[1]}${m[2]}${(m[3] ?? '').padEnd(scale, '0')}`);
  const [p, q] = [scaled(x), scaled(y)];
  return p === q ? 0 : p > q ? 1 : -1;
}
