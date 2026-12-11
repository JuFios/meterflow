import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

function event(idempotencyKey: string, customerId: string = DEMO.acmeCustomer) {
  return { idempotencyKey, customerId, meter: 'api_calls', quantity: '1', occurredAt: '2026-11-02T10:00:00Z' };
}

function batch(prefix: string, size: number) {
  return Array.from({ length: size }, (_, i) => event(`${prefix}-${i}`));
}

async function storedCount(db: TestDatabase, prefix: string): Promise<number> {
  const { rows } = await db.pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM usage_events WHERE tenant_id = $1 AND idempotency_key LIKE $2',
    [DEMO.acme, `${prefix}%`],
  );
  return rows[0].n;
}

async function startWith(db: TestDatabase, env: Record<string, string>): Promise<TestApi> {
  const previous = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  try {
    return await startTestApi(db);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe('ingestion limits', () => {
  let db: TestDatabase;
  let api: TestApi | undefined;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    await api?.close();
    api = undefined;
    await db.drop();
  });

  it('accepts a batch of 1000 events', async () => {
    api = await startTestApi(db);
    const res = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events: batch('ok', 1000) } });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(1000);
  });

  it('refuses a batch of 1001 events and stores nothing', async () => {
    api = await startTestApi(db);
    const res = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events: batch('big', 1001) } });
    expect(res.status).toBe(400);
    expect(await storedCount(db, 'big-')).toBe(0);
  });

  it('refuses a body over 1 MB', async () => {
    api = await startTestApi(db);
    const body = { events: [{ ...event('huge-1'), padding: 'x'.repeat(1_100_000) }] };
    const res = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body, headers: { origin: 'http://localhost:3000' } });
    expect(res.status).toBe(413);
    // A browser client can read the refusal only if it carries the CORS header.
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('keeps the default 100 kB body limit on other routes', async () => {
    api = await startTestApi(db);
    const res = await api.request('POST', '/v1/customers', { key: DEMO_KEYS.acme, body: { name: 'x'.repeat(200_000) } });
    expect(res.status).toBe(413);
  });

  it('limits events per tenant', async () => {
    api = await startWith(db, { INGEST_RATE_PER_SECOND: '1', INGEST_BURST: '1000' });
    const first = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events: batch('rate', 1000) } });
    expect(first.status).toBe(200);

    const second = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events: [event('late-1')] } });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await storedCount(db, 'late-')).toBe(0);

    const other = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.globex,
      body: { events: [event('globex-1', DEMO.globexCustomer)] },
    });
    expect(other.status).toBe(200);
  });

  it('limits requests per tenant on every route', async () => {
    api = await startWith(db, { TENANT_RATE_PER_SECOND: '1', TENANT_BURST: '3' });
    for (let i = 0; i < 3; i++) {
      expect((await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme })).status).toBe(200);
    }
    const refused = await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    expect((await api.request('GET', '/v1/customers', { key: DEMO_KEYS.globex })).status).toBe(200);
    expect((await api.request('GET', '/health')).status).toBe(200);
  });
});
