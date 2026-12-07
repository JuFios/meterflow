import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('API over HTTP', () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterAll(async () => {
    await api?.close();
    await db?.drop();
  });

  it('answers /health without a key', async () => {
    const res = await api.request('GET', '/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('rejects a request without an API key', async () => {
    const res = await api.request('GET', '/v1/customers');
    expect(res.status).toBe(401);
  });

  it("lists only the caller's customers", async () => {
    const res = await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: DEMO.acmeCustomer, name: 'Acme Rockets' }]);
  });
});
