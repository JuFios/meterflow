import { seedDemo } from '../../src/seed';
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
});
