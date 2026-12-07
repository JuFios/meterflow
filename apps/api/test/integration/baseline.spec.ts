import { EventsService } from '../../src/events.service';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, asDb, createTestDatabase } from './support/test-db';

describe('baseline migration', () => {
  let db: TestDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
  });

  afterEach(async () => {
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

  it('runs the starter code unchanged on the migrated schema', async () => {
    await seedDemo(db.pool);
    const svc = new EventsService(asDb(db.pool));
    const res = await svc.ingest(DEMO.acme, [
      {
        idempotencyKey: 'baseline-1',
        customerId: DEMO.acmeCustomer,
        meter: 'api_calls',
        quantity: 5,
        occurredAt: '2026-11-02T10:00:00Z',
      },
    ]);
    expect(res).toEqual({ accepted: 1, duplicates: 0 });
    const usage = await svc.usage(
      DEMO.acme,
      DEMO.acmeCustomer,
      new Date('2026-11-01T00:00:00Z'),
      new Date('2026-12-01T00:00:00Z'),
    );
    expect(usage).toEqual({ api_calls: '5' });
  });

  it('records the baseline as version 1', async () => {
    const res = await db.pool.query('SELECT version, name FROM schema_migrations');
    expect(res.rows).toEqual([{ version: 1, name: '0001_baseline' }]);
  });
});
