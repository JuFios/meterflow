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
    expect(rateMeter(plan.meters.storage_gb, '3')).toBe(150n);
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
