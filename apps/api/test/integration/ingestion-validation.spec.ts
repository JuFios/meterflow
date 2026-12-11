import { randomUUID } from 'crypto';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

function event(idempotencyKey: string, overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey,
    customerId: DEMO.acmeCustomer,
    meter: 'api_calls',
    quantity: '5',
    occurredAt: '2026-11-02T10:00:00Z',
    ...overrides,
  };
}

interface ReportedResult {
  status?: string;
  reason?: string;
}

describe('ingestion validation against billing data', () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    await api.close();
    await db.drop();
  });

  async function post(events: unknown[]): Promise<ReportedResult[]> {
    const res = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events } });
    return (res.body as { results: ReportedResult[] }).results;
  }

  async function storedKeys(keys: string[]): Promise<string[]> {
    const { rows } = await db.pool.query<{ idempotency_key: string }>(
      'SELECT idempotency_key FROM usage_events WHERE idempotency_key = ANY($1) ORDER BY idempotency_key',
      [keys],
    );
    return rows.map((r) => r.idempotency_key);
  }

  async function insertPlanPro(): Promise<void> {
    const definition = {
      id: 'pro',
      name: 'Pro',
      baseCents: 0,
      meters: { gpu_minutes: { model: 'per_unit', unitPrice: '0.5' } },
    };
    await db.pool.query('INSERT INTO plans (tenant_id, id, definition) VALUES ($1, $2, $3)', [
      DEMO.acme,
      'pro',
      JSON.stringify(definition),
    ]);
  }

  it('rejects an event for a customer without a subscription at occurredAt', async () => {
    const customerId = randomUUID();
    await db.pool.query(`INSERT INTO customers (tenant_id, id, name) VALUES ($1, $2, 'Windowed')`, [
      DEMO.acme,
      customerId,
    ]);
    await db.pool.query(
      `INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at, ended_at)
       VALUES ($1, $2, 'starter', '2026-11-10T00:00:00Z', '2026-11-20T00:00:00Z')`,
      [DEMO.acme, customerId],
    );

    const results = await post([
      event('w-before', { customerId, occurredAt: '2026-11-09T23:59:59.999999Z' }),
      event('w-start', { customerId, occurredAt: '2026-11-10T00:00:00Z' }),
      event('w-last', { customerId, occurredAt: '2026-11-19T23:59:59.999999Z' }),
      event('w-end', { customerId, occurredAt: '2026-11-20T00:00:00Z' }),
    ]);

    expect(results.map((r) => [r.status, r.reason])).toEqual([
      ['rejected', 'no_active_subscription'],
      ['accepted', undefined],
      ['accepted', undefined],
      ['rejected', 'no_active_subscription'],
    ]);
    expect(await storedKeys(['w-before', 'w-start', 'w-last', 'w-end'])).toEqual(['w-last', 'w-start']);
  });

  it('rejects an event from before the subscription began', async () => {
    const results = await post([event('epoch', { occurredAt: '1970-01-01T00:00:00Z' })]);

    expect(results[0]).toMatchObject({ status: 'rejected', reason: 'no_active_subscription' });
    expect(await storedKeys(['epoch'])).toEqual([]);
  });

  it('rejects a meter that is not in the plan', async () => {
    await insertPlanPro();

    const results = await post([event('m-unknown', { meter: 'unknown_meter' }), event('m-gpu', { meter: 'gpu_minutes' })]);

    expect(results.map((r) => [r.status, r.reason])).toEqual([
      ['rejected', 'meter_not_in_plan'],
      ['rejected', 'meter_not_in_plan'],
    ]);
    expect(await storedKeys(['m-unknown', 'm-gpu'])).toEqual([]);
  });

  it('rejects an event too far in the future', async () => {
    const { rows } = await db.pool.query<{ now: Date }>('SELECT now()');
    const at = (minutes: number) => new Date(rows[0].now.getTime() + minutes * 60_000).toISOString();

    const results = await post([
      event('f-far', { occurredAt: at(10) }),
      event('f-near', { occurredAt: at(1) }),
    ]);

    expect(results.map((r) => [r.status, r.reason])).toEqual([
      ['rejected', 'occurred_at_in_future'],
      ['accepted', undefined],
    ]);
    expect(await storedKeys(['f-far', 'f-near'])).toEqual(['f-near']);
  });

  it('checks the customer first', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();

    const results = await post([event('c-first', { customerId: randomUUID(), occurredAt: future })]);

    expect(results[0]).toMatchObject({ status: 'rejected', reason: 'unknown_customer' });
    expect(await storedKeys(['c-first'])).toEqual([]);
  });

  it('accepts late and out-of-order events', async () => {
    const times = ['2026-11-03T10:00:00Z', '2026-11-02T10:00:00Z', '2026-11-01T10:00:00Z', '2026-09-15T10:00:00Z'];
    const keys = times.map((_, i) => `late-${i}`);

    const results = await post(times.map((occurredAt, i) => event(keys[i], { occurredAt })));

    expect(results.map((r) => r.status)).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);
    expect(await storedKeys(keys)).toEqual(keys);
  });
});
