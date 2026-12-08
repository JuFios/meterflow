import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

const PERIOD_START = '2026-11-01T00:00:00Z';
const PERIOD_END = '2026-12-01T00:00:00Z';

async function insertInvoice(db: TestDatabase, status: string): Promise<string> {
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
     VALUES ($1, $2, $3, $4, 16400, $5) RETURNING id`,
    [DEMO.acme, DEMO.acmeCustomer, PERIOD_START, PERIOD_END, status],
  );
  return rows[0].id;
}

async function migratedVersion(db: TestDatabase): Promise<number> {
  const { rows } = await db.pool.query('SELECT max(version) AS v FROM schema_migrations');
  return Number(rows[0].v);
}

describe('migration 0011: invoice lifecycle', () => {
  let db: TestDatabase;
  let dir: string | undefined;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(10);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    await db.drop();
  });

  it('turns starter invoices into issued ones and classifies their lines', async () => {
    const id = await insertInvoice(db, 'final');
    for (const [description, quantity, amount] of [
      ['Starter base fee', 1, 4900],
      ['Usage: api_calls', 150000, 11500],
    ] as const) {
      await db.pool.query(
        `INSERT INTO invoice_lines (tenant_id, invoice_id, description, quantity, amount_cents)
         VALUES ($1, $2, $3, $4, $5)`,
        [DEMO.acme, id, description, quantity, amount],
      );
    }

    await migrate(db.pool);

    const invoice = await db.pool.query(
      `SELECT status, issued_at = created_at AS issued_at_created, voided_at FROM invoices WHERE id = $1`,
      [id],
    );
    expect(invoice.rows).toEqual([{ status: 'issued', issued_at_created: true, voided_at: null }]);
    const lines = await db.pool.query(
      `SELECT kind, meter, plan_id, segment_start = $2::timestamptz AS starts, segment_end = $3::timestamptz AS ends
         FROM invoice_lines WHERE invoice_id = $1 ORDER BY id`,
      [id, PERIOD_START, PERIOD_END],
    );
    expect(lines.rows).toEqual([
      { kind: 'base', meter: null, plan_id: 'starter', starts: true, ends: true },
      { kind: 'usage', meter: 'api_calls', plan_id: 'starter', starts: true, ends: true },
    ]);
  });

  it('refuses statuses the starter never wrote', async () => {
    await insertInvoice(db, 'open');

    await expect(migrate(db.pool)).rejects.toThrow(/statuses other than final/);

    expect(await migratedVersion(db)).toBe(10);
  });
});
