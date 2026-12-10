import type { PoolClient } from 'pg';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const TIMED_OUT = Symbol('timed out');

function within<T>(ms: number, work: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Ingestion holds the shared lock of each month it writes events for. A billing run that issues invoices needs the
 * exclusive lock of the month, so an event is either billed or marked late; a draft of a month still running does not.
 */
describe('billing runs and ingestion in flight', () => {
  let db: TestDatabase;
  let api: TestApi;
  let ingestion: PoolClient | undefined;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    await ingestion?.query('ROLLBACK').catch(() => undefined);
    ingestion?.release();
    ingestion = undefined;
    await api?.close();
    await db?.drop();
  });

  async function month(offset: number): Promise<string> {
    const { rows } = await db.pool.query<{ m: string }>(
      `SELECT to_char(date_trunc('month', now() AT TIME ZONE 'UTC') + make_interval(months => $1), 'YYYY-MM') AS m`,
      [offset],
    );
    return rows[0].m;
  }

  /** An ingestion transaction of `m` that has taken its shared period lock and not committed yet. */
  async function ingestionInFlight(m: string): Promise<void> {
    ingestion = await db.pool.connect();
    await ingestion.query('BEGIN');
    await ingestion.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1 || '/' || $2, 0))`, [DEMO.acme, m]);
  }

  const run = (m: string) => api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month: m } });

  it('refreshes the draft of the current month without waiting for it', async () => {
    const current = await month(0);
    await ingestionInFlight(current);

    const res = await within(3000, run(current));

    expect(res).not.toBe(TIMED_OUT);
    if (res === TIMED_OUT) return;
    expect(res.status).toBe(201);
    expect(res.body.results).toEqual([expect.objectContaining({ customerId: DEMO.acmeCustomer, status: 'draft' })]);
  });

  it('issues an ended month only after the ingestion in flight committed', async () => {
    const previous = await month(-1);
    await ingestionInFlight(previous);

    const pending = run(previous);
    expect(await within(500, pending)).toBe(TIMED_OUT);
    await ingestion?.query('COMMIT');

    const res = await pending;
    expect(res.status).toBe(201);
    expect(res.body.results).toEqual([expect.objectContaining({ customerId: DEMO.acmeCustomer, status: 'issued' })]);
  });
});
