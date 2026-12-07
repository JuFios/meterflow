import type { DecimalString } from './types';

export class InvalidDecimalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDecimalError';
  }
}

/** Exact decimal: value = units / 10^scale, scale >= 0. */
export interface Dec {
  readonly units: bigint;
  readonly scale: number;
}

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;
const MAX_INT_DIGITS = 30;
const MAX_FRAC_DIGITS = 18;

function pow10(k: number): bigint {
  return 10n ** BigInt(k);
}

function preview(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? String(input);
  } catch {
    text = '[unprintable]';
  }
  return text.length > 40 ? `${text.slice(0, 40)}...` : text;
}

export function parseDecimal(text: DecimalString): Dec {
  if (typeof text !== 'string' || !DECIMAL_RE.test(text)) {
    throw new InvalidDecimalError(`Invalid decimal: ${preview(text)}`);
  }
  const negative = text.startsWith('-');
  const body = negative ? text.slice(1) : text;
  const [intPart, fracPart = ''] = body.split('.');
  if (intPart.length > MAX_INT_DIGITS || fracPart.length > MAX_FRAC_DIGITS) {
    throw new InvalidDecimalError(`Decimal out of range: ${preview(text)}`);
  }
  const units = BigInt(intPart + fracPart);
  return { units: negative ? -units : units, scale: fracPart.length };
}

export function formatDecimal(d: Dec): DecimalString {
  const negative = d.units < 0n;
  const abs = negative ? -d.units : d.units;
  let digits = abs.toString();
  if (d.scale > 0) {
    digits = digits.padStart(d.scale + 1, '0');
    const intPart = digits.slice(0, digits.length - d.scale);
    const fracPart = digits.slice(digits.length - d.scale).replace(/0+$/, '');
    digits = fracPart === '' ? intPart : `${intPart}.${fracPart}`;
  }
  return negative && abs !== 0n ? `-${digits}` : digits;
}

function align(a: Dec, b: Dec): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [
    a.units * pow10(scale - a.scale),
    b.units * pow10(scale - b.scale),
    scale,
  ];
}

export function decAdd(a: Dec, b: Dec): Dec {
  const [x, y, scale] = align(a, b);
  return { units: x + y, scale };
}

export function decSub(a: Dec, b: Dec): Dec {
  const [x, y, scale] = align(a, b);
  return { units: x - y, scale };
}

export function decMul(a: Dec, b: Dec): Dec {
  return { units: a.units * b.units, scale: a.scale + b.scale };
}

export function decCompare(a: Dec, b: Dec): -1 | 0 | 1 {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function decMin(a: Dec, b: Dec): Dec {
  return decCompare(a, b) <= 0 ? a : b;
}

export function decCeilDiv(a: Dec, b: Dec): bigint {
  if (a.units < 0n) throw new RangeError('decCeilDiv requires a >= 0');
  if (b.units <= 0n) throw new RangeError('decCeilDiv requires b > 0');
  const [x, y] = align(a, b);
  return (x + y - 1n) / y;
}

export function divRoundHalfAwayFromZero(n: bigint, d: bigint): bigint {
  if (d <= 0n) throw new RangeError('divisor must be positive');
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const q = (2n * abs + d) / (2n * d);
  return negative ? -q : q;
}

export function roundToCents(dollars: Dec): bigint {
  return divRoundHalfAwayFromZero(dollars.units * 100n, pow10(dollars.scale));
}

export function sumDecimals(values: readonly DecimalString[]): DecimalString {
  let acc: Dec = { units: 0n, scale: 0 };
  for (const v of values) acc = decAdd(acc, parseDecimal(v));
  return formatDecimal(acc);
}
