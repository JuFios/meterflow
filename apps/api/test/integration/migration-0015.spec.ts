import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('migration 0015: webhook deliveries', () => {
  let db: TestDatabase;
  const dirs: string[] = [];

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    const dir = migrationsDirUpTo(14);
    dirs.push(dir);
    await migrate(db.pool, { dir });
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    await db.drop();
  });

  async function migrateTo15() {
    const dir = migrationsDirUpTo(15);
    dirs.push(dir);
    await migrate(db.pool, { dir });
  }

  async function seedBefore() {
    const endpoints = await db.pool.query<{ id: string }>(
      `INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, 'http://127.0.0.1:9/a'), ($1, 'http://127.0.0.1:9/b')
       RETURNING id`,
      [DEMO.acme],
    );
    const sent = await db.pool.query<{ id: string }>(
      `INSERT INTO outbox (tenant_id, type, payload, delivered_at) VALUES ($1, 'invoice.issued', '{}', now())
       RETURNING id`,
      [DEMO.acme],
    );
    const waiting = await db.pool.query<{ id: string }>(
      `INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}') RETURNING id`,
      [DEMO.acme],
    );
    return { endpoints: endpoints.rows.map((r) => r.id), sent: sent.rows[0].id, waiting: waiting.rows[0].id };
  }

  it('creates deliveries for the messages that were not delivered, for the endpoints that exist', async () => {
    const ids = await seedBefore();

    await migrateTo15();

    const { rows } = await db.pool.query(
      'SELECT tenant_id, outbox_id, endpoint_id, status, attempts FROM webhook_deliveries ORDER BY endpoint_id',
    );
    expect(rows).toEqual(
      ids.endpoints.map((endpointId) => ({
        tenant_id: DEMO.acme,
        outbox_id: ids.waiting,
        endpoint_id: endpointId,
        status: 'pending',
        attempts: 0,
      })),
    );
  });

  it('gives every message its own webhook id', async () => {
    await seedBefore();

    await migrateTo15();

    const { rows } = await db.pool.query<{ webhook_id: string }>('SELECT webhook_id FROM outbox');
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.webhook_id).toBeTruthy();
    expect(new Set(rows.map((r) => r.webhook_id)).size).toBe(2);
  });

  it('drops outbox.delivered_at', async () => {
    await migrateTo15();

    const { rows } = await db.pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'outbox' AND column_name = 'delivered_at' AND table_schema = 'public'`,
    );
    expect(rows).toHaveLength(0);
  });
});
