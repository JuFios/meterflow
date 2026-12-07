import { PlanDefinitionError, validateMeterRule } from '../src';
import type { MeterRule } from '../src';

function pathOf(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(PlanDefinitionError);
    return (e as PlanDefinitionError).path;
  }
  throw new Error('expected validateMeterRule to throw');
}

const check = (rule: MeterRule, path?: string) => pathOf(() => validateMeterRule(rule, path));

describe('validateMeterRule', () => {
  describe('valid rules', () => {
    it.each<[string, MeterRule]>([
      ['per_unit', { model: 'per_unit', unitPrice: '0.023' }],
      [
        'graduated',
        {
          model: 'graduated',
          tiers: [
            { upTo: '100000', unitPrice: '0' },
            { upTo: '1000000', unitPrice: '0.0023' },
            { upTo: null, unitPrice: '0.0011' },
          ],
        },
      ],
      [
        'volume',
        {
          model: 'volume',
          tiers: [
            { upTo: '1000', unitPrice: '0.01' },
            { upTo: null, unitPrice: '0.008' },
          ],
        },
      ],
      ['package', { model: 'package', packageSize: '100', packagePrice: '2' }],
      ['single open tier', { model: 'graduated', tiers: [{ upTo: null, unitPrice: '0.5' }] }],
    ])('accepts %s', (_name, rule) => {
      expect(() => validateMeterRule(rule)).not.toThrow();
    });
  });

  describe('invalid rules', () => {
    it('rejects per_unit without a price', () => {
      expect(check({ model: 'per_unit' })).toBe('rule.unitPrice');
    });

    it('rejects a negative per_unit price', () => {
      expect(check({ model: 'per_unit', unitPrice: '-1' })).toBe('rule.unitPrice');
    });

    it('rejects a non-decimal per_unit price', () => {
      expect(check({ model: 'per_unit', unitPrice: 'abc' })).toBe('rule.unitPrice');
    });

    it('rejects empty tiers', () => {
      expect(check({ model: 'graduated', tiers: [] })).toBe('rule.tiers');
    });

    it('rejects a bounded last tier', () => {
      expect(check({ model: 'graduated', tiers: [{ upTo: '1000', unitPrice: '0.01' }] })).toBe(
        'rule.tiers[0].upTo',
      );
    });

    it('rejects an open-ended tier in the middle', () => {
      expect(
        check({
          model: 'volume',
          tiers: [
            { upTo: null, unitPrice: '0.01' },
            { upTo: null, unitPrice: '0.02' },
          ],
        }),
      ).toBe('rule.tiers[0].upTo');
    });

    it('rejects equal consecutive bounds', () => {
      expect(
        check({
          model: 'graduated',
          tiers: [
            { upTo: '1000', unitPrice: '0.01' },
            { upTo: '1000', unitPrice: '0.02' },
            { upTo: null, unitPrice: '0.03' },
          ],
        }),
      ).toBe('rule.tiers[1].upTo');
    });

    it('rejects decreasing bounds', () => {
      expect(
        check({
          model: 'graduated',
          tiers: [
            { upTo: '1000', unitPrice: '0.01' },
            { upTo: '500', unitPrice: '0.02' },
            { upTo: null, unitPrice: '0.03' },
          ],
        }),
      ).toBe('rule.tiers[1].upTo');
    });

    it('rejects a zero first bound', () => {
      expect(
        check({
          model: 'volume',
          tiers: [
            { upTo: '0', unitPrice: '0.01' },
            { upTo: null, unitPrice: '0.02' },
          ],
        }),
      ).toBe('rule.tiers[0].upTo');
    });

    it('rejects a negative tier price', () => {
      expect(
        check({
          model: 'graduated',
          tiers: [
            { upTo: '10', unitPrice: '0.01' },
            { upTo: null, unitPrice: '-0.02' },
          ],
        }),
      ).toBe('rule.tiers[1].unitPrice');
    });

    it('rejects a tier that is not an object', () => {
      expect(check({ model: 'volume', tiers: [null as never, { upTo: null, unitPrice: '1' }] })).toBe(
        'rule.tiers[0]',
      );
    });

    it('rejects a zero package size', () => {
      expect(check({ model: 'package', packageSize: '0', packagePrice: '2' })).toBe(
        'rule.packageSize',
      );
    });

    it('rejects a negative package price', () => {
      expect(check({ model: 'package', packageSize: '100', packagePrice: '-2' })).toBe(
        'rule.packagePrice',
      );
    });

    it('rejects an unknown model', () => {
      expect(check({ model: 'flat' as never })).toBe('rule.model');
    });

    it('prefixes errors with a custom path', () => {
      expect(check({ model: 'per_unit' }, 'meters.api_calls')).toMatch(/^meters\.api_calls\./);
    });
  });
});
