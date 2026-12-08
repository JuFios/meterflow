import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const NOVEMBER = '2026-11-01T00:00:00Z';

describe('late events of issued periods', () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    await api.close();
    await db.drop();
  });

  async function run(month: string) {
    const res = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month } });
    expect(res.status).toBeLessThan(300);
    return res.body;
  }

  async function ingest(idempotencyKey: string, quantity: string, occurredAt: string) {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: { events: [{ idempotencyKey, customerId: DEMO.acmeCustomer, meter: 'api_calls', quantity, occurredAt }] },
    });
    expect(res.status).toBe(200);
    return res.body;
  }

  async function marks(): Promise<string[]> {
    const { rows } = await db.pool.query<{ period_start: Date }>(
      `SELECT period_start FROM late_periods WHERE tenant_id = $1 AND customer_id = $2 ORDER BY period_start`,
      [DEMO.acme, DEMO.acmeCustomer],
    );
    return rows.map((r) => r.period_start.toISOString());
  }

  it('marks a period when an event arrives after it was issued', async () => {
    await run('2026-11');

    expect((await ingest('late-1', '10', '2026-11-20T10:00:00Z')).accepted).toBe(1);
    expect(await marks()).toEqual(['2026-11-01T00:00:00.000Z']);

    expect((await ingest('late-1', '10', '2026-11-20T10:00:00Z')).duplicates).toBe(1);
    expect(await marks()).toEqual(['2026-11-01T00:00:00.000Z']);

    expect((await ingest('late-2', '10', '2026-11-21T10:00:00Z')).accepted).toBe(1);
    expect(await marks()).toEqual(['2026-11-01T00:00:00.000Z']);

    const now = await db.pool.query<{ t: string }>(
      `SELECT to_char((now() - interval '1 minute') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS t`,
    );
    expect((await ingest('open-month', '10', now.rows[0].t)).accepted).toBe(1);
    expect((await ingest('october', '10', '2026-10-15T10:00:00Z')).accepted).toBe(1);
    expect(await marks()).toEqual(['2026-11-01T00:00:00.000Z']);
  });

  it('does not mark a period whose invoice is only a draft', async () => {
    await run(await currentMonth());
    const now = await db.pool.query<{ t: string }>(
      `SELECT to_char((now() - interval '1 minute') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS t`,
    );

    expect((await ingest('in-draft', '10', now.rows[0].t)).accepted).toBe(1);
    expect(await marks()).toEqual([]);
  });

  async function currentMonth(): Promise<string> {
    const { rows } = await db.pool.query<{ m: string }>(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM') AS m`);
    return rows[0].m;
  }

  it('bills an event that races with issuing exactly once', async () => {
    await db.pool.query(
      `CREATE FUNCTION test_slow_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$`,
    );
    await db.pool.query(
      `CREATE TRIGGER test_slow_outbox AFTER INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION test_slow_outbox()`,
    );
    try {
      expect((await ingest('first', '1000', '2026-11-10T00:00:00Z')).accepted).toBe(1);
      const running = run('2026-11');
      let sleeping = false;
      for (let i = 0; i < 250 && !sleeping; i++) {
        const { rows } = await db.pool.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'`,
        );
        sleeping = rows.length > 0;
        if (!sleeping) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(sleeping).toBe(true);
      const second = ingest('second', '500', '2026-11-11T00:00:00Z');
      await Promise.all([running, second]);

      // The same run may already have turned the mark into an adjustment, so every issued document of the month counts.
      const line = await db.pool.query<{ quantity: string }>(
        `SELECT coalesce(sum(l.quantity), 0)::text AS quantity
           FROM invoice_lines l JOIN invoices i ON i.tenant_id = l.tenant_id AND i.id = l.invoice_id
          WHERE i.tenant_id = $1 AND i.customer_id = $2 AND i.period_start = $3 AND i.status = 'issued'
            AND l.kind IN ('usage', 'adjustment') AND l.meter = 'api_calls'`,
        [DEMO.acme, DEMO.acmeCustomer, NOVEMBER],
      );
      const billed = Number(line.rows[0].quantity);
      const marked = (await marks()).length === 1;
      expect(billed + (marked ? 500 : 0)).toBe(1500);
      expect(marked).toBe(billed === 1000);
    } finally {
      await db.pool.query('DROP TRIGGER IF EXISTS test_slow_outbox ON outbox');
      await db.pool.query('DROP FUNCTION IF EXISTS test_slow_outbox()');
    }
  });
});
