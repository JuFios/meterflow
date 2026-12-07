import { ratePlan, rateMeter } from '../src';
import type { MeterRule, Plan } from '../src';

const plan: Plan = {
  id: 'p1',
  name: 'Starter',
  baseCents: 4900,
  meters: {
    api_calls: {
      model: 'graduated',
      tiers: [
        { upTo: '1000', unitPrice: '0' },
        { upTo: null, unitPrice: '0.01' },
      ],
    },
    storage_gb: { model: 'per_unit', unitPrice: '0.5' },
  },
};

describe('rating', () => {
  it('charges only the base fee when there is no usage', () => {
    expect(ratePlan(plan, {})).toEqual({
      lines: [{ description: 'Starter base fee', quantity: '1', amountCents: 4900n }],
      totalCents: 4900n,
    });
  });

  it('rejects an invalid rule even for a meter without usage', () => {
    const broken = { ...plan, meters: { ...plan.meters, seats: { model: 'per_unit', unitPrice: 2 } as never } };
    expect(() => ratePlan(broken, {})).toThrow(/meters\.seats\.unitPrice/);
  });

  it('applies graduated tiers', () => {
    expect(rateMeter(plan.meters.api_calls, '1500')).toBe(500n);
  });

  it('rounds per-unit charges to whole cents', () => {
    // 1.005 units at $1 = 100.5 cents exactly: half a cent rounds up.
    expect(rateMeter({ model: 'per_unit', unitPrice: '1' }, '1.005')).toBe(101n);
    // 0.3 GB at $0.023 = 0.69 cents.
    expect(rateMeter({ model: 'per_unit', unitPrice: '0.023' }, '0.3')).toBe(1n);
  });

  it('rounds a graduated line once, not per tier', () => {
    const rule: MeterRule = {
      model: 'graduated',
      tiers: [
        { upTo: '1', unitPrice: '0.005' },
        { upTo: null, unitPrice: '0.005' },
      ],
    };
    // 2 units at half a cent = 1 cent; rounding each tier's half cent up would charge 2.
    expect(rateMeter(rule, '2')).toBe(1n);
  });

  it('rates package pricing by whole packages', () => {
    expect(rateMeter({ model: 'package', packageSize: '100', packagePrice: '2' }, '101')).toBe(400n);
  });

  it('refuses a volume plan without an open-ended last tier', () => {
    const rule: MeterRule = { model: 'volume', tiers: [{ upTo: '1000', unitPrice: '0.01' }] };
    expect(() => rateMeter(rule, '5000')).toThrow(/open-ended/);
  });

  it('refuses a graduated plan without an open-ended last tier', () => {
    const rule: MeterRule = { model: 'graduated', tiers: [{ upTo: '1000', unitPrice: '0.01' }] };
    expect(() => rateMeter(rule, '5000')).toThrow(/open-ended/);
  });

  describe('exact arithmetic', () => {
    const rules: MeterRule[] = [
      { model: 'per_unit', unitPrice: '0.5' },
      {
        model: 'graduated',
        tiers: [
          { upTo: '10', unitPrice: '1' },
          { upTo: null, unitPrice: '2' },
        ],
      },
      {
        model: 'volume',
        tiers: [
          { upTo: '10', unitPrice: '1' },
          { upTo: null, unitPrice: '2' },
        ],
      },
      { model: 'package', packageSize: '100', packagePrice: '2' },
    ];

    it('rates zero usage as zero for every model', () => {
      for (const rule of rules) expect(rateMeter(rule, '0')).toBe(0n);
    });

    it('rejects a negative quantity', () => {
      for (const rule of rules) expect(() => rateMeter(rule, '-1')).toThrow(RangeError);
    });

    it('keeps full precision for very large decimal quantities', () => {
      expect(rateMeter({ model: 'per_unit', unitPrice: '1000' }, '12345678901234.567891')).toBe(
        1234567890123456789n,
      );
    });

    it('rates the seed api_calls tiers exactly at the tier boundaries', () => {
      const rule: MeterRule = {
        model: 'graduated',
        tiers: [
          { upTo: '100000', unitPrice: '0' },
          { upTo: '1000000', unitPrice: '0.0023' },
          { upTo: null, unitPrice: '0.0011' },
        ],
      };
      expect(rateMeter(rule, '100000')).toBe(0n);
      expect(rateMeter(rule, '1000000')).toBe(207000n);
      expect(rateMeter(rule, '1100000')).toBe(218000n);
    });
  });

  describe('boundaries', () => {
    it('volume charge drops above the bound when the next tier is cheaper (volume cliff)', () => {
      const rule: MeterRule = {
        model: 'volume',
        tiers: [
          { upTo: '1000', unitPrice: '0.01' },
          { upTo: null, unitPrice: '0.008' },
        ],
      };
      expect(rateMeter(rule, '1000')).toBe(1000n);
      expect(rateMeter(rule, '999.999999')).toBe(1000n);
      expect(rateMeter(rule, '1000.000001')).toBe(800n);
    });

    it('charges whole packages, rounding partial packages up', () => {
      const rule: MeterRule = { model: 'package', packageSize: '100', packagePrice: '2' };
      expect(rateMeter(rule, '0')).toBe(0n);
      expect(rateMeter(rule, '100')).toBe(200n);
      expect(rateMeter(rule, '100.000001')).toBe(400n);
    });
  });
});
