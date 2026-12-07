import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('baseline migration', () => {
  let db: TestDatabase;
  let dir: string;

  beforeEach(async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(1);
    await migrate(db.pool, { dir });
  });

  afterEach(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await db.drop();
  });

  it('creates exactly the starter tables', async () => {
    const res = await db.pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
    );
    expect(res.rows.map((r) => r.table_name)).toEqual([
      'api_keys',
      'customers',
      'invoice_lines',
      'invoices',
      'outbox',
      'plans',
      'schema_migrations',
      'subscriptions',
      'tenants',
      'usage_events',
      'webhook_endpoints',
    ]);
  });

  it('keeps the starter column types and indexes', async () => {
    const cols = await db.pool.query<{ table_name: string; data_type: string }>(
      `SELECT table_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'quantity' ORDER BY 1`,
    );
    expect(cols.rows).toEqual([
      { table_name: 'invoice_lines', data_type: 'double precision' },
      { table_name: 'usage_events', data_type: 'double precision' },
    ]);
    const idx = await db.pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'usage_events_idem_idx'",
    );
    expect(idx.rows).toHaveLength(1);
    expect(idx.rows[0].indexdef).not.toContain('UNIQUE');
  });

  it('records the baseline as version 1', async () => {
    const res = await db.pool.query('SELECT version, name FROM schema_migrations');
    expect(res.rows).toEqual([{ version: 1, name: '0001_baseline' }]);
  });
});
