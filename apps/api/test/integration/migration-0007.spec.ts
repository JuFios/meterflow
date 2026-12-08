import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

async function insertEvent(db: TestDatabase, tenantId: string, customerId: string, key: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
     VALUES ($1, $2, $3, 'api_calls', 1, '2026-11-01T00:00:00Z')`,
    [tenantId, key, customerId],
  );
}

async function migratedVersion(db: TestDatabase): Promise<number> {
  const { rows } = await db.pool.query('SELECT max(version) AS v FROM schema_migrations');
  return Number(rows[0].v);
}

describe('migration 0007: unique idempotency keys', () => {
  let db: TestDatabase;
  let dir: string | undefined;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(6);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    await db.drop();
  });

  it('refuses to run while two events share a key', async () => {
    await insertEvent(db, DEMO.acme, DEMO.acmeCustomer, 'twice');
    await insertEvent(db, DEMO.acme, DEMO.acmeCustomer, 'twice');

    await expect(migrate(db.pool)).rejects.toThrow(/share an idempotency key/);

    expect(await migratedVersion(db)).toBe(6);
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM usage_events WHERE idempotency_key = 'twice'`,
    );
    expect(rows[0].n).toBe(2);
  });

  it('keeps distinct keys and the same key in two tenants', async () => {
    await insertEvent(db, DEMO.acme, DEMO.acmeCustomer, 'a');
    await insertEvent(db, DEMO.acme, DEMO.acmeCustomer, 'b');
    await insertEvent(db, DEMO.globex, DEMO.globexCustomer, 'a');

    await migrate(db.pool);

    expect(await migratedVersion(db)).toBeGreaterThanOrEqual(7);
    const { rows } = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM usage_events');
    expect(rows[0].n).toBe(3);
    await expect(insertEvent(db, DEMO.globex, DEMO.globexCustomer, 'a')).rejects.toMatchObject({ code: '23505' });
  });
});
