import { randomUUID } from 'crypto';
import { Db } from '../../src/db';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

// The customer page reads the customer's subscriptions, usage totals and daily usage. Each read checks that the
// customer is the tenant's; the check belongs in the read's own transaction, not in one of its own before it.
describe("reads of a customer's data", () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterAll(async () => {
    await api.close();
    await db.drop();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const base = `/v1/customers/${DEMO.acmeCustomer}`;

  it.each([
    ['subscriptions', `${base}/subscriptions`],
    ['usage', `${base}/usage?from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z`],
    ['daily usage', `${base}/usage/daily?from=2026-11-01&to=2026-12-01`],
  ])('answer the %s in one transaction', async (_label, path) => {
    // Records the key's use (kept to the minute) just before, so the counted request needs no write for it.
    expect((await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme })).status).toBe(200);
    const transactions = jest.spyOn(Db.prototype, 'withTenant');
    const res = await api.request('GET', path, { key: DEMO_KEYS.acme });
    expect(res.status).toBe(200);
    expect(transactions).toHaveBeenCalledTimes(1);
  });

  // An unknown customer is reported before a malformed range, as before the check moved into the read.
  it.each([
    ['usage', '/usage?from=2026-12-01T00:00:00Z&to=2026-11-01T00:00:00Z'],
    ['daily usage', '/usage/daily?from=2026-12-01&to=2026-11-01'],
  ])('answer the %s of an unknown customer with a malformed range as not found', async (_label, query) => {
    const res = await api.request('GET', `/v1/customers/${randomUUID()}${query}`, { key: DEMO_KEYS.acme });
    expect(res.status).toBe(404);
    const known = await api.request('GET', `${base}${query}`, { key: DEMO_KEYS.acme });
    expect(known.status).toBe(400);
  });
});
