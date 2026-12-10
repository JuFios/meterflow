import { seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('the invoice list', () => {
  let db: TestDatabase;
  let api: TestApi;
  let ids: string[];

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
    for (const month of ['2026-01', '2026-02', '2026-03', '2026-04']) {
      const res = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month } });
      expect(res.status).toBe(201);
    }
    ids = (await list('')).body.map((i: { id: number | string }) => String(i.id));
  });

  afterEach(async () => {
    await api.close();
    await db.drop();
  });

  const list = (query: string) => api.request('GET', `/v1/invoices${query}`, { key: DEMO_KEYS.acme });

  it('lists every document newest first when there are fewer than a page', () => {
    expect(ids).toHaveLength(4);
    expect([...ids].sort((a, b) => Number(b) - Number(a))).toEqual(ids);
  });

  it('pages back with the id of the last document seen', async () => {
    const first = await list('?limit=2');
    expect(first.body.map((i: { id: number }) => String(i.id))).toEqual(ids.slice(0, 2));
    const second = await list(`?before=${ids[1]}&limit=2`);
    expect(second.body.map((i: { id: number }) => String(i.id))).toEqual(ids.slice(2, 4));
    const third = await list(`?before=${ids[3]}&limit=2`);
    expect(third.body).toEqual([]);
  });

  it('refuses a malformed page', async () => {
    for (const query of ['?limit=0', '?limit=201', '?limit=abc', '?before=abc', '?before=-1']) {
      const res = await list(query);
      expect(res.status).toBe(400);
    }
    expect((await list('?limit=0')).body.message).toBe('limit must be 1 to 200');
    expect((await list('?before=x')).body.message).toBe('before must be an invoice id');
  });
});
