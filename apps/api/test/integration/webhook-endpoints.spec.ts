import { DEMO, seedDemo } from '../../src/seed';
import { MAX_ENDPOINTS_PER_TENANT } from '../../src/webhooks.service';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('webhook endpoint limit', () => {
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

  const create = (key: string, n: number) =>
    api.request('POST', '/v1/webhooks', { key, body: { url: `https://hooks.example.com/${n}` } });

  const count = async (tenantId: string) =>
    Number(
      (await db.pool.query('SELECT count(*) AS n FROM webhook_endpoints WHERE tenant_id = $1', [tenantId])).rows[0].n,
    );

  // Endpoints stored directly, so a test starts just below the limit without many requests.
  const storeEndpoints = (tenantId: string, n: number) =>
    db.pool.query(
      `INSERT INTO webhook_endpoints (tenant_id, url)
       SELECT $1, 'https://hooks.example.com/stored/' || i FROM generate_series(1, $2::int) AS i`,
      [tenantId, n],
    );

  it('refuses an endpoint over the limit', async () => {
    await storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT - 1);

    expect((await create(DEMO_KEYS.acme, 1)).status).toBe(201);
    const over = await create(DEMO_KEYS.acme, 2);

    expect(over.status).toBe(409);
    expect(over.body.message).toBe(`a tenant may have at most ${MAX_ENDPOINTS_PER_TENANT} enabled webhook endpoints`);
    expect(await count(DEMO.acme)).toBe(MAX_ENDPOINTS_PER_TENANT);
  });

  it('concurrent creations do not pass the limit together', async () => {
    await storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT - 1);

    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => create(DEMO_KEYS.acme, n)));

    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await count(DEMO.acme)).toBe(MAX_ENDPOINTS_PER_TENANT);
  });

  it('counts each tenant on its own', async () => {
    await storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT);

    expect((await create(DEMO_KEYS.globex, 1)).status).toBe(201);
    expect((await create(DEMO_KEYS.acme, 1)).status).toBe(409);
  });
});
