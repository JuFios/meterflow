import * as fs from 'fs';
import { Client } from 'pg';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase, roleUrl } from './support/test-db';

describe('migration 0018: webhook secret rotation', () => {
  let db: TestDatabase;
  let app: Client;
  let dir: string;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(18);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
    const endpoint = await db.pool.query<{ id: string }>(
      `INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, 'http://127.0.0.1:9/a') RETURNING id`,
      [DEMO.acme],
    );
    await db.pool.query(
      `INSERT INTO webhook_secrets (tenant_id, endpoint_id, ciphertext, nonce, auth_tag)
       VALUES ($1, $2, $3, $4, $5)`,
      [DEMO.acme, endpoint.rows[0].id, Buffer.alloc(32, 1), Buffer.alloc(12, 2), Buffer.alloc(16, 3)],
    );
    app = new Client({ connectionString: roleUrl(db.name, 'app') });
    await app.connect();
  });

  afterEach(async () => {
    await app?.end();
    fs.rmSync(dir, { recursive: true, force: true });
    await db?.drop();
  });

  // Runs `fn` as the application role inside a transaction scoped to the tenant, then rolls back.
  async function inTenant<T>(fn: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query(`SET LOCAL app.tenant_id = '${DEMO.acme}'`);
      return await fn();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  it('lets the application role read the expiry but not the ciphertext', async () => {
    await inTenant(async () => {
      const { rows } = await app.query('SELECT expires_at FROM webhook_secrets');
      expect(rows).toEqual([{ expires_at: null }]);
    });
    await inTenant(() =>
      expect(app.query('SELECT ciphertext FROM webhook_secrets')).rejects.toMatchObject({ code: '42501' }),
    );
  });

  it('refuses an expiry that is not after the creation time', async () => {
    await inTenant(() =>
      expect(app.query('UPDATE webhook_secrets SET expires_at = created_at')).rejects.toMatchObject({
        code: '23514',
        constraint: 'webhook_secrets_expiry_check',
      }),
    );
  });

  it('accepts an expiry after the creation time', async () => {
    await inTenant(async () => {
      const res = await app.query(`UPDATE webhook_secrets SET expires_at = now() + interval '1 hour'`);
      expect(res.rowCount).toBe(1);
    });
  });
});
