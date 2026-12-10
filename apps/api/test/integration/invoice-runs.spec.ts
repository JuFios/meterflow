import { EventsService } from '../../src/events.service';
import { InvoiceService } from '../../src/invoice.service';
import { Metrics } from '../../src/metrics';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const PARALLEL = 10;
const NOVEMBER = '2026-11-01T00:00:00Z';

async function invoiceCount(db: TestDatabase, customerId: string): Promise<number> {
  const { rows } = await db.pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM invoices WHERE tenant_id = $1 AND customer_id = $2 AND period_start = $3',
    [DEMO.acme, customerId, NOVEMBER],
  );
  return rows[0].n;
}

describe('invoice runs', () => {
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
    expect(res.body.accepted).toBe(1);
  }

  it('issues one invoice per customer and month however often billing runs', async () => {
    await run('2026-11');
    await run('2026-11');
    await run('2026-11');

    expect(await invoiceCount(db, DEMO.acmeCustomer)).toBe(1);
  });

  it('issues one invoice per customer and month under parallel runs', async () => {
    const responses = await Promise.all(
      Array.from({ length: PARALLEL }, () =>
        api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month: '2026-11' } }),
      ),
    );

    for (const res of responses) expect(res.status).toBeLessThan(300);
    expect(await invoiceCount(db, DEMO.acmeCustomer)).toBe(1);
  });

  it('does not bill a month again when billing re-runs after a late event', async () => {
    await ingest('before-run', '150000', '2026-11-10T00:00:00Z');
    await run('2026-11');
    const first = await db.pool.query<{ total_cents: string }>(
      'SELECT total_cents FROM invoices WHERE tenant_id = $1 AND customer_id = $2',
      [DEMO.acme, DEMO.acmeCustomer],
    );
    // 4900 base fee + (150000 - 100000 free calls) x $0.0023.
    expect(first.rows).toEqual([{ total_cents: '16400' }]);

    await ingest('after-run', '50000', '2026-11-11T00:00:00Z');
    await run('2026-11');

    // Over every document of the period, whatever kind: the base fee once, and every call sent billed exactly once.
    const { rows } = await db.pool.query<{ base_fees: number; billed_calls: string }>(
      `SELECT count(*) FILTER (WHERE l.description LIKE '% base fee')::int AS base_fees,
              coalesce(trim_scale(sum(l.quantity) FILTER (WHERE l.kind IN ('usage', 'adjustment')
                                                            AND l.meter = 'api_calls')), 0)::text AS billed_calls
         FROM invoice_lines l JOIN invoices i ON i.tenant_id = l.tenant_id AND i.id = l.invoice_id
        WHERE i.tenant_id = $1 AND i.customer_id = $2 AND i.period_start = $3`,
      [DEMO.acme, DEMO.acmeCustomer, NOVEMBER],
    );
    expect(rows[0].base_fees).toBe(1);
    expect(rows[0].billed_calls).toBe('200000');
  });

  it('refuses a second invoice for the same customer and month in the database', async () => {
    const insert = () =>
      db.app.withTenant(DEMO.acme, (q) =>
        q.query(
          `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
           VALUES ($1, $2, $3, '2026-12-01T00:00:00Z', 0, 'draft')`,
          [DEMO.acme, DEMO.acmeCustomer, NOVEMBER],
        ),
      );

    await insert();
    await expect(insert()).rejects.toMatchObject({ code: '23505' });
  });

  it('leaves no partial document when a run fails', async () => {
    const failing = '00000000-0000-4000-8000-00000000a0f1';
    await db.pool.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, 'Failing Ltd')`, [
      failing,
      DEMO.acme,
    ]);
    await db.pool.query(
      `INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at) VALUES ($1, $2, 'starter', '2026-01-01T00:00:00Z')`,
      [DEMO.acme, failing],
    );
    // Stands in for a crash between the first and the last statement of the customer's document.
    await db.pool.query(`
      CREATE FUNCTION fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.payload ->> 'customerId' = '${failing}' THEN RAISE EXCEPTION 'outbox write failed'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION fail_outbox();`);
    const invoices = new InvoiceService(db.app, new EventsService(db.app), new Metrics());

    await expect(invoices.run(DEMO.acme, '2026-11')).rejects.toThrow(/outbox write failed/);

    // Every invoice that exists is complete: it has its lines and its outbox row. The failing one does not exist.
    const documents = async () =>
      (
        await db.pool.query<{ customer_id: string; lines: number; messages: number }>(
          `SELECT i.customer_id,
                  (SELECT count(*)::int FROM invoice_lines l WHERE l.tenant_id = i.tenant_id AND l.invoice_id = i.id) AS lines,
                  (SELECT count(*)::int FROM outbox o
                    WHERE o.tenant_id = i.tenant_id AND (o.payload ->> 'invoiceId')::bigint = i.id) AS messages
             FROM invoices i WHERE i.tenant_id = $1 ORDER BY i.customer_id`,
          [DEMO.acme],
        )
      ).rows;
    const afterFailure = await documents();
    expect(afterFailure.map((d) => d.customer_id)).not.toContain(failing);
    for (const d of afterFailure) {
      expect(d.lines).toBeGreaterThan(0);
      expect(d.messages).toBe(1);
    }

    await db.pool.query('DROP TRIGGER fail_outbox ON outbox');
    await invoices.run(DEMO.acme, '2026-11');

    const afterRerun = await documents();
    expect(afterRerun.map((d) => d.customer_id)).toEqual([DEMO.acmeCustomer, failing]);
    for (const d of afterRerun) {
      expect(d.lines).toBeGreaterThan(0);
      expect(d.messages).toBe(1);
    }
  });
});
