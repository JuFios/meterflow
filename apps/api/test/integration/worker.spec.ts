import { TestingModule, Test } from '@nestjs/testing';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { forwardRef } from '@nestjs/common';
import { AppModule } from '../../src/app.module';
import { Pool } from 'pg';
import { MONTH_CLOSE_CONFIG, WEBHOOK_DELIVERY_CONFIG, WEBHOOK_SECRET_KEY, WORKER_METRICS_CONFIG } from '../../src/config';
import { Db } from '../../src/db';
import { MonthCloser } from '../../src/month-close';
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

/**
 * Every provider class or token a module and the modules it imports declare: class modules, dynamic modules
 * (`{ module, providers }`) and `forwardRef` imports. A provider given as `{ provide, useClass }` counts as both.
 * An asynchronous import (a Promise) cannot be walked here and fails the walk.
 */
function providersOf(module: unknown, seen = new Set<unknown>()): unknown[] {
  if (module === undefined || module === null || seen.has(module)) return [];
  seen.add(module);
  if (module instanceof Promise) throw new Error('an asynchronous module import cannot be checked');
  type DynamicModule = { module?: unknown; providers?: unknown[]; imports?: unknown[]; forwardRef?: () => unknown };
  const dynamic: DynamicModule = typeof module === 'object' ? (module as DynamicModule) : {};
  if (dynamic.forwardRef) return providersOf(dynamic.forwardRef(), seen);
  const target = typeof module === 'function' ? module : dynamic.module;
  const metadata = (key: string) => (target ? ((Reflect.getMetadata(key, target as object) ?? []) as unknown[]) : []);
  const providers = [...metadata(MODULE_METADATA.PROVIDERS), ...(dynamic.providers ?? [])];
  const imports = [...metadata(MODULE_METADATA.IMPORTS), ...(dynamic.imports ?? [])];
  const own = providers.flatMap((p) =>
    typeof p === 'function' ? [p] : [(p as { provide?: unknown }).provide, (p as { useClass?: unknown }).useClass],
  );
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

  interface WorkerOptions {
    metricsPort?: number;
    monthClose?: { startDelayMs: number; intervalMs: number; delayMinutes: number };
  }

  /** The worker module on the test database, compiled but not started. */
  async function compileWorker(options: WorkerOptions = {}): Promise<TestingModule> {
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
      .overrideProvider(Db)
      .useValue(
        new Db(
          new Pool({
            connectionString: roleUrl(db.name, 'app'),
            options: `-c TimeZone=${processTimeZone()}`,
            max: 5,
          }),
        ),
      )
      .overrideProvider(MONTH_CLOSE_CONFIG)
      .useValue(options.monthClose ?? { startDelayMs: 3_600_000, intervalMs: 3_600_000, delayMinutes: 60 })
      .overrideProvider(WEBHOOK_SECRET_KEY)
      .useValue(TEST_WEBHOOK_KEY)
      .overrideProvider(WEBHOOK_DELIVERY_CONFIG)
      .useValue({ pollIntervalMs: 100, timeoutMs: 5000, batchSize: 20, endpointConcurrency: 5 })
      .overrideProvider(WEBHOOK_DESTINATION_POLICY)
      .useValue({ allowHttp: true, allowPrivateAddresses: true })
      .overrideProvider(WORKER_METRICS_CONFIG)
      .useValue({ port: options.metricsPort ?? 0 })
      .compile();
    workers.push(worker);
    return worker;
  }

  async function startWorker(): Promise<TestingModule> {
    const worker = await compileWorker();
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
    // The walk itself finds a provider registered through a dynamic module, a forward reference or a token.
    expect(providersOf({ imports: [{ module: class Dynamic {}, providers: [WebhookDispatcher] }] })).toContain(
      WebhookDispatcher,
    );
    expect(providersOf({ imports: [forwardRef(() => WorkerModule)] })).toContain(WebhookDispatcher);
    expect(providersOf({ providers: [{ provide: 'dispatcher', useClass: WebhookDispatcher }] })).toContain(
      WebhookDispatcher,
    );
    expect(() => providersOf({ imports: [Promise.resolve(WorkerModule)] })).toThrow('asynchronous module import');
    const apiProviders = providersOf(AppModule);
    expect(apiProviders).not.toContain(WebhookDispatcher);
    expect(apiProviders).not.toContain(MonthCloser);
    expect(providersOf(WorkerModule)).toEqual(expect.arrayContaining([WebhookDispatcher, MonthCloser]));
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

  it('a worker that fails to start sends nothing and closes no month', async () => {
    const hook = await receiver();
    await queueMessage(hook.url);
    const cleanups: (() => Promise<void>)[] = [];
    // The metrics port is taken, so the start fails after the other providers were set up.
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '0.0.0.0', resolve));
    try {
      const worker = await compileWorker({
        metricsPort: (taken.address() as AddressInfo).port,
        monthClose: { startDelayMs: 10, intervalMs: 3_600_000, delayMinutes: 0 },
      });
      // Nest's close() rethrows a failed start without closing anything, so the pools are closed here; registered
      // before the assertion, so a start that fails for another reason still cleans up.
      workers.splice(workers.indexOf(worker), 1);
      cleanups.push(() => worker.get(WorkerDb).close(), () => worker.get(Db).close());
      await expect(worker.init()).rejects.toThrow(/WORKER_METRICS_PORT/);

      // Several dispatch intervals (100 ms here) and well past the month close's start delay.
      await sleep(1000);

      expect(hook.received).toHaveLength(0);
      const { rows } = await deliveries();
      expect(rows).toEqual([expect.objectContaining({ status: 'pending', attempts: 0 })]);
      const closes = await db.pool.query('SELECT 1 FROM billing_closes');
      expect(closes.rows).toHaveLength(0);
    } finally {
      await new Promise((resolve) => taken.close(resolve));
      for (const cleanup of cleanups.splice(0)) await cleanup();
    }
  });

  it('the worker refuses to start as a role that bypasses row-level security', async () => {
    const previous = process.env.WORKER_DATABASE_URL;
    process.env.WORKER_DATABASE_URL = db.url;
    const appDb = new Db(new Pool({ connectionString: roleUrl(db.name, 'app'), max: 1 }));
    try {
      await expect(
        Test.createTestingModule({ imports: [WorkerModule] })
          .overrideProvider(Db)
          .useValue(appDb)
          .overrideProvider(WEBHOOK_SECRET_KEY)
          .useValue(TEST_WEBHOOK_KEY)
          .compile(),
      ).rejects.toThrow(/WORKER_DATABASE_URL/);
    } finally {
      await appDb.close();
      if (previous === undefined) delete process.env.WORKER_DATABASE_URL;
      else process.env.WORKER_DATABASE_URL = previous;
    }
  });
});
