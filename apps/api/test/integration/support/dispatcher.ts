import { Pool } from 'pg';
import { WebhookDispatcher } from '../../../src/webhook-dispatcher';
import { WorkerDb } from '../../../src/worker-db';
import { TEST_WEBHOOK_KEY } from './keys';
import { TestDatabase, processTimeZone, roleUrl } from './test-db';

export interface TestDispatcher {
  /** One pass of the dispatcher over the deliveries that are due. */
  runOnce(): Promise<void>;
  /** Makes every scheduled retry due now, as if its backoff had passed. */
  makeRetriesDue(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts a webhook dispatcher against a test database. Delivery tests reach the dispatcher only through this
 * helper. The dispatcher does not poll: each `runOnce` is one pass, so a test controls when deliveries are
 * attempted. It connects as the worker role; `connectAs: 'owner'` connects as the database owner instead, which
 * lets a test prove the code's own tenant checks without row-level security.
 */
export async function startDispatcher(
  db: TestDatabase,
  opts: { connectAs?: 'roles' | 'owner' } = {},
): Promise<TestDispatcher> {
  const pool = new Pool({
    connectionString: opts.connectAs === 'owner' ? db.url : roleUrl(db.name, 'worker'),
    options: `-c TimeZone=${processTimeZone()}`,
    max: 5,
  });
  const workerDb = new WorkerDb(pool);
  const dispatcher = new WebhookDispatcher(workerDb, TEST_WEBHOOK_KEY, { pollIntervalMs: 3_600_000 });
  return {
    async runOnce() {
      await dispatcher.dispatchOnce();
    },
    async makeRetriesDue() {
      await db.pool.query("UPDATE webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'");
    },
    close: () => workerDb.close(),
  };
}
