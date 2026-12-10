import { Logger } from '@nestjs/common';
import * as net from 'net';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDispatcher, startDispatcher } from './support/dispatcher';
import { TestApi, logText, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { Receiver, ReceiverStep, startReceiver } from './support/receiver';
import { TestDatabase, createTestDatabase } from './support/test-db';

const MAX_ATTEMPTS = 15;

describe('webhook deliveries', () => {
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
    for (const receiver of receivers.splice(0)) await receiver.close();
    for (const dispatcher of dispatchers.splice(0)) await dispatcher.close();
    await api?.close();
    await db?.drop();
  });

  async function receiver(script?: ReceiverStep[]): Promise<Receiver> {
    const started = await startReceiver(script);
    receivers.push(started);
    return started;
  }

  async function dispatcher(opts?: Parameters<typeof startDispatcher>[1]): Promise<TestDispatcher> {
    const started = await startDispatcher(db, opts);
    dispatchers.push(started);
    return started;
  }

  async function addEndpoint(url: string): Promise<string> {
    const res = await api.request('POST', '/v1/webhooks', { key: DEMO_KEYS.acme, body: { url } });
    expect(res.status).toBe(201);
    return String(res.body.id);
  }

  const queueMessage = (n = 1) =>
    db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', $2)`, [
      DEMO.acme,
      JSON.stringify({ n }),
    ]);

  async function onlyDeliveryId(): Promise<string> {
    const { rows } = await db.pool.query<{ id: string }>('SELECT id FROM webhook_deliveries');
    expect(rows).toHaveLength(1);
    return String(rows[0].id);
  }

  const attemptsOf = (id: string) =>
    api.request('GET', `/v1/webhooks/deliveries/${id}/attempts`, { key: DEMO_KEYS.acme });

  // Runs the dispatcher until the only delivery has used all its attempts.
  async function failUntilDead(d: TestDispatcher): Promise<void> {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await d.runOnce();
      await d.makeRetriesDue();
    }
  }

  it('a delivery that keeps failing is dead after 15 attempts', async () => {
    const hook = await receiver([{ status: 500 }]);
    await addEndpoint(hook.url);
    await queueMessage();
    const d = await dispatcher();

    await failUntilDead(d);

    const delivery = await db.pool.query('SELECT status, attempts, last_error FROM webhook_deliveries');
    expect(delivery.rows).toEqual([{ status: 'dead', attempts: 15, last_error: 'http_status' }]);
    const logged = await db.pool.query('SELECT http_status, error FROM webhook_attempts');
    expect(logged.rows).toHaveLength(15);
    for (const row of logged.rows) expect(row).toEqual({ http_status: 500, error: 'http_status' });

    await d.makeRetriesDue();
    await d.runOnce();
    expect(hook.received).toHaveLength(15);
  });

  it('a manual retry sends a dead delivery again', async () => {
    const hook = await receiver([...Array.from({ length: 15 }, () => ({ status: 500 })), { status: 200 }]);
    await addEndpoint(hook.url);
    await queueMessage();
    const d = await dispatcher();
    await failUntilDead(d);
    const id = await onlyDeliveryId();

    const retry = await api.request('POST', `/v1/webhooks/deliveries/${id}/retry`, { key: DEMO_KEYS.acme });

    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ id, status: 'pending', nextAttemptAt: expect.any(String) });
    await d.runOnce();
    const delivery = await db.pool.query('SELECT status, attempts FROM webhook_deliveries');
    expect(delivery.rows).toEqual([{ status: 'succeeded', attempts: 1 }]);
    const attempts = await attemptsOf(id);
    expect(attempts.status).toBe(200);
    expect(attempts.body).toHaveLength(16);
    const times = attempts.body.map((a: { startedAt: string }) => Date.parse(a.startedAt));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(attempts.body[15]).toMatchObject({ httpStatus: 200, error: null });
    expect(attempts.body[0]).toMatchObject({ httpStatus: 500, error: 'http_status' });
  });

  it('a retried delivery no longer shows the error of its last attempt', async () => {
    const hook = await receiver([{ status: 503 }]);
    await addEndpoint(hook.url);
    await queueMessage();
    const d = await dispatcher();
    await failUntilDead(d);
    const id = await onlyDeliveryId();

    await api.request('POST', `/v1/webhooks/deliveries/${id}/retry`, { key: DEMO_KEYS.acme });

    const list = await api.request('GET', '/v1/webhooks/deliveries', { key: DEMO_KEYS.acme });
    expect(list.body[0]).toMatchObject({ id, status: 'pending', attempts: 0, lastError: null, httpStatus: null });
  });

  // A status line carries any three digits; one outside 100-599 must still be logged and wait for the backoff.
  it('an answer whose status is not an HTTP status is a logged failure with a backoff', async () => {
    const server = net.createServer((socket) => {
      socket.once('data', () => socket.end('HTTP/1.1 999 Odd\r\ncontent-length: 0\r\n\r\n'));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await addEndpoint(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/hook`);
      await queueMessage();
      const d = await dispatcher();

      await d.runOnce();

      const logged = await db.pool.query('SELECT http_status, error FROM webhook_attempts');
      expect(logged.rows).toEqual([{ http_status: null, error: 'invalid_response' }]);
      const delivery = await db.pool.query(
        `SELECT status, last_error, lease_token, next_attempt_at > now() AS backed_off FROM webhook_deliveries`,
      );
      expect(delivery.rows).toEqual([
        { status: 'pending', last_error: 'invalid_response', lease_token: null, backed_off: true },
      ]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("an attempt's start is taken from the database clock, not the worker's", async () => {
    const hook = await receiver([{ status: 200 }]);
    await addEndpoint(hook.url);
    await queueMessage();
    const d = await dispatcher();
    // The worker's clock runs a day ahead; only Date is faked, timers stay real.
    jest.useFakeTimers({
      now: Date.now() + 86_400_000,
      advanceTimers: true,
      doNotFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
        'nextTick',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
    });
    try {
      await d.runOnce();
    } finally {
      jest.useRealTimers();
    }

    const { rows } = await db.pool.query<{ skew: number }>(
      'SELECT abs(extract(epoch FROM now() - started_at))::float AS skew FROM webhook_attempts',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].skew).toBeLessThan(60);
  });

  it('retry of a pending or a succeeded delivery is 409', async () => {
    const hook = await receiver([{ status: 500 }, { status: 200 }]);
    await addEndpoint(hook.url);
    await queueMessage();
    const d = await dispatcher();
    const id = await onlyDeliveryId();

    const pending = await api.request('POST', `/v1/webhooks/deliveries/${id}/retry`, { key: DEMO_KEYS.acme });
    expect(pending.status).toBe(409);
    expect((await db.pool.query('SELECT status FROM webhook_deliveries')).rows).toEqual([{ status: 'pending' }]);

    await d.runOnce();
    await d.makeRetriesDue();
    await d.runOnce();
    expect((await db.pool.query('SELECT status FROM webhook_deliveries')).rows).toEqual([{ status: 'succeeded' }]);

    const succeeded = await api.request('POST', `/v1/webhooks/deliveries/${id}/retry`, { key: DEMO_KEYS.acme });
    expect(succeeded.status).toBe(409);
    expect((await db.pool.query('SELECT status FROM webhook_deliveries')).rows).toEqual([{ status: 'succeeded' }]);
  });

  it('a dispatcher that died on the last attempt does not send again', async () => {
    const hook = await receiver();
    await addEndpoint(hook.url);
    await queueMessage();
    await db.pool.query(
      `UPDATE webhook_deliveries
          SET attempts = 15, lease_token = gen_random_uuid(), lease_expires_at = now() - interval '1 second'`,
    );
    const d = await dispatcher();

    await d.runOnce();

    expect((await db.pool.query('SELECT status, attempts FROM webhook_deliveries')).rows).toEqual([
      { status: 'dead', attempts: 15 },
    ]);
    expect(hook.received).toHaveLength(0);
  });

  describe('the deliveries list', () => {
    const list = (query = '') => api.request('GET', `/v1/webhooks/deliveries${query}`, { key: DEMO_KEYS.acme });

    it('lists deliveries newest first and pages with before', async () => {
      const hook = await receiver();
      await addEndpoint(hook.url);
      for (let n = 1; n <= 3; n++) await queueMessage(n);
      const ids = (await db.pool.query<{ id: string }>('SELECT id FROM webhook_deliveries ORDER BY id DESC')).rows.map(
        (r) => String(r.id),
      );

      const first = await list('?limit=2');
      expect(first.status).toBe(200);
      expect(first.body.map((x: { id: string }) => x.id)).toEqual([ids[0], ids[1]]);
      expect(first.body[0]).toMatchObject({
        endpointId: expect.any(String),
        webhookId: expect.any(String),
        type: 'invoice.issued',
        status: 'pending',
        attempts: 0,
        lastError: null,
        httpStatus: null,
        deliveredAt: null,
      });

      const second = await list(`?limit=2&before=${ids[1]}`);
      expect(second.status).toBe(200);
      expect(second.body.map((x: { id: string }) => x.id)).toEqual([ids[2]]);
    });

    it('filters by status and by endpoint', async () => {
      const healthy = await receiver([{ status: 200 }]);
      const failing = await receiver([{ status: 500 }]);
      const healthyId = await addEndpoint(healthy.url);
      const failingId = await addEndpoint(failing.url);
      await queueMessage();
      const d = await dispatcher();
      await d.runOnce();

      const succeeded = await list('?status=succeeded');
      expect(succeeded.body).toHaveLength(1);
      expect(succeeded.body[0]).toMatchObject({ endpointId: healthyId, status: 'succeeded', httpStatus: 200 });

      const pending = await list('?status=pending');
      expect(pending.body).toHaveLength(1);
      expect(pending.body[0]).toMatchObject({ endpointId: failingId, status: 'pending', lastError: 'http_status' });

      const byEndpoint = await list(`?endpointId=${failingId}`);
      expect(byEndpoint.body.map((x: { endpointId: string }) => x.endpointId)).toEqual([failingId]);
      expect((await list('?status=dead')).body).toEqual([]);
    });

    it.each(['?status=bogus', '?limit=0', '?limit=101', '?before=abc', '?endpointId=abc', '?limit=1.5'])(
      'refuses %s with 400',
      async (query) => {
        expect((await list(query)).status).toBe(400);
      },
    );

    it('answers 404 for attempts and retry of an unknown or malformed id', async () => {
      for (const id of ['999999', 'abc', '0']) {
        expect((await attemptsOf(id)).status).toBe(404);
        const retry = await api.request('POST', `/v1/webhooks/deliveries/${id}/retry`, { key: DEMO_KEYS.acme });
        expect(retry.status).toBe(404);
      }
    });
  });

  it("never shows the endpoint URL's query in errors, logs or the deliveries API", async () => {
    const closed = await startReceiver();
    const url = `http://127.0.0.1:${closed.port}/hook?token=abc123`;
    await closed.close();
    await addEndpoint(url);
    await queueMessage();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const d = await dispatcher();

    await d.runOnce();

    const id = await onlyDeliveryId();
    const list = await api.request('GET', '/v1/webhooks/deliveries', { key: DEMO_KEYS.acme });
    const attempts = await attemptsOf(id);
    expect(list.body[0]).toMatchObject({ status: 'pending', lastError: 'connection_failed' });
    expect(attempts.body).toHaveLength(1);
    expect(list.text).not.toContain('abc123');
    expect(attempts.text).not.toContain('abc123');
    const lines = [...warn.mock.calls, ...error.mock.calls].map((c) => c.map(logText).join(' '));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toContain('abc123');
    const stored = await db.pool.query(
      `SELECT last_error AS text FROM webhook_deliveries UNION ALL SELECT error FROM webhook_attempts`,
    );
    expect(stored.rows).toHaveLength(2);
    expect(JSON.stringify(stored.rows)).not.toContain('abc123');
  });

  it('an attempt is logged even when the lease was lost', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const hook = await receiver([{ hold: true, status: 500 }, { status: 200 }]);
    await addEndpoint(hook.url);
    await queueMessage();
    const first = await dispatcher();
    const second = await dispatcher();

    const stalled = first.runOnce();
    await hook.waitFor(1);
    await db.pool.query("UPDATE webhook_deliveries SET lease_expires_at = now() - interval '1 second'");
    await second.runOnce();
    hook.releaseAll();
    await stalled;

    const logged = await db.pool.query('SELECT http_status FROM webhook_attempts ORDER BY id');
    expect(logged.rows.map((r) => r.http_status).sort()).toEqual([200, 500]);
    expect((await db.pool.query('SELECT status FROM webhook_deliveries')).rows).toEqual([{ status: 'succeeded' }]);
  });
});
