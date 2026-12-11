import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const PARALLEL = 40;

function event(idempotencyKey: string) {
  return {
    idempotencyKey,
    customerId: DEMO.acmeCustomer,
    meter: 'api_calls',
    quantity: '5',
    occurredAt: '2026-11-02T10:00:00Z',
  };
}

async function storedCount(db: TestDatabase, key: string): Promise<number> {
  const { rows } = await db.pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
    [DEMO.acme, key],
  );
  return rows[0].n;
}

describe('ingestion idempotency', () => {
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

  // Moved here from test/events.spec.ts, where it ran two sequential calls against a mocked database.
  it('is idempotent under concurrent submissions of the same key', async () => {
    const responses = await Promise.all(
      Array.from({ length: PARALLEL }, () =>
        api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events: [event('same-key')] } }),
      ),
    );

    for (const res of responses) expect(res.status).toBeLessThan(300);
    expect(await storedCount(db, 'same-key')).toBe(1);
    const accepted = responses.reduce((sum, res) => sum + Number(res.body.accepted), 0);
    expect(accepted).toBe(1);
  });

  async function send(events: unknown[]) {
    const res = await api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events } });
    expect(res.status).toBe(200);
    return res.body;
  }

  it('treats an equal event written differently as a duplicate', async () => {
    await send([event('same')]);

    const body = await send([
      {
        ...event('same'),
        customerId: DEMO.acmeCustomer.toUpperCase(),
        quantity: '5.000',
        occurredAt: '2026-11-02T12:00:00+02:00',
      },
    ]);

    expect(body.results[0]).toMatchObject({ idempotencyKey: 'same', status: 'duplicate' });
    expect(body).toMatchObject({ accepted: 0, duplicates: 1, conflicts: 0 });
  });

  it('reports a conflict and keeps the first event when the payload differs', async () => {
    await send([event('changed')]);

    const body = await send([{ ...event('changed'), quantity: '6' }]);

    expect(body.results[0]).toMatchObject({ idempotencyKey: 'changed', status: 'conflict' });
    expect(body).toMatchObject({ accepted: 0, duplicates: 0, conflicts: 1 });
    const { rows } = await db.pool.query<{ quantity: string }>(
      `SELECT quantity::text FROM usage_events WHERE idempotency_key = 'changed'`,
    );
    expect(rows.map((r) => r.quantity)).toEqual(['5.000000']);
  });

  it('reports in-batch repeats as duplicate or conflict', async () => {
    const body = await send([event('rep'), event('rep'), { ...event('rep'), meter: 'storage_gb' }]);

    expect(body.results.map((r: { status: string }) => r.status)).toEqual(['accepted', 'duplicate', 'conflict']);
    expect(await storedCount(db, 'rep')).toBe(1);
  });

  it('answers a retried batch with duplicates only', async () => {
    const batch = [event('r1'), event('r2'), event('r3')];
    expect(await send(batch)).toMatchObject({ accepted: 3, duplicates: 0 });

    const retry = await send(batch);

    expect(retry).toMatchObject({ accepted: 0, duplicates: 3, conflicts: 0, rejected: 0 });
  });

  // A stored event stays stored: its retry must say so even if it would no longer be accepted as a new event.
  it('answers a retry of a stored event as duplicate after its plan or subscription changed', async () => {
    await send([event('kept-1'), event('kept-2')]);
    await db.pool.query(
      `UPDATE plans SET definition = definition #- '{meters,api_calls}' WHERE tenant_id = $1`,
      [DEMO.acme],
    );
    expect(await send([event('kept-1')])).toMatchObject({ duplicates: 1, rejected: 0 });

    await db.pool.query(`UPDATE subscriptions SET ended_at = '2026-11-01T00:00:00Z' WHERE tenant_id = $1`, [DEMO.acme]);
    const body = await send([event('kept-2'), { ...event('kept-1'), quantity: '6' }, event('new-1')]);

    expect(body.results.map((r: { status: string }) => r.status)).toEqual(['duplicate', 'conflict', 'rejected']);
    expect(body.results[2]).toMatchObject({ reason: 'no_active_subscription' });
  });

  it('accepts exactly one of concurrent submissions with different payloads', async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        api.request('POST', '/v1/events', {
          key: DEMO_KEYS.acme,
          body: { events: [{ ...event('race'), quantity: String(i + 1) }] },
        }),
      ),
    );

    const statuses = responses.map((res) => res.body.results[0].status).sort();
    expect(statuses).toEqual(['accepted', ...Array(19).fill('conflict')]);
    expect(await storedCount(db, 'race')).toBe(1);
  });

  it('does not deadlock when concurrent batches share keys in opposite order', async () => {
    for (let round = 0; round < 10; round++) {
      const keys = Array.from({ length: 50 }, (_, i) => `r${round}-${String(i).padStart(2, '0')}`);
      const [a, b] = await Promise.all([
        api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events: keys.map(event) } }),
        api.request('POST', '/v1/events', { key: DEMO_KEYS.acme, body: { events: [...keys].reverse().map(event) } }),
      ]);

      expect([a.status, b.status]).toEqual([200, 200]);
      expect(a.body.accepted + b.body.accepted).toBe(50);
      const { rows } = await db.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM usage_events WHERE idempotency_key LIKE $1',
        [`r${round}-%`],
      );
      expect(rows[0].n).toBe(50);
    }
  });

  it('refuses a second event with the same idempotency key in the database', async () => {
    const insert = () =>
      db.app.withTenant(DEMO.acme, (q) =>
        q.query(
          `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
           VALUES ($1, 'db-key', $2, 'api_calls', 1, '2026-11-02T10:00:00Z')`,
          [DEMO.acme, DEMO.acmeCustomer],
        ),
      );

    await insert();
    await expect(insert()).rejects.toMatchObject({ code: '23505' });
    expect(await storedCount(db, 'db-key')).toBe(1);
  });
});
