import { randomUUID } from 'crypto';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('tenant isolation', () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    await api?.close();
    await db?.drop();
  });

  it("does not show one tenant's invoice to another", async () => {
    const run = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month: '2026-11' } });
    expect(run.status).toBe(201);
    const [invoiceId] = run.body.invoiceIds as number[];

    const own = await api.request('GET', `/v1/invoices/${invoiceId}`, { key: DEMO_KEYS.acme });
    expect(own.status).toBe(200);

    const foreign = await api.request('GET', `/v1/invoices/${invoiceId}`, { key: DEMO_KEYS.globex });
    expect(foreign.status).toBe(404);
  });

  it.each([
    ["another tenant's customer", DEMO.globexCustomer],
    ['a customer that does not exist', randomUUID()],
  ])('refuses usage for a customer the caller does not have (%s)', async (_label, customerId) => {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: {
        events: [
          { idempotencyKey: 'cross-1', customerId, meter: 'api_calls', quantity: 5, occurredAt: '2026-11-10T00:00:00Z' },
        ],
      },
    });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('unknown customer');
    const { rows } = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM usage_events WHERE customer_id = $1',
      [customerId],
    );
    expect(rows[0].n).toBe(0);
  });
});
