import fc from 'fast-check';
import type { MeterRule } from '../../src';

const MICRO = 1_000_000n;

/** Formats micro-units (value x 10^6) as a decimal string with exactly 6 decimals. */
export function formatMicros(m: bigint): string {
  const whole = m / MICRO;
  const frac = (m % MICRO).toString().padStart(6, '0');
  return `${whole}.${frac}`;
}

export const quantityArb: fc.Arbitrary<bigint> = fc.bigInt({ min: 0n, max: 10n ** 13n });
export const priceArb: fc.Arbitrary<bigint> = fc.bigInt({ min: 0n, max: 100n * MICRO });

export type Model = 'per_unit' | 'graduated' | 'volume' | 'package';
export const MODELS: readonly Model[] = ['per_unit', 'graduated', 'volume', 'package'];

/** A rule plus the tier bounds (micro-units) it was built from. */
export interface GeneratedRule {
  rule: MeterRule;
  bounds: bigint[];
}

const tiersArb = fc
  .tuple(
    fc.uniqueArray(fc.bigInt({ min: 1n, max: 10n ** 13n }), { minLength: 0, maxLength: 4 }),
    fc.array(priceArb, { minLength: 5, maxLength: 5 }),
  )
  .map(([unsorted, prices]) => {
    const bounds = [...unsorted].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const tiers = [...bounds.map((b) => formatMicros(b)), null].map((upTo, i) => ({
      upTo,
      unitPrice: formatMicros(prices[i]),
    }));
    return { bounds, tiers };
  });

export function ruleArb(model: Model): fc.Arbitrary<GeneratedRule> {
  switch (model) {
    case 'per_unit':
      return priceArb.map((p) => ({
        rule: { model, unitPrice: formatMicros(p) },
        bounds: [],
      }));
    case 'package':
      return fc
        .tuple(fc.bigInt({ min: 1n, max: 10n ** 9n }), priceArb)
        .map(([size, price]) => ({
          rule: { model, packageSize: formatMicros(size), packagePrice: formatMicros(price) },
          bounds: [],
        }));
    default:
      return tiersArb.map(({ bounds, tiers }) => ({
        rule: { model, tiers } as MeterRule,
        bounds,
      }));
  }
}

/** Splits q into 1-20 non-negative parts (micro-units) that sum exactly to q. */
export function splitOf(q: bigint): fc.Arbitrary<bigint[]> {
  return fc
    .array(fc.bigInt({ min: 0n, max: q }), { minLength: 0, maxLength: 19 })
    .map((cuts) => {
      const sorted = [...cuts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const points = [0n, ...sorted, q];
      return points.slice(1).map((p, i) => p - points[i]);
    });
}

export function partsAsStrings(parts: readonly bigint[]): string[] {
  return parts.map(formatMicros);
}
