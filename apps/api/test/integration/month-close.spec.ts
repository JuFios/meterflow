import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { Db } from '../../src/db';
import { EventsService } from '../../src/events.service';
import { InvoiceService } from '../../src/invoice.service';
import { Metrics } from '../../src/metrics';
import { MonthCloser } from '../../src/month-close';
import { DEMO, seedDemo } from '../../src/seed';
import { WorkerDb } from '../../src/worker-db';
import { TestDatabase, createTestDatabase, processTimeZone, roleUrl } from './support/test-db';

interface Stack {
  workerDb: WorkerDb;
  appDb: Db;
  invoices: InvoiceService;
  closer: MonthCloser;
}

describe('month close', () => {
  let db: TestDatabase;
  const stacks: Stack[] = [];

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    // Each demo customer is subscribed from the start of the month before the database's current month, computed on
    // the UTC wall clock: subtracting a month from a timestamptz works in the session's time zone and moves the hour
    // where that zone changes its offset.
    await db.pool.query(
      `UPDATE subscriptions
          SET started_at = (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month') AT TIME ZONE 'UTC'`,
    );
  });

  afterEach(async () => {
    for (const s of stacks.splice(0)) {
      await s.workerDb.close();
      await s.appDb.close();
    }
    await db?.drop();
  });

  function stack(delayMinutes = 0, metrics?: Metrics): Stack {
    const options = `-c TimeZone=${processTimeZone()}`;
    const workerDb = new WorkerDb(new Pool({ connectionString: roleUrl(db.name, 'worker'), options, max: 3 }));
    const appDb = new Db(new Pool({ connectionString: roleUrl(db.name, 'app'), options, max: 5 }));
    const invoices = new InvoiceService(appDb, new EventsService(appDb), metrics ?? new Metrics());
    const closer = new MonthCloser(workerDb, appDb, invoices, {
      startDelayMs: 3_600_000,
      intervalMs: 3_600_000,
      delayMinutes,
    });
    const s = { workerDb, appDb, invoices, closer };
    stacks.push(s);
    return s;
  }

  async function previousMonth(): Promise<string> {
    const { rows } = await db.pool.query<{ month: string }>(
      `SELECT to_char(date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month', 'YYYY-MM') AS month`,
    );
    return rows[0].month;
  }

  const customers = [DEMO.acmeCustomer, DEMO.globexCustomer];

  async function invoicesOf(month: string) {
    const { rows } = await db.pool.query<{ id: string; customer_id: string; status: string; kind: string }>(
      `SELECT id, customer_id, status, kind FROM invoices
        WHERE period_start = $1 AND kind = 'regular' AND status <> 'void' ORDER BY customer_id`,
      [`${month}-01T00:00:00Z`],
    );
    return rows;
  }

  async function closeRows(month: string): Promise<string[]> {
    const { rows } = await db.pool.query<{ tenant_id: string }>(
      'SELECT tenant_id FROM billing_closes WHERE period_start = $1 ORDER BY tenant_id',
      [`${month}-01T00:00:00Z`],
    );
    return rows.map((r) => r.tenant_id);
  }

  it('closes the last ended month for every tenant', async () => {
    const month = await previousMonth();
    const { closer } = stack();

    const result = await closer.tick();

    expect(result.month).toBe(month);
    expect(result.failed).toEqual([]);
    expect([...result.closed].sort()).toEqual([DEMO.acme, DEMO.globex]);
    const issued = await invoicesOf(month);
    expect(issued.map((i) => i.customer_id).sort()).toEqual([...customers].sort());
    expect(issued.every((i) => i.status === 'issued')).toBe(true);
    const outbox = await db.pool.query<{ tenant_id: string }>(`SELECT tenant_id FROM outbox WHERE type = 'invoice.issued'`);
    expect(outbox.rows.map((r) => r.tenant_id).sort()).toEqual([DEMO.acme, DEMO.globex]);
    expect(await closeRows(month)).toEqual([DEMO.acme, DEMO.globex]);
  });

  it('records the close as a month_close billing run', async () => {
    const metrics = new Metrics();
    const { closer } = stack(0, metrics);

    await closer.tick();

    const duration = await metrics.registry.getSingleMetricAsString('meterflow_billing_run_duration_seconds');
    expect(duration).toContain('trigger="month_close",outcome="ok"');
    const documents = await metrics.registry.getSingleMetricAsString('meterflow_billing_documents_total');
    expect(documents).toContain('kind="invoice"} 2');
  });

  it('does not run a closed month again', async () => {
    const { closer, invoices } = stack();
    await closer.tick();
    const spy = jest.spyOn(invoices, 'run');

    const result = await closer.tick();

    expect(spy).not.toHaveBeenCalled();
    expect(result.closed).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it('a failing tenant does not stop the others and is retried', async () => {
    const month = await previousMonth();
    const { closer, invoices } = stack();
    const original = invoices.run.bind(invoices);
    let failedOnce = false;
    jest.spyOn(invoices, 'run').mockImplementation(async (tenantId, m, options) => {
      if (tenantId === DEMO.acme && !failedOnce) {
        failedOnce = true;
        throw new Error('simulated failure');
      }
      return original(tenantId, m, options);
    });

    const first = await closer.tick();

    expect(first.failed).toEqual([DEMO.acme]);
    expect(first.closed).toEqual([DEMO.globex]);
    expect(await closeRows(month)).toEqual([DEMO.globex]);

    const second = await closer.tick();

    expect(second.failed).toEqual([]);
    expect(second.closed).toEqual([DEMO.acme]);
    expect(await closeRows(month)).toEqual([DEMO.acme, DEMO.globex]);
  });

  it('two workers closing at once issue each invoice once', async () => {
    const month = await previousMonth();
    const a = stack();
    const b = stack();

    const [ra, rb] = await Promise.all([a.closer.tick(), b.closer.tick()]);

    expect(ra.failed).toEqual([]);
    expect(rb.failed).toEqual([]);
    const issued = await invoicesOf(month);
    expect(issued.map((i) => i.customer_id).sort()).toEqual([...customers].sort());
    const outbox = await db.pool.query<{ invoice_id: string }>(
      `SELECT payload->>'invoiceId' AS invoice_id FROM outbox WHERE type = 'invoice.issued'`,
    );
    expect(outbox.rows).toHaveLength(issued.length);
    expect(new Set(outbox.rows.map((r) => r.invoice_id)).size).toBe(issued.length);
    expect(await closeRows(month)).toEqual([DEMO.acme, DEMO.globex]);
  });

  /** Makes `run` of a stack wait until `open` is called; `calls` lists the tenants it was called for. */
  function gateRuns(s: Stack): { calls: string[]; open(): void } {
    const original = s.invoices.run.bind(s.invoices);
    const calls: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    jest.spyOn(s.invoices, 'run').mockImplementation(async (tenantId, m, options) => {
      calls.push(tenantId);
      await gate;
      return original(tenantId, m, options);
    });
    return { calls, open };
  }

  async function until(condition: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('two workers closing at once bill each tenant on one of them only', async () => {
    const month = await previousMonth();
    const a = stack();
    const b = stack();
    const gateA = gateRuns(a);
    const gateB = gateRuns(b);

    const ticks = Promise.all([a.closer.tick(), b.closer.tick()]);
    await until(() => gateA.calls.length + gateB.calls.length === 2, 'both workers to start a tenant');
    gateA.open();
    gateB.open();
    const [ra, rb] = await ticks;

    expect([...gateA.calls, ...gateB.calls].sort()).toEqual([DEMO.acme, DEMO.globex]);
    expect([...ra.closed, ...rb.closed].sort()).toEqual([DEMO.acme, DEMO.globex]);
    expect([...ra.skipped, ...rb.skipped].sort()).toEqual([DEMO.acme, DEMO.globex]);
    expect([...ra.failed, ...rb.failed]).toEqual([]);
    expect(await closeRows(month)).toEqual([DEMO.acme, DEMO.globex]);
  });

  it('a worker that dies while closing a tenant leaves it to another worker', async () => {
    const month = await previousMonth();
    const a = stack();
    const gateA = gateRuns(a);
    const ticking = a.closer.tick();
    await until(() => gateA.calls.length === 1, 'the first worker to start a tenant');

    // The first worker's connection ends, as when its process dies: Postgres releases its lock.
    const { rowCount } = await db.pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = $1)`,
      [db.name],
    );
    expect(rowCount).toBe(1);

    const second = await stack().closer.tick();
    expect(second.closed).toContain(gateA.calls[0]);

    gateA.open();
    await ticking;
    const issued = await invoicesOf(month);
    expect(issued.map((i) => i.customer_id).sort()).toEqual([...customers].sort());
    expect(await closeRows(month)).toEqual([DEMO.acme, DEMO.globex]);
  });

  it('a month billed by hand and then voided is not billed again by the close', async () => {
    const month = await previousMonth();
    const { closer, invoices } = stack();
    const manual = await invoices.run(DEMO.acme, month);
    const voided = manual.results.find((r) => r.customerId === DEMO.acmeCustomer);
    expect(voided).toBeDefined();
    await invoices.void(DEMO.acme, String(voided?.invoiceId));

    const result = await closer.tick();

    expect(result.failed).toEqual([]);
    const live = await invoicesOf(month);
    expect(live.map((i) => i.customer_id)).toEqual([DEMO.globexCustomer]);
    const announced = await db.pool.query(
      `SELECT 1 FROM outbox WHERE type = 'invoice.issued' AND payload->>'customerId' = $1`,
      [DEMO.acmeCustomer],
    );
    expect(announced.rowCount).toBe(1);
    expect(await closeRows(month)).toEqual([DEMO.acme, DEMO.globex]);
  });

  describe('after the worker was down for months', () => {
    // Subscriptions from three months back, and the month three back already closed for both tenants, so the two
    // months after it were missed.
    beforeEach(async () => {
      await db.pool.query(
        `UPDATE subscriptions
            SET started_at = (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '3 months') AT TIME ZONE 'UTC'`,
      );
    });

    async function monthBack(n: number): Promise<string> {
      const { rows } = await db.pool.query<{ month: string }>(
        `SELECT to_char(date_trunc('month', now() AT TIME ZONE 'UTC') - make_interval(months => $1), 'YYYY-MM') AS month`,
        [n],
      );
      return rows[0].month;
    }

    async function closedBefore(month: string): Promise<void> {
      await db.pool.query(
        `INSERT INTO billing_closes (tenant_id, period_start) VALUES ($1, $3), ($2, $3)`,
        [DEMO.acme, DEMO.globex, `${month}-01T00:00:00Z`],
      );
    }

    it('closes every month missed since the last close, oldest first', async () => {
      const [three, two, one] = [await monthBack(3), await monthBack(2), await monthBack(1)];
      await closedBefore(three);
      const { closer, invoices } = stack();
      const runs = jest.spyOn(invoices, 'run');

      const result = await closer.tick();

      expect(result.month).toBe(one);
      expect(result.failed).toEqual([]);
      expect([...result.closed].sort()).toEqual([DEMO.acme, DEMO.globex]);
      expect(result.caughtUp).toEqual(
        expect.arrayContaining([
          { tenantId: DEMO.acme, month: two },
          { tenantId: DEMO.globex, month: two },
        ]),
      );
      expect(runs.mock.calls.filter(([t]) => t === DEMO.acme).map(([, m]) => m)).toEqual([two, one]);
      for (const m of [two, one]) {
        expect(await closeRows(m)).toEqual([DEMO.acme, DEMO.globex]);
        expect((await invoicesOf(m)).every((i) => i.status === 'issued')).toBe(true);
        expect(await invoicesOf(m)).toHaveLength(2);
      }
    });

    it('closes only the last ended month of a tenant never closed before', async () => {
      const [two, one] = [await monthBack(2), await monthBack(1)];
      const { closer } = stack();

      const result = await closer.tick();

      expect(result.caughtUp).toEqual([]);
      expect(await closeRows(one)).toEqual([DEMO.acme, DEMO.globex]);
      expect(await closeRows(two)).toEqual([]);
      expect(await invoicesOf(two)).toEqual([]);
    });

    it('a failed month does not hold back the later ones and is retried on the next tick', async () => {
      const [three, two, one] = [await monthBack(3), await monthBack(2), await monthBack(1)];
      await closedBefore(three);
      const { closer, invoices } = stack();
      const log = jest.spyOn((closer as unknown as { logger: Logger }).logger, 'log');
      const original = invoices.run.bind(invoices);
      let failedOnce = false;
      jest.spyOn(invoices, 'run').mockImplementation(async (tenantId, m, options) => {
        if (tenantId === DEMO.acme && m === two && !failedOnce) {
          failedOnce = true;
          throw new Error('simulated failure');
        }
        return original(tenantId, m, options);
      });

      const first = await closer.tick();

      expect(first.failed).toEqual([DEMO.acme]);
      expect(first.closed).toEqual([DEMO.globex]);
      expect(await closeRows(two)).toEqual([DEMO.globex]);
      expect(await closeRows(one)).toEqual([DEMO.acme, DEMO.globex]);
      // The summary counts the tenants whose last ended month closed, whatever happened to their earlier months.
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        `closed ${one} for 2 tenants`,
        'closed 1 earlier missed months',
      ]);
      log.mockClear();

      const second = await closer.tick();

      expect(second.failed).toEqual([]);
      expect(second.closed).toEqual([DEMO.acme]);
      expect(second.caughtUp).toEqual([{ tenantId: DEMO.acme, month: two }]);
      expect(log.mock.calls.map(([line]) => line)).toEqual(['closed 1 earlier missed months']);
      expect(await closeRows(two)).toEqual([DEMO.acme, DEMO.globex]);
      expect(await closeRows(one)).toEqual([DEMO.acme, DEMO.globex]);
    });

    it('closes a month left open between two closed ones', async () => {
      const [three, two, one] = [await monthBack(3), await monthBack(2), await monthBack(1)];
      await closedBefore(three);
      await closedBefore(one);
      const { closer, invoices } = stack();
      const runs = jest.spyOn(invoices, 'run');

      const result = await closer.tick();

      expect(runs.mock.calls.map(([t, m]) => `${t}/${m}`).sort()).toEqual([
        `${DEMO.acme}/${two}`,
        `${DEMO.globex}/${two}`,
      ]);
      expect(result.caughtUp).toHaveLength(2);
      expect(await closeRows(two)).toEqual([DEMO.acme, DEMO.globex]);
    });
  });

  it('the first close runs soon after start, not a full interval later', async () => {
    const month = await previousMonth();
    const { closer } = stack();
    Object.assign(closer, { config: { startDelayMs: 10, intervalMs: 3_600_000, delayMinutes: 0 } });

    closer.onApplicationBootstrap();
    try {
      const deadline = Date.now() + 10_000;
      while ((await closeRows(month)).length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      await closer.onModuleDestroy();
    }

    expect(await closeRows(month)).toEqual([DEMO.acme, DEMO.globex]);
  });

  // A delay one day longer than the current month has run so far reaches back into the previous month, so on any day
  // the last closable month is the one before it, and the previous month stays open.
  it('the grace window keeps the month open', async () => {
    const { rows } = await db.pool.query<{ delay: number; two_back: string }>(
      `SELECT ceil(extract(epoch FROM now() - (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')) / 60)::int
              + 1440 AS delay,
              to_char(date_trunc('month', now() AT TIME ZONE 'UTC') - interval '2 months', 'YYYY-MM') AS two_back`,
    );
    const { closer } = stack(rows[0].delay);

    const result = await closer.tick();

    expect(result.month).toBe(rows[0].two_back);
    const month = await previousMonth();
    expect(await closeRows(month)).toEqual([]);
    expect(await invoicesOf(month)).toEqual([]);
    expect(await closeRows(rows[0].two_back)).toEqual([DEMO.acme, DEMO.globex]);
  });
});
