import { seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('webhook secrets', () => {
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

  it('does not return endpoint secrets when listing endpoints', async () => {
    const created = await api.request('POST', '/v1/webhooks', {
      key: DEMO_KEYS.acme,
      body: { url: 'https://receiver.example/hook', secret: 'whsec_red_test_secret' },
    });
    expect(created.status).toBe(201);

    const list = await api.request('GET', '/v1/webhooks', { key: DEMO_KEYS.acme });
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    for (const endpoint of list.body) expect(endpoint).not.toHaveProperty('secret');
    expect(list.text).not.toContain('whsec_red_test_secret');
  });
});
