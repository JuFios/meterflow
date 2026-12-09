import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

async function insertEvent(db: TestDatabase, key: string, quantity: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
     VALUES ($1, $2, $3, 'api_calls', $4, '2026-11-01T00:00:00Z')`,
    [DEMO.acme, key, DEMO.acmeCustomer, quantity],
  );
}

async function migratedVersion(db: TestDatabase): Promise<number> {
  const { rows } = await db.pool.query('SELECT max(version) AS v FROM schema_migrations');
  return Number(rows[0].v);
}

async function checks(db: TestDatabase): Promise<string[]> {
  const { rows } = await db.pool.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint WHERE conname IN ('usage_events_quantity_positive', 'usage_daily_quantity_positive')
      ORDER BY conname`,
  );
  return rows.map((r) => r.conname);
}

describe('migration 0023: positive quantities', () => {
  let db: TestDatabase;
  const dirs: string[] = [];
  let upTo23: string;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    const upTo22 = migrationsDirUpTo(22);
    upTo23 = migrationsDirUpTo(23);
    dirs.push(upTo22, upTo23);
    await migrate(db.pool, { dir: upTo22 });
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    await db.drop();
  });

  it('refuses to run while an event has a quantity that is not positive, and names the query that lists them', async () => {
    await insertEvent(db, 'fine', '1');
    await insertEvent(db, 'negative', '-1');

    const failure = migrate(db.pool, { dir: upTo23 });
    await expect(failure).rejects.toThrow(/usage_events has events whose quantity is not positive/);
    await expect(failure).rejects.toThrow(
      'SELECT tenant_id, idempotency_key, quantity FROM usage_events WHERE quantity <= 0',
    );

    expect(await migratedVersion(db)).toBe(22);
    expect(await checks(db)).toEqual([]);
    const { rows } = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM usage_events');
    expect(rows[0].n).toBe(2);
  });

  it('refuses to run while an aggregate has a quantity that is not positive', async () => {
    await db.pool.query(
      `INSERT INTO usage_daily (tenant_id, customer_id, meter, day, quantity, event_count)
       VALUES ($1, $2, 'api_calls', '2026-11-01', 0, 1)`,
      [DEMO.acme, DEMO.acmeCustomer],
    );

    await expect(migrate(db.pool, { dir: upTo23 })).rejects.toThrow(
      /usage_daily has aggregates whose quantity is not positive.*FROM usage_daily WHERE quantity <= 0/,
    );
    expect(await migratedVersion(db)).toBe(22);
  });

  it('then refuses a quantity of zero or below from any writer', async () => {
    await insertEvent(db, 'before', '2.5');
    await migrate(db.pool, { dir: upTo23 });

    expect(await checks(db)).toEqual(['usage_daily_quantity_positive', 'usage_events_quantity_positive']);
    await expect(insertEvent(db, 'zero', '0')).rejects.toMatchObject({
      code: '23514',
      constraint: 'usage_events_quantity_positive',
    });
    await expect(insertEvent(db, 'negative', '-0.000001')).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(`UPDATE usage_daily SET quantity = 0 WHERE tenant_id = $1`, [DEMO.acme]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'usage_daily_quantity_positive' });
    await insertEvent(db, 'positive', '0.000001');
  });
});
