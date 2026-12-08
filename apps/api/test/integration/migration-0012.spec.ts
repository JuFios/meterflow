import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

async function migratedVersion(db: TestDatabase): Promise<number> {
  const { rows } = await db.pool.query('SELECT max(version) AS v FROM schema_migrations');
  return Number(rows[0].v);
}

describe('migration 0012: subscription history', () => {
  let db: TestDatabase;
  let dir: string | undefined;
  // Later migrations are not part of what this spec checks; it stops at 0012.
  let upTo12: string | undefined;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(11);
    upTo12 = migrationsDirUpTo(12);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
    // The demo subscription would overlap the legacy rows below; each case starts from its own history.
    await db.pool.query('DELETE FROM subscriptions');
  });

  afterEach(async () => {
    for (const d of [dir, upTo12]) if (d) fs.rmSync(d, { recursive: true, force: true });
    dir = undefined;
    upTo12 = undefined;
    await db.drop();
  });

  async function insert(startedAt: string, endedAt: string | null, planId = 'starter'): Promise<void> {
    await db.pool.query(
      `INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at, ended_at) VALUES ($1, $2, $3, $4, $5)`,
      [DEMO.acme, DEMO.acmeCustomer, planId, startedAt, endedAt],
    );
  }

  it('refuses overlapping rows of a customer', async () => {
    await insert('2026-01-01T00:00:00Z', null);
    await insert('2026-06-01T00:00:00Z', null);

    await expect(migrate(db.pool, { dir: upTo12 })).rejects.toThrow(/overlapping rows/);

    expect(await migratedVersion(db)).toBe(11);
  });

  it('refuses a bound that is not at midnight UTC', async () => {
    await insert('2026-01-01T10:00:00Z', null);

    await expect(migrate(db.pool, { dir: upTo12 })).rejects.toThrow(/midnight UTC/);

    expect(await migratedVersion(db)).toBe(11);
  });

  it('refuses a row that ends at or before its start', async () => {
    await insert('2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z');

    await expect(migrate(db.pool, { dir: upTo12 })).rejects.toThrow(/end at or before they start/);

    expect(await migratedVersion(db)).toBe(11);
  });

  it('migrates a clean history and keeps its rows', async () => {
    await insert('2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z');
    await insert('2026-06-01T00:00:00Z', null, 'growth');

    await migrate(db.pool, { dir: upTo12 });

    const { rows } = await db.pool.query(
      `SELECT plan_id, started_at, ended_at FROM subscriptions ORDER BY started_at`,
    );
    expect(rows.map((r) => [r.plan_id, r.started_at.toISOString(), r.ended_at?.toISOString() ?? null])).toEqual([
      ['starter', '2026-01-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z'],
      ['growth', '2026-06-01T00:00:00.000Z', null],
    ]);
    expect(await migratedVersion(db)).toBe(12);
  });
});
