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
    quantity: 5,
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
