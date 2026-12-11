import type { PoolClient } from 'pg';
import { DEMO, DEMO_KEYS, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('a statement cancelled by its time limit', () => {
  let db: TestDatabase;
  let api: TestApi;
  let holder: PoolClient | undefined;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    // A short limit for the application role in this database only; the services' own default is 30 s.
    await db.pool.query(`ALTER ROLE meterflow_app IN DATABASE "${db.name}" SET statement_timeout = '300ms'`);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    await holder?.query('ROLLBACK').catch(() => undefined);
    holder?.release();
    holder = undefined;
    await api?.close();
    await db?.drop();
  });

  it('answers 503 with Retry-After and writes nothing', async () => {
    // A billing transaction of November holds the month's exclusive lock, so the ingestion waits for it.
    holder = await db.pool.connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock(hashtextextended($1 || '/' || '2026-11', 0))`, [DEMO.acme]);

    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: {
        events: [
          {
            idempotencyKey: 'timeout-1',
            customerId: DEMO.acmeCustomer,
            meter: 'api_calls',
            quantity: '1',
            occurredAt: '2026-11-02T10:00:00Z',
          },
        ],
      },
    });

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1');
    expect(res.body).toEqual({ statusCode: 503, message: 'the database is busy; retry' });
    expect(res.text).not.toMatch(/statement|timeout|cancel/i);
    const stored = await db.pool.query(`SELECT 1 FROM usage_events WHERE idempotency_key = 'timeout-1'`);
    expect(stored.rowCount).toBe(0);
  });
});
