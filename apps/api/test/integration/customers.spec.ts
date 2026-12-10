import { DEMO_KEYS } from './support/keys';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { TestDatabase, createTestDatabase } from './support/test-db';

const MESSAGE = 'name must be 1 to 200 characters without control characters';

describe('customer names', () => {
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

  const create = (name: unknown) => api.request('POST', '/v1/customers', { key: DEMO_KEYS.acme, body: { name } });

  it.each([
    ['an empty string', ''],
    ['201 characters', 'a'.repeat(201)],
    ['a NUL character', 'a\u0000b'],
    ['a line break', 'a\nb'],
    ['a DEL character', 'a\u007fb'],
    ['a number', 123],
  ])('refuses %s', async (_label, name) => {
    const res = await create(name);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(MESSAGE);
  });

  it('accepts a name of exactly 200 characters', async () => {
    const res = await create('a'.repeat(200));
    expect(res.status).toBe(201);
    expect(res.body.name).toBe('a'.repeat(200));
  });

  it('stores HTML in a name exactly as written', async () => {
    const name = '<img src=x onerror=alert(1)>';
    const res = await create(name);
    expect(res.status).toBe(201);
    const list = await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme });
    expect(list.status).toBe(200);
    expect(list.body.map((c: { name: string }) => c.name)).toContain(name);
  });

  it('leaves names that are already stored untouched', async () => {
    await db.pool.query(`UPDATE customers SET name = E'old\\nname' WHERE id = $1`, [DEMO.acmeCustomer]);
    const list = await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme });
    expect(list.body.map((c: { name: string }) => c.name)).toContain('old\nname');
  });
});

