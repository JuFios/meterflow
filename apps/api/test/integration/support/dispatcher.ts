import { Pool } from 'pg';
import { DeliveryMetrics } from '../../../src/metrics';
import { WebhookDispatcher } from '../../../src/webhook-dispatcher';
import { WorkerDb } from '../../../src/worker-db';
import { TEST_WEBHOOK_KEY } from './keys';
import { TestDatabase, processTimeZone, roleUrl } from './test-db';

/** Which webhook destinations the code under test may use. Omitted flags are allowed, for local receivers. */
export interface DestinationOptions {
  allowHttp?: boolean;
  allowPrivateAddresses?: boolean;
}

export interface TestDispatcher {
  /** One pass of the dispatcher over the deliveries that are due. */
  runOnce(): Promise<void>;
  /** Makes every scheduled retry due now, as if its backoff had passed. */
  makeRetriesDue(): Promise<void>;
  /** Starts the dispatcher's own loop, as the worker runs it; `pollIntervalMs` is then the pause between looks. */
  startLoop(): void;
  /** Stops the loop the way the worker shuts down: waits for the claim and the attempts in flight. */
  stopLoop(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts a webhook dispatcher against a test database. Delivery tests reach the dispatcher only through this
 * helper. The dispatcher does not poll: each `runOnce` is one pass, so a test controls when deliveries are
 * attempted. It connects as the worker role; `connectAs: 'owner'` connects as the database owner instead, which
 * lets a test prove the code's own tenant checks without row-level security. `timeoutMs` and `batchSize` default to
 * the production defaults; `endpointConcurrency` defaults to `batchSize`, so a pass still claims a whole batch for
 * one receiver unless a test sets a cap. `destinations` is the destination policy.
 */
export async function startDispatcher(
  db: TestDatabase,
  opts: {
    connectAs?: 'roles' | 'owner';
    timeoutMs?: number;
    batchSize?: number;
    endpointConcurrency?: number;
    pollIntervalMs?: number;
    destinations?: DestinationOptions;
    /** Where the dispatcher counts attempts and outcomes; omitted, it counts into a registry of its own. */
    metrics?: DeliveryMetrics;
  } = {},
): Promise<TestDispatcher> {
  const batchSize = opts.batchSize ?? 20;
  const config = {
    pollIntervalMs: opts.pollIntervalMs ?? 3_600_000,
    timeoutMs: opts.timeoutMs ?? 10_000,
    batchSize,
    endpointConcurrency: opts.endpointConcurrency ?? batchSize,
  };
  const pool = new Pool({
    connectionString: opts.connectAs === 'owner' ? db.url : roleUrl(db.name, 'worker'),
    options: `-c TimeZone=${processTimeZone()}`,
    max: config.batchSize + 2,
  });
  const workerDb = new WorkerDb(pool);
  const dispatcher = new WebhookDispatcher(workerDb, TEST_WEBHOOK_KEY, config, {
    allowHttp: opts.destinations?.allowHttp ?? true,
    allowPrivateAddresses: opts.destinations?.allowPrivateAddresses ?? true,
  }, opts.metrics ?? new DeliveryMetrics());
  return {
    async runOnce() {
      await dispatcher.dispatchOnce();
    },
    async makeRetriesDue() {
      await db.pool.query("UPDATE webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'");
    },
    startLoop: () => dispatcher.onApplicationBootstrap(),
    stopLoop: () => dispatcher.onModuleDestroy(),
    async close() {
      await dispatcher.onModuleDestroy();
      await workerDb.close();
    },
  };
}
