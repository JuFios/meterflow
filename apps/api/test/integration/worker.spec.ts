import { TestingModule, Test } from '@nestjs/testing';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../../src/app.module';
import { Pool } from 'pg';
import { WEBHOOK_DELIVERY_CONFIG, WEBHOOK_SECRET_KEY } from '../../src/config';
import { DEMO, seedDemo } from '../../src/seed';
import { WebhookDispatcher } from '../../src/webhook-dispatcher';
import { WEBHOOK_DESTINATION_POLICY } from '../../src/webhook-destination';
import { WorkerDb } from '../../src/worker-db';
import { WorkerModule } from '../../src/worker.module';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS, TEST_WEBHOOK_KEY } from './support/keys';
import { Receiver, ReceiverStep, startReceiver } from './support/receiver';
import { TestDatabase, createTestDatabase, processTimeZone, roleUrl } from './support/test-db';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Every provider class a module and the modules it imports declare. */
function providersOf(module: unknown, seen = new Set<unknown>()): unknown[] {
  if (seen.has(module)) return [];
  seen.add(module);
  const providers = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, module as object) ?? []) as unknown[];
  const imports = (Reflect.getMetadata(MODULE_METADATA.IMPORTS, module as object) ?? []) as unknown[];
  const own = providers.map((p) => (typeof p === 'function' ? p : (p as { provide?: unknown }).provide));
  return [...own, ...imports.flatMap((m) => providersOf(m, seen))];
}

describe('webhook worker', () => {
  let db: TestDatabase;
  let api: TestApi;
  const receivers: Receiver[] = [];
  const workers: TestingModule[] = [];

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    for (const receiver of receivers.splice(0)) await receiver.close();
    for (const worker of workers.splice(0)) await worker.close();
    await api?.close();
    await db?.drop();
  });

  async function receiver(script?: ReceiverStep[]): Promise<Receiver> {
    const started = await startReceiver(script);
    receivers.push(started);
    return started;
  }

  // A message as the billing code writes it, for an endpoint created through the API.
  async function queueMessage(url: string): Promise<void> {
    const res = await api.request('POST', '/v1/webhooks', { key: DEMO_KEYS.acme, body: { url } });
    expect(res.status).toBe(201);
    await db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}')`, [
      DEMO.acme,
    ]);
  }

  async function startWorker(): Promise<TestingModule> {
    const worker = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(WorkerDb)
      .useValue(
        new WorkerDb(
          new Pool({
            connectionString: roleUrl(db.name, 'worker'),
            options: `-c TimeZone=${processTimeZone()}`,
            max: 22,
          }),
        ),
      )
      .overrideProvider(WEBHOOK_SECRET_KEY)
      .useValue(TEST_WEBHOOK_KEY)
      .overrideProvider(WEBHOOK_DELIVERY_CONFIG)
      .useValue({ pollIntervalMs: 100, timeoutMs: 5000, batchSize: 20 })
      .overrideProvider(WEBHOOK_DESTINATION_POLICY)
      .useValue({ allowHttp: true, allowPrivateAddresses: true })
      .compile();
    workers.push(worker);
    await worker.init();
    return worker;
  }

  const deliveries = () =>
    db.pool.query<{ status: string; attempts: number; lease_token: string | null }>(
      'SELECT status, attempts, lease_token FROM webhook_deliveries',
    );

  async function waitForStatus(status: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { rows } = await deliveries();
      if (rows.length > 0 && rows.every((r) => r.status === status)) return;
      if (Date.now() >= deadline) throw new Error(`deliveries did not reach ${status}: ${JSON.stringify(rows)}`);
      await sleep(50);
    }
  }

  it('the API does not deliver webhooks', async () => {
    expect(providersOf(AppModule)).not.toContain(WebhookDispatcher);
    expect(providersOf(WorkerModule)).toContain(WebhookDispatcher);
    const hook = await receiver();
    await queueMessage(hook.url);

    // Longer than the default pause before a dispatcher's first pass (DISPATCH_INTERVAL_MS, 2 seconds).
    await sleep(2500);

    expect(hook.received).toHaveLength(0);
    const { rows } = await deliveries();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('the worker delivers pending messages', async () => {
    const hook = await receiver();
    await queueMessage(hook.url);

    await startWorker();
    await waitForStatus('succeeded');

    expect(hook.received).toHaveLength(1);
  });

  it('shutting down waits for the attempt in flight', async () => {
    const hook = await receiver([{ hold: true, status: 200 }]);
    await queueMessage(hook.url);
    const worker = await startWorker();
    await hook.waitFor(1);

    let closed = false;
    const closing = worker.close().then(() => {
      closed = true;
    });
    workers.splice(workers.indexOf(worker), 1);
    await sleep(300);
    expect(closed).toBe(false);

    hook.releaseAll();
    await closing;

    const { rows } = await deliveries();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('succeeded');
    expect(rows[0].lease_token).toBeNull();
  });

  it('the worker refuses to start as a role that bypasses row-level security', async () => {
    const previous = process.env.WORKER_DATABASE_URL;
    process.env.WORKER_DATABASE_URL = db.url;
    try {
      await expect(
        Test.createTestingModule({ imports: [WorkerModule] })
          .overrideProvider(WEBHOOK_SECRET_KEY)
          .useValue(TEST_WEBHOOK_KEY)
          .compile(),
      ).rejects.toThrow(/WORKER_DATABASE_URL/);
    } finally {
      if (previous === undefined) delete process.env.WORKER_DATABASE_URL;
      else process.env.WORKER_DATABASE_URL = previous;
    }
  });
});
