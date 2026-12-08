import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

const TENANT = '00000000-0000-4000-8000-000000000001';
const CUSTOMER = '00000000-0000-4000-8000-0000000000c1';

const starter = {
  id: 'starter',
  name: 'Starter',
  baseCents: 4900,
  meters: {
    api_calls: {
      model: 'graduated',
      tiers: [
        { upTo: 100000, unitPrice: 0 },
        { upTo: 1000000, unitPrice: 0.0023 },
        { upTo: null, unitPrice: 0.0011 },
      ],
    },
    storage_gb: { model: 'per_unit', unitPrice: 0.023 },
  },
};

const packaged = {
  id: 'packaged',
  name: 'Packaged',
  baseCents: 100,
  meters: { seats: { model: 'package', packageSize: 100, packagePrice: 2.5 } },
};

const noMeters = { id: 'bare', name: 'Bare', baseCents: 0 };

describe('migration 0002: exact quantities', () => {
  let db: TestDatabase;
  let dir: string;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(1);
    await migrate(db.pool, { dir });
    await db.pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [TENANT, 'Acme']);
    for (const plan of [starter, packaged, noMeters]) {
      await db.pool.query('INSERT INTO plans (id, tenant_id, definition) VALUES ($1, $2, $3)', [
        plan.id,
        TENANT,
        JSON.stringify(plan),
      ]);
    }
    await db.pool.query('INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, $3)', [
      CUSTOMER,
      TENANT,
      'Customer',
    ]);
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
       VALUES ($1, 'k1', $2, 'storage_gb', 0.1, '2026-11-01T00:00:00Z')`,
      [TENANT, CUSTOMER],
    );
    await db.pool.query(
      `INSERT INTO invoices (id, tenant_id, customer_id, period_start, period_end, total_cents, status)
       VALUES (1, $1, $2, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 0, 'final')`,
      [TENANT, CUSTOMER],
    );
    await db.pool.query(
      `INSERT INTO invoice_lines (invoice_id, description, quantity, amount_cents)
       VALUES (1, 'Usage', 0.30000000000000004, 1)`,
    );
  });

  afterEach(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await db.drop();
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function definition(id: string): Promise<any> {
    const res = await db.pool.query('SELECT definition FROM plans WHERE id = $1', [id]);
    return res.rows[0].definition;
  }

  it('rewrites numeric prices and bounds as decimal strings', async () => {
    await migrate(db.pool);

    const s = await definition('starter');
    expect(s.baseCents).toBe(4900);
    expect(s.meters.api_calls.tiers).toEqual([
      { upTo: '100000', unitPrice: '0' },
      { upTo: '1000000', unitPrice: '0.0023' },
      { upTo: null, unitPrice: '0.0011' },
    ]);
    expect(s.meters.api_calls.model).toBe('graduated');
    expect(s.meters.storage_gb).toEqual({ model: 'per_unit', unitPrice: '0.023' });

    const p = await definition('packaged');
    expect(p.meters.seats).toEqual({ model: 'package', packageSize: '100', packagePrice: '2.5' });

    expect(await definition('bare')).toEqual(noMeters);
  });

  it.each([0.0000001, 1e14])('refuses to round a stored quantity of %p', async (quantity) => {
    await db.pool.query(
      `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
       VALUES ($1, 'k2', $2, 'storage_gb', $3, '2026-11-02T00:00:00Z')`,
      [TENANT, CUSTOMER, quantity],
    );

    await expect(migrate(db.pool)).rejects.toThrow(/more than 14 integer or 6 fractional digits/);

    const versions = await db.pool.query('SELECT version FROM schema_migrations ORDER BY 1');
    expect(versions.rows.map((r) => Number(r.version))).toEqual([1]);
    const type = await db.pool.query(
      `SELECT data_type FROM information_schema.columns WHERE table_name = 'usage_events' AND column_name = 'quantity'`,
    );
    expect(type.rows[0].data_type).toBe('double precision');
  });

  it('converts the quantity columns to exact numerics', async () => {
    await migrate(db.pool);

    const ev = await db.pool.query('SELECT quantity::text AS q FROM usage_events');
    expect(ev.rows[0].q).toBe('0.100000');
    const line = await db.pool.query('SELECT quantity::text AS q FROM invoice_lines');
    expect(line.rows[0].q).toBe('0.3');

    const cols = await db.pool.query<{ table_name: string; data_type: string }>(
      `SELECT table_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'quantity' ORDER BY 1`,
    );
    // Later migrations add quantity columns of their own; none of them may be a float.
    expect(cols.rows).toEqual(expect.arrayContaining([
      { table_name: 'invoice_lines', data_type: 'numeric' },
      { table_name: 'usage_events', data_type: 'numeric' },
    ]));
    expect(cols.rows.filter((r) => r.data_type !== 'numeric')).toEqual([]);
  });
});
