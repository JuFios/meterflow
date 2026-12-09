import { Logger } from '@nestjs/common';
import { request } from 'http';
import { createServer, Socket } from 'net';
import { DEMO, seedDemo } from '../../src/seed';
import { WorkerMetrics } from '../../src/metrics';
import { readOutboxStats } from '../../src/outbox-stats';
import { WorkerMetricsServer } from '../../src/worker-metrics-server';
import { MAX_ATTEMPTS } from '../../src/webhook-dispatcher';
import { TestDispatcher, startDispatcher } from './support/dispatcher';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { Receiver, startReceiver } from './support/receiver';
import { TestDatabase, createTestDatabase } from './support/test-db';

function get(port: number, path: string): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function connects(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket: Socket = new Socket();
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    socket.connect(port, '127.0.0.1');
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe('worker metrics', () => {
  let db: TestDatabase;
  let api: TestApi;
  const receivers: Receiver[] = [];
  const dispatchers: TestDispatcher[] = [];

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const dispatcher of dispatchers.splice(0)) await dispatcher.close();
    for (const receiver of receivers.splice(0)) await receiver.close();
    await api?.close();
    await db?.drop();
  });

  async function addEndpoint(url: string): Promise<string> {
    const res = await api.request('POST', '/v1/webhooks', { key: DEMO_KEYS.acme, body: { url } });
    expect(res.status).toBe(201);
    return String((res.body as { id: string | number }).id);
  }

  const queueMessage = () =>
    db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}')`, [DEMO.acme]);

  it('counts attempts, durations and final outcomes', async () => {
    const good = await startReceiver([{ status: 200 }]);
    const bad = await startReceiver([{ status: 500 }]);
    receivers.push(good, bad);
    await addEndpoint(good.url);
    const badId = await addEndpoint(bad.url);
    await queueMessage();
    await db.pool.query('UPDATE webhook_deliveries SET attempts = $1 WHERE endpoint_id = $2', [MAX_ATTEMPTS - 1, badId]);
    const metrics = new WorkerMetrics();
    const dispatcher = await startDispatcher(db, { metrics });
    dispatchers.push(dispatcher);

    await dispatcher.runOnce();

    const text = await metrics.registry.metrics();
    expect(text).toContain('meterflow_webhook_attempts_total{result="ok"} 1');
    expect(text).toContain('meterflow_webhook_attempts_total{result="http_status"} 1');
    expect(text).toContain('meterflow_webhook_deliveries_total{outcome="succeeded"} 1');
    expect(text).toContain('meterflow_webhook_deliveries_total{outcome="dead"} 1');
    expect(text).toContain('meterflow_webhook_attempt_duration_seconds_count 2');
  });

  it('counts an attempt whose result could not be recorded', async () => {
    const good = await startReceiver([{ status: 200 }]);
    receivers.push(good);
    await addEndpoint(good.url);
    await queueMessage();
    // Recording fails after the receiver got the message, as during a database outage.
    await db.pool.query(`
      CREATE FUNCTION test_fail_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'recording unavailable'; END $$;
      CREATE TRIGGER test_fail_attempt BEFORE INSERT ON webhook_attempts FOR EACH ROW EXECUTE FUNCTION test_fail_attempt();
    `);
    const metrics = new WorkerMetrics();
    const dispatcher = await startDispatcher(db, { metrics });
    dispatchers.push(dispatcher);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await dispatcher.runOnce();

    expect(good.received).toHaveLength(1);
    const text = await metrics.registry.metrics();
    expect(text).toContain('meterflow_webhook_attempts_total{result="ok"} 1');
    expect(text).toContain('meterflow_webhook_attempt_duration_seconds_count 1');
    expect(text).not.toContain('meterflow_webhook_deliveries_total{outcome="succeeded"} 1');
  });

  it('reads outbox depth and dispatch lag from the database', async () => {
    await addEndpoint('http://127.0.0.1:9/hook');
    for (let i = 0; i < 3; i += 1) await queueMessage();
    await db.pool.query(
      `UPDATE webhook_deliveries SET next_attempt_at = now() - interval '60 seconds' WHERE status = 'pending'`,
    );
    await db.pool.query(
      `UPDATE webhook_deliveries SET status = 'dead', attempts = $1, last_error = 'timeout'
        WHERE id IN (SELECT id FROM webhook_deliveries ORDER BY id LIMIT 2)`,
      [MAX_ATTEMPTS],
    );

    const stats = await readOutboxStats(db.worker);

    expect(stats.pending).toBe(1);
    expect(stats.dead).toBe(2);
    expect(stats.lagSeconds).toBeGreaterThan(59);
    expect(stats.lagSeconds).toBeLessThan(120);
  });

  it('reports no lag while the only pending deliveries wait for their backoff or hold a lease', async () => {
    await addEndpoint('http://127.0.0.1:9/hook');
    await queueMessage();
    await queueMessage();
    await db.pool.query(
      `UPDATE webhook_deliveries SET next_attempt_at = now() - interval '60 seconds',
         lease_token = gen_random_uuid(), lease_expires_at = now() + interval '30 seconds'
       WHERE id = (SELECT min(id) FROM webhook_deliveries)`,
    );
    await db.pool.query(
      `UPDATE webhook_deliveries SET next_attempt_at = now() + interval '1 hour'
       WHERE id = (SELECT max(id) FROM webhook_deliveries)`,
    );

    const stats = await readOutboxStats(db.worker);

    expect(stats).toEqual({ pending: 2, dead: 0, lagSeconds: 0 });
  });

  it('serves /metrics on its own port and nothing else', async () => {
    const port = await freePort();
    const metrics = new WorkerMetrics();
    metrics.trackOutbox(() => readOutboxStats(db.worker));
    const server = new WorkerMetricsServer(metrics, { port });
    await server.onModuleInit();
    try {
      const ok = await get(port, '/metrics');
      expect(ok.status).toBe(200);
      expect(ok.type).toMatch(/^text\/plain/);
      expect(ok.body).toContain('meterflow_worker_process_');
      expect(ok.body).toContain('meterflow_outbox_depth');
      expect((await get(port, '/other')).status).toBe(404);
    } finally {
      await server.onModuleDestroy();
    }
    expect(await connects(port)).toBe(false);
  });

  it('fails to start when the port is taken', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '0.0.0.0', resolve));
    const port = (taken.address() as { port: number }).port;
    const server = new WorkerMetricsServer(new WorkerMetrics(), { port });
    try {
      await expect(server.onModuleInit()).rejects.toThrow(/WORKER_METRICS_PORT/);
    } finally {
      await server.onModuleDestroy();
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
  });
});
