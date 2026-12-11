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
    quantity: '5',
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
    ['invalid quantity', { quantity: '-1' }],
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

  it('reports every item in input order with its status', async () => {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: {
        events: [
          event('k1'),
          event('k2', { quantity: '0' }),
          event('k1'),
          event('k3', { customerId: randomUUID() }),
          event('k4'),
        ],
      },
    });

    expect(res.status).toBe(200);
    expect(res.body.results.map((r: { index: number }) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(res.body.results.map((r: { status: string }) => r.status)).toEqual([
      'accepted',
      'rejected',
      'duplicate',
      'rejected',
      'accepted',
    ]);
    expect(res.body.results[1].reason).toBe('invalid_quantity');
    expect(res.body.results[3].reason).toBe('unknown_customer');
    expect(res.body).toMatchObject({ accepted: 2, duplicates: 1, conflicts: 0, rejected: 2 });
    expect(await storedKeys(db, ['k1', 'k2', 'k3', 'k4'])).toEqual(['k1', 'k4']);
  });

  it('stores a decimal-string quantity exactly as written', async () => {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: { events: [event('exact', { quantity: '99999999999999.999999' })] },
    });

    expect(res.body.results[0].status).toBe('accepted');
    const { rows } = await db.pool.query<{ quantity: string }>(
      `SELECT quantity::text FROM usage_events WHERE idempotency_key = 'exact'`,
    );
    expect(rows).toEqual([{ quantity: '99999999999999.999999' }]);
  });

  it('answers 200 with empty results for an empty batch', async () => {
    const res = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events: [] } });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ accepted: 0, duplicates: 0, conflicts: 0, rejected: 0, results: [] });
  });

  it('rejects values Postgres cannot store without failing the batch', async () => {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: {
        events: [
          event('ok'),
          event('bad\u0000key'),
          event('m1', { meter: 'api\u0000calls' }),
          event('y0', { occurredAt: '0000-01-01T00:00:00Z' }),
          event('off16', { occurredAt: '2026-11-01T00:00:00+16:00' }),
        ],
      },
    });

    expect(res.status).toBe(200);
    expect(res.body.results[0].status).toBe('accepted');
    expect(res.body.results[1]).toMatchObject({ status: 'rejected', reason: 'invalid_idempotency_key' });
    expect(res.body.results[1]).not.toHaveProperty('idempotencyKey');
    expect(res.body.results[2]).toMatchObject({ status: 'rejected', reason: 'invalid_meter' });
    expect(res.body.results[3]).toMatchObject({ status: 'rejected', reason: 'invalid_occurred_at' });
    expect(res.body.results[4]).toMatchObject({ status: 'rejected', reason: 'invalid_occurred_at' });
    expect(await storedKeys(db, ['ok', 'm1', 'y0', 'off16'])).toEqual(['ok']);
  });
});
