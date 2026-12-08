import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('migration 0013: late periods', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
  });

  afterAll(async () => {
    await db.drop();
  });

  it('creates the table with forced row-level security', async () => {
    const { rows } = await db.pool.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.late_periods'::regclass`,
    );
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  });

  it('refuses a period that does not start on a UTC month start', async () => {
    await expect(
      db.pool.query(`INSERT INTO late_periods (tenant_id, customer_id, period_start) VALUES ($1, $2, $3)`, [
        DEMO.acme,
        DEMO.acmeCustomer,
        '2026-11-02T00:00:00Z',
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it("refuses another tenant's customer", async () => {
    await expect(
      db.pool.query(`INSERT INTO late_periods (tenant_id, customer_id, period_start) VALUES ($1, $2, $3)`, [
        DEMO.acme,
        DEMO.globexCustomer,
        '2026-11-01T00:00:00Z',
      ]),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
