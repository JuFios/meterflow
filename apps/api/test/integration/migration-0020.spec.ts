import * as fs from 'fs';
import { Client } from 'pg';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase, roleUrl } from './support/test-db';

describe('migration 0020: month closes', () => {
  let db: TestDatabase;
  let dir: string;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(20);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await db?.drop();
  });

  it('refuses a close whose period does not start on a UTC month boundary', async () => {
    for (const periodStart of ['2026-11-02T00:00:00Z', '2026-11-01T00:00:01Z', '2026-11-01T01:00:00Z']) {
      await expect(
        db.pool.query('INSERT INTO billing_closes (tenant_id, period_start) VALUES ($1, $2)', [
          DEMO.acme,
          periodStart,
        ]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'billing_closes_period_is_utc_month' });
    }
    await db.pool.query('INSERT INTO billing_closes (tenant_id, period_start) VALUES ($1, $2)', [
      DEMO.acme,
      '2026-11-01T00:00:00Z',
    ]);
  });

  describe('as the worker role', () => {
    let worker: Client;

    beforeEach(async () => {
      worker = new Client({ connectionString: roleUrl(db.name, 'worker') });
      await worker.connect();
    });

    afterEach(async () => {
      await worker?.end();
    });

    it('lists the ids of all tenants but reads nothing else about them', async () => {
      const { rows } = await worker.query<{ id: string }>('SELECT id FROM tenants ORDER BY id');
      expect(rows.map((r) => r.id)).toEqual([DEMO.acme, DEMO.globex]);
      await expect(worker.query('SELECT name FROM tenants')).rejects.toMatchObject({ code: '42501' });
    });

    it('cannot write a close', async () => {
      await expect(
        worker.query('INSERT INTO billing_closes (tenant_id, period_start) VALUES ($1, $2)', [
          DEMO.acme,
          '2026-11-01T00:00:00Z',
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });
});
