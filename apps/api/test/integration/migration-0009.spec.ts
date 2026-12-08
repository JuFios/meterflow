import * as fs from 'fs';
import { Client } from 'pg';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

function insertEvent(db: TestDatabase, key: string, meter: string, quantity: string, occurredAt: string) {
  return db.pool.query(
    `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [DEMO.acme, key, DEMO.acmeCustomer, meter, quantity, occurredAt],
  );
}

async function waitForLockWaiters(db: TestDatabase, count: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'usage_events'::regclass AND NOT granted`,
    );
    if (rows[0].n >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${count} sessions waited for usage_events`);
}

async function daily(db: TestDatabase): Promise<Array<[string, string, string, string]>> {
  const { rows } = await db.pool.query<{ meter: string; day: string; quantity: string; event_count: string }>(
    `SELECT meter, to_char(day, 'YYYY-MM-DD') AS day, trim_scale(quantity)::text AS quantity, event_count::text AS event_count
       FROM usage_daily WHERE tenant_id = $1 ORDER BY meter, day`,
    [DEMO.acme],
  );
  return rows.map((r) => [r.meter, r.day, r.quantity, r.event_count]);
}

describe('migration 0009: daily usage aggregates', () => {
  let db: TestDatabase;
  let dir: string | undefined;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(8);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    await db.drop();
  });

  it('aggregates the events stored before it, then every event inserted after', async () => {
    await insertEvent(db, 'old-1', 'api_calls', '1.25', '2026-11-02T23:59:59.999999Z');
    await insertEvent(db, 'old-2', 'api_calls', '2', '2026-11-03T00:00:00Z');
    await insertEvent(db, 'old-3', 'storage_gb', '0.5', '2026-11-02T08:00:00+05:00');

    await migrate(db.pool);

    expect(await daily(db)).toEqual([
      ['api_calls', '2026-11-02', '1.25', '1'],
      ['api_calls', '2026-11-03', '2', '1'],
      ['storage_gb', '2026-11-02', '0.5', '1'],
    ]);

    await insertEvent(db, 'new-1', 'api_calls', '3', '2026-11-03T12:00:00Z');

    expect(await daily(db)).toEqual([
      ['api_calls', '2026-11-02', '1.25', '1'],
      ['api_calls', '2026-11-03', '5', '2'],
      ['storage_gb', '2026-11-02', '0.5', '1'],
    ]);
  });

  it('misses no event inserted while it runs', async () => {
    const insert = (client: Client, key: string, quantity: string) =>
      client.query(
        `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
         VALUES ($1, $2, $3, 'api_calls', $4, '2026-11-02T10:00:00Z')`,
        [DEMO.acme, key, DEMO.acmeCustomer, quantity],
      );
    const inFlight = new Client({ connectionString: db.url });
    const queued = new Client({ connectionString: db.url });
    await Promise.all([inFlight.connect(), queued.connect()]);
    try {
      // An insert of the old code still open when the migration starts, and one that arrives while it waits.
      await inFlight.query('BEGIN');
      await insert(inFlight, 'in-flight', '1');
      const migration = migrate(db.pool);
      await waitForLockWaiters(db, 1);
      const late = insert(queued, 'queued', '2');
      await waitForLockWaiters(db, 2);
      await inFlight.query('COMMIT');
      await migration;
      await late;
    } finally {
      await Promise.all([inFlight.end(), queued.end()]);
    }

    expect(await daily(db)).toEqual([['api_calls', '2026-11-02', '3', '2']]);
  });
});
