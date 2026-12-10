const pad = (n: number) => String(n).padStart(2, '0');

function parse(month: string): { year: number; index: number } {
  const [year, m] = month.split('-').map(Number);
  return { year, index: m - 1 };
}

function format(year: number, index: number): string {
  const d = new Date(Date.UTC(year, index, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

/** `YYYY-MM` of the UTC month containing `now`. */
export function currentMonth(now: Date = new Date()): string {
  return format(now.getUTCFullYear(), now.getUTCMonth());
}

/** The month `delta` months after (or before, when negative) `month`. */
export function shiftMonth(month: string, delta: number): string {
  const { year, index } = parse(month);
  return format(year, index + delta);
}

/** The half-open UTC range `[from, to)` of a month as `YYYY-MM-DD`, with every day in it. */
export function monthRange(month: string): { from: string; to: string; days: string[] } {
  const { year, index } = parse(month);
  const count = new Date(Date.UTC(year, index + 1, 0)).getUTCDate();
  const days = Array.from({ length: count }, (_, i) => `${month}-${pad(i + 1)}`);
  return { from: `${month}-01`, to: `${shiftMonth(month, 1)}-01`, days };
}
