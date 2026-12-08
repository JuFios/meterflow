import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

async function insertInvoice(db: TestDatabase, periodStart: string, periodEnd: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
     VALUES ($1, $2, $3, $4, 100, 'final')`,
    [DEMO.acme, DEMO.acmeCustomer, periodStart, periodEnd],
  );
}

async function migratedVersion(db: TestDatabase): Promise<number> {
  const { rows } = await db.pool.query('SELECT max(version) AS v FROM schema_migrations');
  return Number(rows[0].v);
}

async function invoiceCount(db: TestDatabase): Promise<number> {
  const { rows } = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM invoices');
  return rows[0].n;
}

describe('migration 0010: one invoice per customer and period', () => {
  let db: TestDatabase;
  let dir: string | undefined;
  // The schema as of this migration: later migrations change how invoices may be written (e.g. only as drafts).
  let upTo10: string | undefined;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(9);
    upTo10 = migrationsDirUpTo(10);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    for (const d of [dir, upTo10]) if (d) fs.rmSync(d, { recursive: true, force: true });
    dir = undefined;
    upTo10 = undefined;
    await db.drop();
  });

  it('refuses to run while a customer has two invoices for a period', async () => {
    await insertInvoice(db, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z');
    await insertInvoice(db, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z');

    await expect(migrate(db.pool, { dir: upTo10 })).rejects.toThrow(/more than one invoice/);

    expect(await migratedVersion(db)).toBe(9);
    expect(await invoiceCount(db)).toBe(2);
  });

  it('refuses a period that is not a UTC month', async () => {
    await insertInvoice(db, '2026-11-01T07:00:00Z', '2026-12-01T08:00:00Z');

    await expect(migrate(db.pool, { dir: upTo10 })).rejects.toThrow(/UTC calendar months/);

    expect(await migratedVersion(db)).toBe(9);
    expect(await invoiceCount(db)).toBe(1);
  });

  it('keeps one invoice per customer and period', async () => {
    await insertInvoice(db, '2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z');
    await insertInvoice(db, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z');

    await migrate(db.pool, { dir: upTo10 });

    expect(await migratedVersion(db)).toBe(10);
    const { rows } = await db.pool.query<{ n: number; total: string }>(
      'SELECT count(*)::int AS n, sum(total_cents)::text AS total FROM invoices',
    );
    expect(rows[0]).toEqual({ n: 2, total: '200' });
    await expect(insertInvoice(db, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z')).rejects.toMatchObject({
      code: '23505',
    });
    await expect(insertInvoice(db, '2026-11-01T00:00:00+02:00', '2026-12-01T00:00:00+02:00')).rejects.toMatchObject({
      code: '23514',
    });
  });
});
