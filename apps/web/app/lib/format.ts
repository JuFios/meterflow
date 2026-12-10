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
