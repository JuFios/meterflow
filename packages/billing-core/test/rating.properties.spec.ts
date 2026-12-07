import fc from 'fast-check';
import { ratePlan, rateMeter, sumDecimals } from '../src';
import {
  MODELS,
  formatMicros,
  partsAsStrings,
  quantityArb,
  ruleArb,
  splitOf,
} from './support/arbitraries';

const RUNS = { numRuns: 200 };

describe('rating properties', () => {
  describe.each(MODELS)('%s', (model) => {
    it('total equals the sum of line amounts', () => {
      fc.assert(
        fc.property(
          ruleArb(model),
          fc.integer({ min: 0, max: 1_000_000 }),
          quantityArb,
          ({ rule }, baseCents, q) => {
            const result = ratePlan(
              { id: 'p', name: 'P', baseCents, meters: { m: rule } },
              { m: formatMicros(q) },
            );
            const sum = result.lines.reduce((acc, l) => acc + l.amountCents, 0n);
            expect(result.totalCents).toBe(sum);
          },
        ),
        RUNS,
      );
    });

    it('is invariant under splitting usage into parts, in any order', () => {
      fc.assert(
        fc.property(
          ruleArb(model),
          quantityArb.chain((q) =>
            splitOf(q).chain((parts) =>
              fc.tuple(
                fc.constant(q),
                fc.constant(parts),
                fc.shuffledSubarray(parts, { minLength: parts.length, maxLength: parts.length }),
              ),
            ),
          ),
          ({ rule }, [q, parts, shuffled]) => {
            const expected = rateMeter(rule, formatMicros(q));
            expect(rateMeter(rule, sumDecimals(partsAsStrings(parts)))).toBe(expected);
            expect(rateMeter(rule, sumDecimals(partsAsStrings(shuffled)))).toBe(expected);
          },
        ),
        RUNS,
      );
    });
  });

  // Volume is excluded below on purpose: its charge drops just above a bound when
  // the next tier is cheaper. Package is a step function, so it has no continuity property.
  describe.each(['per_unit', 'graduated', 'package'] as const)('%s monotonicity', (model) => {
    it('never charges less for more usage', () => {
      fc.assert(
        fc.property(ruleArb(model), quantityArb, quantityArb, ({ rule }, a, b) => {
          const [q1, q2] = a <= b ? [a, b] : [b, a];
          expect(rateMeter(rule, formatMicros(q1))).toBeLessThanOrEqual(
            rateMeter(rule, formatMicros(q2)),
          );
        }),
        RUNS,
      );
    });
  });

  describe('graduated continuity', () => {
    it('moves by at most one cent across a tier bound', () => {
      const eps = 1n;
      fc.assert(
        fc.property(ruleArb('graduated'), ({ rule, bounds }) => {
          for (const b of bounds) {
            const at = rateMeter(rule, formatMicros(b));
            const above = rateMeter(rule, formatMicros(b + eps));
            expect(above - at >= 0n && above - at <= 1n).toBe(true);
            if (b >= eps) {
              const below = rateMeter(rule, formatMicros(b - eps));
              expect(at - below >= 0n && at - below <= 1n).toBe(true);
            }
          }
        }),
        RUNS,
      );
    });
  });
});
