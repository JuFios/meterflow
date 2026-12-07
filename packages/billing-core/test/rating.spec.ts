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
});
