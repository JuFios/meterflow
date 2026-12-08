import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

const TENANT_A = '00000000-0000-4000-8000-0000000000a1';
const TENANT_B = '00000000-0000-4000-8000-0000000000b1';
const CUSTOMER_B = '00000000-0000-4000-8000-0000000000c2';

describe('migration 0003: tenant foreign keys', () => {
  let db: TestDatabase;
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    await db.drop();
  });

  it('rejects usage whose customer belongs to another tenant', async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);

    await expect(
      db.pool.query(
        `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
         VALUES ($1, 'k1', $2, 'api_calls', 1, '2026-11-01T00:00:00Z')`,
        [DEMO.acme, DEMO.globexCustomer],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it("rejects an invoice line of another tenant's invoice", async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    const inv = await db.pool.query<{ id: string }>(
      `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
       VALUES ($1, $2, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 0, 'draft') RETURNING id`,
      [DEMO.acme, DEMO.acmeCustomer],
    );

    await expect(
      db.pool.query(
        `INSERT INTO invoice_lines (tenant_id, invoice_id, kind, description, quantity, amount_cents)
         VALUES ($1, $2, 'usage', 'Usage', 1, 1)`,
        [DEMO.globex, inv.rows[0].id],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('refuses to migrate while usage crosses tenants', async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(2);
    await migrate(db.pool, { dir });
    await db.pool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'A'), ($2, 'B')`, [TENANT_A, TENANT_B]);
    await db.pool.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, 'Customer B')`, [
      CUSTOMER_B,
      TENANT_B,
    ]);
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
       VALUES ($1, 'k1', $2, 'api_calls', 1, '2026-11-01T00:00:00Z')`,
      [TENANT_A, CUSTOMER_B],
    );

    await expect(migrate(db.pool)).rejects.toThrow(/usage_events/);

    const max = await db.pool.query('SELECT max(version) AS v FROM schema_migrations');
    expect(Number(max.rows[0].v)).toBe(2);
  });

  it("copies each invoice's tenant to its lines", async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(2);
    await migrate(db.pool, { dir });
    await db.pool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'A')`, [TENANT_A]);
    await db.pool.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, 'Customer')`, [
      CUSTOMER_B,
      TENANT_A,
    ]);
    const inv = await db.pool.query<{ id: string }>(
      `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
       VALUES ($1, $2, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 1, 'final') RETURNING id`,
      [TENANT_A, CUSTOMER_B],
    );
    await db.pool.query(
      `INSERT INTO invoice_lines (invoice_id, description, quantity, amount_cents) VALUES ($1, 'Usage', 1, 1)`,
      [inv.rows[0].id],
    );

    await migrate(db.pool);

    const line = await db.pool.query('SELECT tenant_id FROM invoice_lines');
    expect(line.rows).toEqual([{ tenant_id: TENANT_A }]);
  });
});
