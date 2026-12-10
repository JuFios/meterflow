import { CustomersService } from '../../src/customers.service';
import type { Queryable } from '../../src/db';
import { FUTURE_TOLERANCE_MINUTES } from '../../src/events.service';
import { DEMO, seedDemo } from '../../src/seed';
import {
  PLAN_CHANGE_IDLE_LIMIT_SECONDS,
  PLAN_CHANGE_MARGIN_MINUTES,
  SubscriptionsService,
} from '../../src/subscriptions.service';
import { TestDatabase, createTestDatabase } from './support/test-db';

/**
 * An event is accepted up to the tolerance ahead of its transaction's start; a plan change must lie more than the
 * margin ahead. If the margin is checked against the clock as the change's last statement, only the gap between that
 * statement and COMMIT is left, and the idle-in-transaction limit the change sets for its own transaction bounds it. So
 * when the change commits, its midnight is still more than the tolerance ahead of any ingestion that read the old
 * subscription: no accepted event can fall on or after the new plan's start and be classified against the old one.
 */
describe('a plan change racing ingestion', () => {
  let db: TestDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db?.drop();
  });

  async function midnight(days: number): Promise<string> {
    const { rows } = await db.pool.query<{ d: Date }>(
      `SELECT (date_trunc('day', now() AT TIME ZONE 'UTC') + make_interval(days => $1)) AT TIME ZONE 'UTC' AS d`,
      [days],
    );
    return rows[0].d.toISOString();
  }

  /** The statements of every transaction the service runs, in order. */
  function record(): string[] {
    const statements: string[] = [];
    const withTenant = db.app.withTenant.bind(db.app);
    jest.spyOn(db.app, 'withTenant').mockImplementation((tenantId, fn, opts) =>
      withTenant(
        tenantId,
        (q: Queryable) =>
          fn({
            query: (text: string, values?: unknown[]) => {
              statements.push(text);
              return q.query(text, values);
            },
          } as Queryable),
        opts,
      ),
    );
    return statements;
  }

  it('keeps the margin above the event tolerance plus the idle-in-transaction limit', () => {
    expect(PLAN_CHANGE_IDLE_LIMIT_SECONDS).toBeGreaterThan(0);
    expect(PLAN_CHANGE_MARGIN_MINUTES * 60).toBeGreaterThan(
      FUTURE_TOLERANCE_MINUTES * 60 + PLAN_CHANGE_IDLE_LIMIT_SECONDS,
    );
  });

  // A connection URL may change the session's limits, or turn the idle limit off; the change's transaction must hold
  // its own limit whatever the session says.
  it.each(['change', 'cancel'] as const)('bounds the idle time of a %s whatever the session limit', async (kind) => {
    const service = new SubscriptionsService(db.app, new CustomersService(db.app));
    const effectiveAt = await midnight(2);
    const seen: string[] = [];
    const withTenant = db.app.withTenant.bind(db.app);
    jest.spyOn(db.app, 'withTenant').mockImplementation((tenantId, fn, opts) =>
      withTenant(
        tenantId,
        async (q: Queryable) => {
          await q.query('SET idle_in_transaction_session_timeout = 0');
          const result = await fn(q);
          const { rows } = await q.query<{ limit: string }>(
            `SELECT current_setting('idle_in_transaction_session_timeout') AS limit`,
          );
          seen.push(rows[0].limit);
          return result;
        },
        opts,
      ),
    );

    if (kind === 'change') await service.change(DEMO.acme, DEMO.acmeCustomer, 'growth', effectiveAt);
    else await service.cancel(DEMO.acme, DEMO.acmeCustomer, effectiveAt);

    // The last transaction is the change; the one before reads the customer.
    expect(seen.at(-1)).toBe(`${PLAN_CHANGE_IDLE_LIMIT_SECONDS / 60}min`);
  });

  it.each(['change', 'cancel'] as const)('checks the margin against the clock as the last statement of a %s', async (kind) => {
    const service = new SubscriptionsService(db.app, new CustomersService(db.app));
    const effectiveAt = await midnight(2);
    const statements = record();

    if (kind === 'change') await service.change(DEMO.acme, DEMO.acmeCustomer, 'growth', effectiveAt);
    else await service.cancel(DEMO.acme, DEMO.acmeCustomer, effectiveAt);

    expect(statements[statements.length - 1]).toMatch(/clock_timestamp\(\)/);
    expect(statements[statements.length - 1]).toMatch(/make_interval\(mins => \$2::int\)|interval '10 minutes'/);
  });
});
