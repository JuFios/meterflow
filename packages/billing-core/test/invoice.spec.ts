import fc from 'fast-check';
import { adjustmentLines, monthPeriod, prorate, ratePeriod, ratePlan } from '../src';
import type { BilledLine, DocumentLine, Plan, Segment } from '../src';

const d = (day: string): Date => new Date(`${day}T00:00:00Z`);

const STARTER: Plan = {
  id: 'starter',
  name: 'Starter',
  baseCents: 4900,
  meters: {
    api_calls: {
      model: 'graduated',
      tiers: [
        { upTo: '100000', unitPrice: '0' },
        { upTo: '1000000', unitPrice: '0.0023' },
        { upTo: null, unitPrice: '0.0011' },
      ],
    },
    storage_gb: { model: 'per_unit', unitPrice: '0.023' },
  },
};

const GROWTH: Plan = {
  id: 'growth',
  name: 'Growth',
  baseCents: 9900,
  meters: {
    api_calls: { model: 'per_unit', unitPrice: '0.001' },
    storage_gb: { model: 'per_unit', unitPrice: '0.02' },
  },
};

const A3000: Plan = { id: 'a', name: 'A', baseCents: 3000, meters: {} };
const B3000: Plan = { id: 'b', name: 'B', baseCents: 3000, meters: {} };

const seg = (plan: Plan, start: string, end: string, usage: Record<string, string> = {}): Segment => ({
  plan,
  start: d(start),
  end: d(end),
  usage,
});

describe('ratePeriod', () => {
  it('bills a whole month on one plan', () => {
    const result = ratePeriod(monthPeriod('2026-11'), [seg(STARTER, '2026-11-01', '2026-12-01')]);
    expect(result.lines).toEqual([
      {
        kind: 'base',
        description: 'Starter base fee',
        planId: 'starter',
        segmentStart: d('2026-11-01'),
        segmentEnd: d('2026-12-01'),
        meter: null,
        quantity: '1',
        amountCents: 4900n,
      },
    ]);
    expect(result.totalCents).toBe(4900n);
    expect(result.unpriced).toEqual([]);
  });

  it('prorates a plan change by the days of the month', () => {
    const result = ratePeriod(monthPeriod('2026-02'), [
      seg(STARTER, '2026-02-01', '2026-02-15', { api_calls: '200000' }),
      seg(GROWTH, '2026-02-15', '2026-03-01', { api_calls: '1000' }),
    ]);
    const first = {
      segmentStart: d('2026-02-01'),
      segmentEnd: d('2026-02-15'),
    };
    const second = {
      segmentStart: d('2026-02-15'),
      segmentEnd: d('2026-03-01'),
    };
    expect(result.lines).toEqual([
      {
        kind: 'base',
        description: 'Starter base fee',
        planId: 'starter',
        ...first,
        meter: null,
        quantity: '1',
        amountCents: 4900n,
      },
      {
        kind: 'proration_credit',
        description: 'Credit for unused days of Starter',
        planId: 'starter',
        ...first,
        meter: null,
        quantity: '14',
        amountCents: -2450n,
      },
      {
        kind: 'proration_charge',
        description: 'Growth from 2026-02-15',
        planId: 'growth',
        ...second,
        meter: null,
        quantity: '14',
        amountCents: 4950n,
      },
      {
        kind: 'usage',
        description: 'Usage: api_calls',
        planId: 'starter',
        ...first,
        meter: 'api_calls',
        quantity: '200000',
        amountCents: 23000n,
      },
      {
        kind: 'usage',
        description: 'Usage: api_calls',
        planId: 'growth',
        ...second,
        meter: 'api_calls',
        quantity: '1000',
        amountCents: 100n,
      },
    ]);
    expect(result.totalCents).toBe(30500n);
  });

  it('uses 29 days in a leap February', () => {
    const result = ratePeriod(monthPeriod('2028-02'), [
      seg(A3000, '2028-02-01', '2028-02-15'),
      seg(B3000, '2028-02-15', '2028-03-01'),
    ]);
    expect(result.lines.map((l) => [l.kind, l.amountCents])).toEqual([
      ['base', 3000n],
      ['proration_credit', -1552n],
      ['proration_charge', 1552n],
    ]);
  });

  it('charges one day of a 31-day month', () => {
    const result = ratePeriod(monthPeriod('2026-01'), [
      seg(A3000, '2026-01-01', '2026-01-31'),
      seg(B3000, '2026-01-31', '2026-02-01'),
    ]);
    expect(result.lines.map((l) => [l.kind, l.amountCents, l.quantity])).toEqual([
      ['base', 3000n, '1'],
      ['proration_credit', -97n, '1'],
      ['proration_charge', 97n, '1'],
    ]);
  });

  it('charges only the days of a subscription starting mid-month', () => {
    const result = ratePeriod(monthPeriod('2026-11'), [seg(STARTER, '2026-11-10', '2026-12-01')]);
    expect(result.lines.map((l) => [l.kind, l.amountCents, l.quantity])).toEqual([['proration_charge', 3430n, '21']]);
    expect(result.totalCents).toBe(3430n);
  });

  it('credits the unused days of a subscription ending mid-month', () => {
    const result = ratePeriod(monthPeriod('2026-11'), [seg(STARTER, '2026-11-01', '2026-11-21')]);
    expect(result.lines.map((l) => [l.kind, l.amountCents, l.quantity])).toEqual([
      ['base', 4900n, '1'],
      ['proration_credit', -1633n, '10'],
    ]);
  });

  it('charges a subscription that starts and ends inside the month for its own days', () => {
    const result = ratePeriod(monthPeriod('2026-11'), [seg(STARTER, '2026-11-10', '2026-11-20')]);
    expect(result.lines.map((l) => [l.kind, l.amountCents])).toEqual([
      ['proration_charge', prorate(4900n, d('2026-11-10'), d('2026-11-20'))],
    ]);
    expect(result.totalCents).toBe(1633n);
  });

  it('reports usage of a meter the plan does not price', () => {
    const result = ratePeriod(monthPeriod('2026-11'), [
      seg(GROWTH, '2026-11-01', '2026-12-01', {
        api_calls: '10',
        ghost: '5',
        zero: '0',
      }),
    ]);
    expect(result.lines.filter((l) => l.kind === 'usage').map((l) => l.meter)).toEqual(['api_calls']);
    expect(result.unpriced).toEqual([{ segmentStart: d('2026-11-01'), meter: 'ghost', quantity: '5' }]);
  });

  it('skips meters with no usage', () => {
    const result = ratePeriod(monthPeriod('2026-11'), [seg(GROWTH, '2026-11-01', '2026-12-01', { api_calls: '0' })]);
    expect(result.lines.map((l) => l.kind)).toEqual(['base']);
  });

  it('rejects negative usage', () => {
    expect(() =>
      ratePeriod(monthPeriod('2026-11'), [seg(GROWTH, '2026-11-01', '2026-12-01', { api_calls: '-1' })]),
    ).toThrow(RangeError);
    expect(() =>
      ratePeriod(monthPeriod('2026-11'), [seg(GROWTH, '2026-11-01', '2026-12-01', { ghost: '-1' })]),
    ).toThrow(RangeError);
  });

  it('returns nothing for no segments', () => {
    expect(ratePeriod(monthPeriod('2026-11'), [])).toEqual({
      lines: [],
      totalCents: 0n,
      unpriced: [],
    });
  });

  it('does not mutate its input', () => {
    const segments = [seg(STARTER, '2026-11-01', '2026-12-01', { api_calls: '5', ghost: '1' })];
    const copy = structuredClone(segments);
    ratePeriod(monthPeriod('2026-11'), segments);
    expect(segments).toEqual(copy);
  });

  it.each([
    ['unsorted', [seg(A3000, '2026-11-15', '2026-12-01'), seg(B3000, '2026-11-01', '2026-11-15')]],
    ['overlapping', [seg(A3000, '2026-11-01', '2026-11-20'), seg(B3000, '2026-11-15', '2026-12-01')]],
    ['overlapping by one day', [seg(A3000, '2026-11-01', '2026-11-16'), seg(B3000, '2026-11-15', '2026-12-01')]],
    ['starting before the period', [seg(A3000, '2026-10-31', '2026-11-15')]],
    ['ending after the period', [seg(A3000, '2026-11-15', '2026-12-02')]],
    [
      'not at midnight',
      [
        {
          ...seg(A3000, '2026-11-01', '2026-11-15'),
          end: new Date('2026-11-15T12:00:00Z'),
        },
      ],
    ],
    ['empty', [seg(A3000, '2026-11-15', '2026-11-15')]],
    ['reversed', [seg(A3000, '2026-11-15', '2026-11-10')]],
    ['with an invalid date', [{ ...seg(A3000, '2026-11-01', '2026-11-15'), start: new Date(NaN) }]],
  ])('refuses segments that are %s', (_name, segments) => {
    expect(() => ratePeriod(monthPeriod('2026-11'), segments as Segment[])).toThrow(RangeError);
  });

  it('refuses a period that is not a calendar month', () => {
    expect(() => ratePeriod({ start: d('2026-11-01'), end: d('2026-11-30') }, [])).toThrow(RangeError);
    expect(() => ratePeriod({ start: d('2026-11-02'), end: d('2026-12-02') }, [])).toThrow(RangeError);
    expect(() => ratePeriod({ start: new Date(NaN), end: d('2026-12-01') }, [])).toThrow(RangeError);
  });

  it('accepts touching segments and gaps', () => {
    expect(() =>
      ratePeriod(monthPeriod('2026-11'), [
        seg(A3000, '2026-11-01', '2026-11-10'),
        seg(B3000, '2026-11-12', '2026-11-20'),
      ]),
    ).not.toThrow();
  });
});

const RUNS = { numRuns: 200 };
const monthArb = fc
  .tuple(fc.integer({ min: 1970, max: 2100 }), fc.integer({ min: 1, max: 12 }))
  .map(([y, m]) => monthPeriod(`${y}-${String(m).padStart(2, '0')}`));
const usageArb = fc.bigInt({ min: 0n, max: 10n ** 9n }).map(String);

describe('ratePeriod properties', () => {
  it('lines add up to the total', () => {
    fc.assert(
      fc.property(monthArb, fc.integer({ min: 1, max: 27 }), usageArb, usageArb, (period, split, u1, u2) => {
        const at = new Date(period.start.getTime() + split * 86_400_000);
        const result = ratePeriod(period, [
          {
            plan: STARTER,
            start: period.start,
            end: at,
            usage: { api_calls: u1 },
          },
          {
            plan: GROWTH,
            start: at,
            end: period.end,
            usage: { api_calls: u2, ghost: '1' },
          },
        ]);
        expect(result.totalCents).toBe(result.lines.reduce((sum, l) => sum + l.amountCents, 0n));
      }),
      RUNS,
    );
  });

  it('one segment covering the month equals ratePlan', () => {
    fc.assert(
      fc.property(monthArb, usageArb, usageArb, (period, calls, storage) => {
        const usage = { api_calls: calls, storage_gb: storage };
        const document = ratePeriod(period, [{ plan: STARTER, start: period.start, end: period.end, usage }]);
        const plain = ratePlan(STARTER, usage);
        expect(document.lines.map((l) => [l.description, l.quantity, l.amountCents])).toEqual(
          plain.lines.map((l) => [l.description, l.quantity, l.amountCents]),
        );
        expect(document.totalCents).toBe(plain.totalCents);
      }),
      RUNS,
    );
  });

  it("a split at any day bills both plans' fees by days", () => {
    fc.assert(
      fc.property(
        monthArb,
        fc.nat({ max: 1000 }),
        fc.nat({ max: 1_000_000 }),
        fc.nat({ max: 1_000_000 }),
        (period, pick, a, b) => {
          const days = (period.end.getTime() - period.start.getTime()) / 86_400_000;
          const day = 1 + (pick % (days - 1));
          const at = new Date(period.start.getTime() + day * 86_400_000);
          const planA: Plan = { ...A3000, baseCents: a };
          const planB: Plan = { ...B3000, baseCents: b };
          const result = ratePeriod(period, [
            { plan: planA, start: period.start, end: at, usage: {} },
            { plan: planB, start: at, end: period.end, usage: {} },
          ]);
          expect(result.totalCents).toBe(
            BigInt(a) - prorate(BigInt(a), at, period.end) + prorate(BigInt(b), at, period.end),
          );
        },
      ),
      RUNS,
    );
  });
});

describe('adjustmentLines', () => {
  const start = d('2026-11-01');
  const end = d('2026-12-01');
  const usage = (meter: string, quantity: string, amountCents: bigint): DocumentLine => ({
    kind: 'usage',
    description: `Usage: ${meter}`,
    planId: 'starter',
    segmentStart: start,
    segmentEnd: end,
    meter,
    quantity,
    amountCents,
  });
  const billed = (meter: string, quantity: string, amountCents: bigint): BilledLine => ({
    planId: 'starter',
    segmentStart: new Date(start.getTime()),
    segmentEnd: new Date(end.getTime()),
    meter,
    quantity,
    amountCents,
  });

  it('prices late usage at the tier the total reaches', () => {
    const period = monthPeriod('2026-11');
    const rated = ratePeriod(period, [{ plan: STARTER, start, end, usage: { api_calls: '150000' } }]);
    const lines = adjustmentLines(rated.lines, [billed('api_calls', '100000', 0n)]);
    expect(lines).toEqual([
      {
        kind: 'adjustment',
        description: 'Usage adjustment: api_calls',
        planId: 'starter',
        segmentStart: start,
        segmentEnd: end,
        meter: 'api_calls',
        quantity: '50000',
        amountCents: 11500n,
      },
    ]);
  });

  it('counts earlier adjustments as billed', () => {
    const lines = adjustmentLines(
      [usage('api_calls', '160000', 13800n)],
      [billed('api_calls', '100000', 0n), billed('api_calls', '50000', 11500n)],
    );
    expect(lines.map((l) => [l.quantity, l.amountCents])).toEqual([['10000', 2300n]]);
  });

  it('records late usage inside a free tier with a zero amount', () => {
    const lines = adjustmentLines([usage('api_calls', '60000', 0n)], [billed('api_calls', '50000', 0n)]);
    expect(lines.map((l) => [l.quantity, l.amountCents])).toEqual([['10000', 0n]]);
  });

  it('can lower the amount when a volume price drops', () => {
    const lines = adjustmentLines([usage('storage_gb', '101', 505n)], [billed('storage_gb', '100', 1000n)]);
    expect(lines.map((l) => [l.quantity, l.amountCents])).toEqual([['1', -495n]]);
  });

  it('returns nothing when nothing differs', () => {
    expect(adjustmentLines([usage('api_calls', '100', 5n)], [billed('api_calls', '100', 5n)])).toEqual([]);
  });

  it('ignores fee lines of the current rating', () => {
    const fee: DocumentLine = { ...usage('api_calls', '1', 4900n), kind: 'base', meter: null };
    expect(adjustmentLines([fee], [])).toEqual([]);
  });

  it('turns a billed-only key into a negative line', () => {
    const lines = adjustmentLines([], [billed('api_calls', '10', 50n)]);
    expect(lines.map((l) => [l.meter, l.quantity, l.amountCents])).toEqual([['api_calls', '-10', -50n]]);
  });

  it('compares fractional quantities exactly', () => {
    const lines = adjustmentLines(
      [usage('storage_gb', '0.3', 1n)],
      [billed('storage_gb', '0.1', 0n), billed('storage_gb', '0.2', 1n)],
    );
    expect(lines).toEqual([]);
  });

  it('keeps the order of the current lines, then billed-only keys', () => {
    const lines = adjustmentLines(
      [usage('storage_gb', '2', 2n), usage('api_calls', '2', 2n)],
      [billed('zeta', '1', 1n), billed('api_calls', '1', 1n)],
    );
    expect(lines.map((l) => l.meter)).toEqual(['storage_gb', 'api_calls', 'zeta']);
  });
});
