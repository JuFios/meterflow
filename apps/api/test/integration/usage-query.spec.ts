import { randomUUID } from 'crypto';
import fc from 'fast-check';
import { EventsService } from '../../src/events.service';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const MICROS_PER_DAY = 86_400_000_000;
// Events fall on the four UTC days from 2026-11-02; ranges reach one day beyond on each side.
const BASE_MS = Date.UTC(2026, 10, 2);
const OFFSETS = [0, 345, -480, 840, -570];

/** RFC 3339 text of the instant `micros` after BASE, written in the given UTC offset (minutes). */
function instantText(micros: number, offsetMinutes = 0): string {
  const local = new Date(BASE_MS + Math.floor(micros / 1000) + offsetMinutes * 60_000).toISOString().slice(0, 23);
  const fraction = String(((micros % 1000) + 1000) % 1000).padStart(3, '0');
  if (offsetMinutes === 0) return `${local}${fraction}Z`;
  const sign = offsetMinutes > 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return `${local}${fraction}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

// Midnights and the microseconds next to them are drawn often: they are where the day split can go wrong.
const eventMicros = fc.oneof(
  fc.integer({ min: 0, max: 4 * MICROS_PER_DAY - 1 }),
  fc.integer({ min: 0, max: 3 }).chain((d) => fc.constantFrom(d * MICROS_PER_DAY, d * MICROS_PER_DAY + 1, (d + 1) * MICROS_PER_DAY - 1)),
);
const rangeMicros = fc.oneof(
  fc.integer({ min: -MICROS_PER_DAY, max: 5 * MICROS_PER_DAY }),
  fc.integer({ min: -1, max: 5 }).chain((d) => fc.constantFrom(d * MICROS_PER_DAY, d * MICROS_PER_DAY - 1, d * MICROS_PER_DAY + 1)),
);
const quantity = fc
  .integer({ min: 1, max: 999_999_999 })
  .map((n) => `${Math.floor(n / 1e6)}.${String(n % 1e6).padStart(6, '0')}`);
const usageEvent = fc.record({ micros: eventMicros, meter: fc.constantFrom('api_calls', 'storage_gb'), quantity });

describe('usage queries', () => {
  let db: TestDatabase;
  let events: EventsService;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    events = new EventsService(db.app);
  });

  afterEach(async () => {
    await db.drop();
  });

  async function rawUsage(customerId: string, from: string, to: string): Promise<Record<string, string>> {
    const { rows } = await db.pool.query<{ meter: string; quantity: string }>(
      `SELECT meter, trim_scale(sum(quantity))::text AS quantity FROM usage_events
        WHERE tenant_id = $1 AND customer_id = $2 AND occurred_at >= $3::timestamptz AND occurred_at < $4::timestamptz
        GROUP BY meter`,
      [DEMO.acme, customerId, from, to],
    );
    return Object.fromEntries(rows.map((r) => [r.meter, r.quantity]));
  }

  it('equals the sum of the raw events for any range', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(usageEvent, { minLength: 0, maxLength: 40 }),
        rangeMicros,
        rangeMicros,
        fc.constantFrom(...OFFSETS),
        fc.constantFrom(...OFFSETS),
        async (generated, a, b, fromOffset, toOffset) => {
          fc.pre(a !== b);
          const customerId = randomUUID();
          await db.pool.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, 'Property')`, [
            customerId,
            DEMO.acme,
          ]);
          for (const [i, e] of generated.entries()) {
            await db.pool.query(
              `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [DEMO.acme, `${customerId}-${i}`, customerId, e.meter, e.quantity, instantText(e.micros)],
            );
          }
          const from = instantText(Math.min(a, b), fromOffset);
          const to = instantText(Math.max(a, b), toOffset);

          expect(await events.usage(DEMO.acme, customerId, from, to)).toEqual(await rawUsage(customerId, from, to));
        },
      ),
      { numRuns: 50, seed: 20261208 },
    );
  });

  it('reads whole days from the aggregates and partial days from the events', async () => {
    // An event the trigger does not see: only a query that scans raw events for its day counts it.
    await db.pool.query('ALTER TABLE usage_events DISABLE TRIGGER usage_events_daily');
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
       VALUES ($1, 'unaggregated', $2, 'api_calls', 3, '2026-11-03T12:00:00Z')`,
      [DEMO.acme, DEMO.acmeCustomer],
    );
    await db.pool.query('ALTER TABLE usage_events ENABLE TRIGGER usage_events_daily');

    expect(await events.usage(DEMO.acme, DEMO.acmeCustomer, '2026-11-03T00:00:00Z', '2026-11-04T00:00:00Z')).toEqual({});
    expect(await events.usage(DEMO.acme, DEMO.acmeCustomer, '2026-11-02T00:00:00Z', '2026-11-05T00:00:00Z')).toEqual({});
    const partial = { api_calls: '3' };
    expect(await events.usage(DEMO.acme, DEMO.acmeCustomer, '2026-11-03T06:00:00Z', '2026-11-04T00:00:00Z')).toEqual(partial);
    expect(await events.usage(DEMO.acme, DEMO.acmeCustomer, '2026-11-02T00:00:00Z', '2026-11-03T12:00:00.000001Z')).toEqual(
      partial,
    );
  });
});

describe('usage and invoice run requests', () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
       VALUES ($1, 'q-1', $2, 'api_calls', 2, '2026-11-02T22:30:00Z')`,
      [DEMO.acme, DEMO.acmeCustomer],
    );
    api = await startTestApi(db);
  });

  afterAll(async () => {
    await api.close();
    await db.drop();
  });

  function usage(customerId: string, query: string) {
    return api.request('GET', `/v1/customers/${customerId}/usage${query}`, { key: DEMO_KEYS.acme });
  }

  it('answers a range written with offsets', async () => {
    const from = encodeURIComponent('2026-11-03T00:00:00+02:00');
    const to = encodeURIComponent('2026-11-02T23:00:00Z');
    const res = await usage(DEMO.acmeCustomer, `?from=${from}&to=${to}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ api_calls: '2' });
  });

  it.each([
    ['without from and to', ''],
    ['without to', '?from=2026-11-01T00:00:00Z'],
    ['with a time without an offset', '?from=2026-11-01T00:00:00&to=2026-12-01T00:00:00Z'],
    ['with a date only', '?from=2026-11-01&to=2026-12-01'],
    ['with text that is no time', '?from=yesterday&to=2026-12-01T00:00:00Z'],
    ['with an impossible date', '?from=2026-02-30T00:00:00Z&to=2026-12-01T00:00:00Z'],
    ['with from equal to to', '?from=2026-11-01T00:00:00Z&to=2026-11-01T00:00:00Z'],
    ['with from after to', '?from=2026-12-01T00:00:00Z&to=2026-11-01T00:00:00Z'],
    ['with the same instant in two offsets', `?from=2026-11-01T02:00:00${encodeURIComponent('+02:00')}&to=2026-11-01T00:00:00Z`],
  ])('refuses a usage query %s with 400', async (_, query) => {
    const res = await usage(DEMO.acmeCustomer, query);
    expect(res.status).toBe(400);
  });

  it('answers 404 for an unknown customer before checking the range', async () => {
    const res = await usage(randomUUID(), '?from=yesterday');
    expect(res.status).toBe(404);
  });

  it.each(['2026-13', '2026-00', '0000-01', '9999-12', '2026-1', '26-11'])(
    'refuses to run invoices for the month %s with 400',
    async (month) => {
      const res = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month } });
      expect(res.status).toBe(400);
    },
  );
});
