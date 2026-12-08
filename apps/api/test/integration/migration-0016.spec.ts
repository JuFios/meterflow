import * as fs from 'fs';
import { Pool } from 'pg';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase, roleUrl } from './support/test-db';

describe('migration 0016: delivery leases', () => {
  let db: TestDatabase;
  const dirs: string[] = [];

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    const dir = migrationsDirUpTo(15);
    dirs.push(dir);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
    await db.pool.query(`INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, 'http://127.0.0.1:9/a')`, [
      DEMO.acme,
    ]);
    await db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}')`, [
      DEMO.acme,
    ]);
    const next = migrationsDirUpTo(16);
    dirs.push(next);
    await migrate(db.pool, { dir: next });
  });

  afterEach(async () => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    await db.drop();
  });

  it('refuses a lease token without an expiry', async () => {
    await expect(db.pool.query('UPDATE webhook_deliveries SET lease_token = gen_random_uuid()')).rejects.toMatchObject({
      code: '23514',
      constraint: 'webhook_deliveries_lease_check',
    });
  });

  it('refuses a lease on a delivery that succeeded', async () => {
    await expect(
      db.pool.query(
        `UPDATE webhook_deliveries
            SET status = 'succeeded', delivered_at = now(),
                lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 minute'`,
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'webhook_deliveries_lease_pending_check' });
  });

  it('lets the worker role set and clear the lease', async () => {
    const worker = new Pool({ connectionString: roleUrl(db.name, 'worker'), max: 1 });
    try {
      const set = await worker.query(
        `UPDATE webhook_deliveries SET lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 minute'`,
      );
      expect(set.rowCount).toBe(1);
      const held = await db.pool.query('SELECT lease_token, lease_expires_at FROM webhook_deliveries');
      expect(held.rows[0].lease_token).not.toBeNull();
      expect(held.rows[0].lease_expires_at).not.toBeNull();

      await worker.query('UPDATE webhook_deliveries SET lease_token = NULL, lease_expires_at = NULL');
      const cleared = await db.pool.query('SELECT lease_token, lease_expires_at FROM webhook_deliveries');
      expect(cleared.rows[0]).toEqual({ lease_token: null, lease_expires_at: null });
    } finally {
      await worker.end();
    }
  });
});
