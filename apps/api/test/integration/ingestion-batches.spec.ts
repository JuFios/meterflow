import { randomUUID } from 'crypto';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

function event(idempotencyKey: string, overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey,
    customerId: DEMO.acmeCustomer,
    meter: 'api_calls',
    quantity: 5,
    occurredAt: '2026-11-02T10:00:00Z',
    ...overrides,
  };
}

async function storedKeys(db: TestDatabase, keys: string[]): Promise<string[]> {
  const { rows } = await db.pool.query<{ idempotency_key: string }>(
    'SELECT idempotency_key FROM usage_events WHERE idempotency_key = ANY($1) ORDER BY idempotency_key',
    [keys],
  );
  return rows.map((r) => r.idempotency_key);
}

interface ReportedResult {
  idempotencyKey?: string;
  status?: string;
}

function reportedAccepted(body: { results?: ReportedResult[] } | undefined): string[] {
  return (body?.results ?? [])
    .filter((r) => r.status === 'accepted')
    .map((r) => String(r.idempotencyKey))
    .sort();
}

describe('ingestion batches', () => {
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

  it.each([
    ['invalid quantity', { quantity: -1 }],
    ['unknown customer', { customerId: randomUUID() }],
  ])('stores only the events it reports as accepted (%s)', async (_label, bad) => {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: { events: [event('k-a'), event('k-b', bad)] },
    });

    expect(await storedKeys(db, ['k-a', 'k-b'])).toEqual(reportedAccepted(res.body));
  });

  it('writes nothing when the database fails in the middle of a batch', async () => {
    // Stands in for any failure after the first insert: a crash, a lost connection, a constraint.
    await db.pool.query(`
      CREATE FUNCTION fail_on_boom() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.idempotency_key = 'boom' THEN RAISE EXCEPTION 'simulated failure'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_on_boom BEFORE INSERT ON usage_events FOR EACH ROW EXECUTE FUNCTION fail_on_boom();
    `);

    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: { events: [event('k-a'), event('boom'), event('k-c')] },
    });

    expect(res.status).toBe(500);
    expect(await storedKeys(db, ['k-a', 'boom', 'k-c'])).toEqual([]);
  });
});
