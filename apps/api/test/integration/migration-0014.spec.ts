import { randomUUID } from 'crypto';
import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

const NOVEMBER = '2026-11-01T00:00:00Z';
const DECEMBER = '2026-12-01T00:00:00Z';
const JANUARY = '2027-01-01T00:00:00Z';

describe('migration 0014: adjustments', () => {
  let db: TestDatabase;
  const dirs: string[] = [];

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    const dir = migrationsDirUpTo(13);
    dirs.push(dir);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    await db.drop();
  });

  async function migrateTo14() {
    const dir = migrationsDirUpTo(14);
    dirs.push(dir);
    await migrate(db.pool, { dir });
  }

  async function insertDraft(customerId = DEMO.acmeCustomer, start = NOVEMBER, end = DECEMBER): Promise<string> {
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
       VALUES ($1, $2, $3, $4, 0, 'draft') RETURNING id`,
      [DEMO.acme, customerId, start, end],
    );
    return rows[0].id;
  }

  async function insertIssued(start = NOVEMBER, end = DECEMBER): Promise<string> {
    const id = await insertDraft(DEMO.acmeCustomer, start, end);
    await db.pool.query(
      `INSERT INTO invoice_lines (tenant_id, invoice_id, kind, description, quantity, amount_cents)
       VALUES ($1, $2, 'base', 'Base', 1, 4900)`,
      [DEMO.acme, id],
    );
    await db.pool.query(
      `UPDATE invoices SET total_cents = 4900, status = 'issued', issued_at = now() WHERE tenant_id = $1 AND id = $2`,
      [DEMO.acme, id],
    );
    return id;
  }

  function insertAdjustment(
    adjusts: string | null,
    seq: number | null,
    kind = 'adjustment',
    customerId = DEMO.acmeCustomer,
  ) {
    return db.pool.query(
      `INSERT INTO invoices
         (tenant_id, customer_id, period_start, period_end, total_cents, status, kind, adjusts_invoice_id, seq)
       VALUES ($1, $2, $3, $4, 0, 'draft', $5, $6, $7)`,
      [DEMO.acme, customerId, NOVEMBER, DECEMBER, kind, adjusts, seq],
    );
  }

  it('turns existing invoices into regular ones', async () => {
    const id = await insertDraft();

    await migrateTo14();

    const { rows } = await db.pool.query(`SELECT kind, adjusts_invoice_id, seq FROM invoices WHERE id = $1`, [id]);
    expect(rows).toEqual([{ kind: 'regular', adjusts_invoice_id: null, seq: null }]);
  });

  describe('on the new schema', () => {
    beforeEach(async () => {
      await migrateTo14();
    });

    it('refuses an adjustment of a draft invoice', async () => {
      const draft = await insertDraft();
      await expect(insertAdjustment(draft, 1)).rejects.toMatchObject({ code: '23000' });
    });

    it("refuses an adjustment of another customer's invoice", async () => {
      const issued = await insertIssued();
      const other = randomUUID();
      await db.pool.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, 'Other')`, [other, DEMO.acme]);
      await expect(insertAdjustment(issued, 1, 'adjustment', other)).rejects.toMatchObject({ code: '23000' });
    });

    it("refuses an adjustment of another period's invoice", async () => {
      const issued = await insertIssued(DECEMBER, JANUARY);
      await expect(insertAdjustment(issued, 1)).rejects.toMatchObject({ code: '23000' });
    });

    it('refuses an adjustment without a reference', async () => {
      await expect(insertAdjustment(null, null)).rejects.toMatchObject({ code: '23514' });
    });

    it('refuses to void an invoice while its adjustment is not void', async () => {
      const issued = await insertIssued();
      await insertAdjustment(issued, 1);

      await expect(
        db.pool.query(`UPDATE invoices SET status = 'void', voided_at = now() WHERE id = $1`, [issued]),
      ).rejects.toMatchObject({ code: '23000' });
    });

    it('refuses a duplicate sequence number', async () => {
      const issued = await insertIssued();
      await insertAdjustment(issued, 1);
      await expect(insertAdjustment(issued, 1)).rejects.toMatchObject({ code: '23505' });
    });

    it('lets a regular invoice and an adjustment of the same period coexist', async () => {
      const issued = await insertIssued();
      await insertAdjustment(issued, 1);

      const { rows } = await db.pool.query(
        `SELECT kind FROM invoices WHERE tenant_id = $1 AND customer_id = $2 AND period_start = $3 ORDER BY id`,
        [DEMO.acme, DEMO.acmeCustomer, NOVEMBER],
      );
      expect(rows.map((r) => r.kind)).toEqual(['regular', 'adjustment']);
    });
  });
});
