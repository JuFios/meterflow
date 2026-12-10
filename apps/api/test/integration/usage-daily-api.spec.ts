import { randomUUID } from 'crypto';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const MESSAGE = 'from and to must be dates YYYY-MM-DD, from < to, at most 366 days apart';

function event(idempotencyKey: string, overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey,
    customerId: DEMO.acmeCustomer,
    meter: 'api_calls',
    quantity: '1',
    occurredAt: '2026-11-02T10:00:00Z',
    ...overrides,
  };
}

describe('GET /v1/customers/:id/usage/daily', () => {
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

  async function send(events: unknown[]) {
    const res = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events } });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(events.length);
  }

  function daily(query: string, customerId: string = DEMO.acmeCustomer, key: string = DEMO_KEYS.acme) {
    return api.request('GET', `/v1/customers/${customerId}/usage/daily${query}`, { key });
  }

  it('groups by UTC day over the half-open range [from, to)', async () => {
    await send([
      event('a', { occurredAt: '2026-11-01T00:00:00Z' }),
      event('b', { occurredAt: '2026-11-30T23:59:59.999999Z' }),
      event('c', { occurredAt: '2026-12-01T00:00:00Z' }),
      event('d', { occurredAt: '2026-10-31T23:59:59.999999Z' }),
    ]);
    const res = await daily('?from=2026-11-01&to=2026-12-01');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      days: [
        { day: '2026-11-01', meter: 'api_calls', quantity: '1' },
        { day: '2026-11-30', meter: 'api_calls', quantity: '1' },
      ],
    });
  });

  it('sums a day as an exact decimal', async () => {
    await send([event('a', { quantity: '0.000001' }), event('b', { quantity: '2.5' })]);
    const res = await daily('?from=2026-11-02&to=2026-11-03');
    expect(res.body).toEqual({ days: [{ day: '2026-11-02', meter: 'api_calls', quantity: '2.500001' }] });
  });

  it('orders rows by day and then by meter', async () => {
    await send([
      event('a', { meter: 'storage_gb', quantity: '3' }),
      event('b', { meter: 'api_calls', quantity: '4' }),
      event('c', { meter: 'storage_gb', quantity: '5', occurredAt: '2026-11-01T10:00:00Z' }),
    ]);
    const res = await daily('?from=2026-11-01&to=2026-11-03');
    expect(res.body).toEqual({
      days: [
        { day: '2026-11-01', meter: 'storage_gb', quantity: '5' },
        { day: '2026-11-02', meter: 'api_calls', quantity: '4' },
        { day: '2026-11-02', meter: 'storage_gb', quantity: '3' },
      ],
    });
  });

  it('leaves out the events of other customers', async () => {
    const other = randomUUID();
    await db.pool.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, 'Other')`, [other, DEMO.acme]);
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
       VALUES ($1, 'other-1', $2, 'api_calls', 100, '2026-11-02T10:00:00Z')`,
      [DEMO.acme, other],
    );
    await send([event('a', { quantity: '2' })]);
    const res = await daily('?from=2026-11-02&to=2026-11-03');
    expect(res.body).toEqual({ days: [{ day: '2026-11-02', meter: 'api_calls', quantity: '2' }] });
  });

  it('answers an empty list when there is no usage', async () => {
    const res = await daily('?from=2026-11-01&to=2026-12-01');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ days: [] });
  });

  it.each([
    ['without from', '?to=2026-11-01'],
    ['without to', '?from=2026-11-01'],
    ['with from equal to to', '?from=2026-11-01&to=2026-11-01'],
    ['with from after to', '?from=2026-11-02&to=2026-11-01'],
    ['with an impossible day', '?from=2026-02-30&to=2026-03-01'],
    ['with an impossible month', '?from=2026-13-01&to=2027-01-01'],
    ['with a day without a leading zero', '?from=2026-11-1&to=2026-12-01'],
    ['with an instant', '?from=2026-01-01T00:00:00Z&to=2026-02-01'],
    ['with more than 366 days', '?from=2026-01-01&to=2027-01-03'],
  ])('refuses a query %s with 400', async (_, query) => {
    const res = await daily(query);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(MESSAGE);
  });

  it('accepts a range of exactly 366 days', async () => {
    const res = await daily('?from=2026-01-01&to=2027-01-02');
    expect(res.status).toBe(200);
  });

  it('answers 404 for an unknown customer before checking the range', async () => {
    expect((await daily('?from=2026-11-01&to=2026-12-01', randomUUID())).status).toBe(404);
    expect((await daily('?from=yesterday', randomUUID())).status).toBe(404);
  });

  it("answers 404 for another tenant's customer", async () => {
    const res = await daily('?from=2026-11-01&to=2026-12-01', DEMO.globexCustomer);
    expect(res.status).toBe(404);
  });
});
