import { Logger } from '@nestjs/common';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDispatcher, startDispatcher } from './support/dispatcher';
import { TestApi, logText, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { Receiver, ReceiverStep, startReceiver } from './support/receiver';
import { TestDatabase, createTestDatabase } from './support/test-db';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('webhook delivery', () => {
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

  async function addEndpoint(url: string): Promise<void> {
    const res = await api.request('POST', '/v1/webhooks', { key: DEMO_KEYS.acme, body: { url } });
    expect(res.status).toBe(201);
  }

  // A message as the billing code writes it: one outbox row in the tenant's queue.
  const queueMessage = (n = 1) =>
    db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', $2)`, [
      DEMO.acme,
      JSON.stringify({ n }),
    ]);

  describe('when the receiver fails', () => {
    it('keeps a message the receiver refused and delivers it on a later attempt', async () => {
      const hook = await receiver([{ status: 500 }, { status: 200 }]);
      await addEndpoint(hook.url);
      await queueMessage();
      const d = await dispatcher();

      await d.runOnce();
      await d.makeRetriesDue();
      await d.runOnce();

      expect(hook.received).toHaveLength(2);
      expect(hook.received[1].body).toBe(hook.received[0].body);

      // Accepted once: nothing more is sent.
      await d.makeRetriesDue();
      await d.runOnce();
      expect(hook.received).toHaveLength(2);
    });

    it('keeps a message when the receiver cannot be reached', async () => {
      const hook = await receiver([{ destroy: true }, { status: 200 }]);
      await addEndpoint(hook.url);
      await queueMessage();
      const d = await dispatcher();

      await d.runOnce();
      await d.makeRetriesDue();
      await d.runOnce();

      expect(hook.received).toHaveLength(2);
      expect(hook.received[1].body).toBe(hook.received[0].body);

      await d.makeRetriesDue();
      await d.runOnce();
      expect(hook.received).toHaveLength(2);
    });

    it('a failing endpoint does not make another endpoint receive the message again', async () => {
      const failing = await receiver([{ status: 500 }, { status: 200 }]);
      const healthy = await receiver([{ status: 200 }]);
      await addEndpoint(failing.url);
      await addEndpoint(healthy.url);
      await queueMessage();
      const d = await dispatcher();

      await d.runOnce();
      await d.makeRetriesDue();
      await d.runOnce();

      expect(failing.received).toHaveLength(2);
      expect(healthy.received).toHaveLength(1);
    });
  });

  describe('deliveries', () => {
    const insertMessage = `INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}')`;

    it("creates one delivery per endpoint in the message's transaction", async () => {
      const hook = await receiver();
      await addEndpoint(hook.url);
      await addEndpoint(hook.url);
      const globex = await api.request('POST', '/v1/webhooks', { key: DEMO_KEYS.globex, body: { url: hook.url } });
      expect(globex.status).toBe(201);

      await expect(
        db.app.withTenant(DEMO.acme, async (q) => {
          await q.query(insertMessage, [DEMO.acme]);
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      expect((await db.pool.query('SELECT 1 FROM webhook_deliveries')).rowCount).toBe(0);

      await db.app.withTenant(DEMO.acme, async (q) => {
        await q.query(insertMessage, [DEMO.acme]);
      });
      const { rows } = await db.pool.query(
        `SELECT d.tenant_id, d.status, d.attempts, e.tenant_id AS endpoint_tenant
           FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id`,
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toEqual({ tenant_id: DEMO.acme, status: 'pending', attempts: 0, endpoint_tenant: DEMO.acme });
      }
    });

    it('an endpoint created after a message does not receive it', async () => {
      const hook = await receiver();
      await queueMessage();
      await addEndpoint(hook.url);
      const d = await dispatcher();

      await d.runOnce();

      expect(hook.received).toHaveLength(0);
      expect((await db.pool.query('SELECT 1 FROM webhook_deliveries')).rowCount).toBe(0);
    });

    it('a delivery is succeeded only after a 2xx', async () => {
      const hook = await receiver([{ status: 200 }]);
      await addEndpoint(hook.url);
      await queueMessage();
      const d = await dispatcher();

      await d.runOnce();

      const { rows } = await db.pool.query(
        'SELECT status, delivered_at IS NOT NULL AS delivered, attempts, http_status, last_error FROM webhook_deliveries',
      );
      expect(rows).toEqual([{ status: 'succeeded', delivered: true, attempts: 1, http_status: 200, last_error: null }]);
    });

    it('a refused delivery is scheduled with backoff', async () => {
      const hook = await receiver([{ status: 500 }]);
      await addEndpoint(hook.url);
      await queueMessage();
      const d = await dispatcher();

      await d.runOnce();

      const { rows } = await db.pool.query<{
        status: string;
        attempts: number;
        last_error: string;
        http_status: number;
        wait: number;
      }>(
        `SELECT status, attempts, last_error, http_status, extract(epoch FROM next_attempt_at - now())::float8 AS wait
           FROM webhook_deliveries`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'pending', attempts: 1, last_error: 'http_status', http_status: 500 });
      expect(rows[0].wait).toBeGreaterThan(28);
      expect(rows[0].wait).toBeLessThanOrEqual(60);
    });
  });

  describe('competing dispatchers', () => {
    it('a dispatch that overlaps a slow one does not send a message again', async () => {
      // The receiver keeps the first request open, so the first pass is still sending when the second one starts,
      // as with a slow receiver and the next timer tick, or a second dispatcher.
      const hook = await receiver([{ hold: true }, { status: 200 }]);
      await addEndpoint(hook.url);
      await queueMessage(1);
      await queueMessage(2);
      const first = await dispatcher();
      const second = await dispatcher();

      const slow = first.runOnce();
      await hook.waitFor(1);
      await second.runOnce();
      hook.releaseAll();
      await slow;

      expect(hook.received).toHaveLength(2);
      expect(hook.received[0].body).not.toBe(hook.received[1].body);
    });

    it('three dispatchers deliver each message to each endpoint exactly once', async () => {
      const script = Array.from({ length: 40 }, (_, i) => ({ delayMs: (i * 7) % 50 }));
      const hooks = [await receiver(script), await receiver(script)];
      for (const hook of hooks) await addEndpoint(hook.url);
      for (let n = 1; n <= 40; n++) await queueMessage(n);
      const dispatchers3 = [
        await dispatcher({ batchSize: 5 }),
        await dispatcher({ batchSize: 5 }),
        await dispatcher({ batchSize: 5 }),
      ];

      const drain = async (d: TestDispatcher): Promise<void> => {
        for (let i = 0; i < 100; i++) {
          await d.runOnce();
          const { rowCount } = await db.pool.query("SELECT 1 FROM webhook_deliveries WHERE status = 'pending'");
          if (rowCount === 0) return;
          // Deliveries another dispatcher is sending stay pending; give it time instead of spinning.
          await sleep(20);
        }
        throw new Error('deliveries are still pending after 100 passes');
      };
      await Promise.all(dispatchers3.map(drain));

      for (const hook of hooks) {
        expect(hook.received).toHaveLength(40);
        const ids = hook.received.map((r) => (JSON.parse(r.body) as { id: string }).id);
        expect(new Set(ids).size).toBe(40);
      }
      const { rows } = await db.pool.query<{ status: string; attempts: number; n: string }>(
        'SELECT status, attempts, count(*) AS n FROM webhook_deliveries GROUP BY status, attempts',
      );
      expect(rows).toEqual([{ status: 'succeeded', attempts: 1, n: '80' }]);
    });

    it('a claimed delivery is not claimed again while its lease is valid', async () => {
      const hook = await receiver([{ hold: true }]);
      await addEndpoint(hook.url);
      await queueMessage();
      const first = await dispatcher();
      const second = await dispatcher();

      const slow = first.runOnce();
      await hook.waitFor(1);
      await second.runOnce();

      expect(hook.received).toHaveLength(1);
      const { rows } = await db.pool.query<{ attempts: number; lease_token: string | null; left: number }>(
        `SELECT attempts, lease_token, extract(epoch FROM lease_expires_at - now())::float8 AS left
           FROM webhook_deliveries`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].attempts).toBe(1);
      expect(rows[0].lease_token).not.toBeNull();
      expect(rows[0].left).toBeGreaterThan(50);
      expect(rows[0].left).toBeLessThan(61);

      hook.releaseAll();
      await slow;
      const done = await db.pool.query('SELECT status FROM webhook_deliveries');
      expect(done.rows).toEqual([{ status: 'succeeded' }]);
    });

    it('a dispatcher whose lease expired cannot overwrite the newer result', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const hook = await receiver([{ hold: true, status: 500 }, { status: 200 }]);
        await addEndpoint(hook.url);
        await queueMessage();
        const first = await dispatcher();
        const second = await dispatcher();

        const stalled = first.runOnce();
        await hook.waitFor(1);
        await db.pool.query("UPDATE webhook_deliveries SET lease_expires_at = now() - interval '1 second'");
        await second.runOnce();

        const newer = await db.pool.query('SELECT status, http_status FROM webhook_deliveries');
        expect(newer.rows).toEqual([{ status: 'succeeded', http_status: 200 }]);

        hook.releaseAll();
        await stalled;

        const { rows } = await db.pool.query(
          'SELECT status, http_status, last_error, attempts FROM webhook_deliveries',
        );
        expect(rows).toEqual([{ status: 'succeeded', http_status: 200, last_error: null, attempts: 2 }]);
        expect(hook.received).toHaveLength(2);
        expect(hook.received[1].body).toBe(hook.received[0].body);
        expect(warn.mock.calls.some((call) => logText(call[0]).includes('lease expired'))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it('gives up on a receiver that does not answer within the deadline', async () => {
      const hook = await receiver([{ hold: true }]);
      await addEndpoint(hook.url);
      await queueMessage();
      const d = await dispatcher({ timeoutMs: 500 });

      const pass = d.runOnce().then(() => 'finished');
      const outcome = await Promise.race([pass, sleep(3000).then(() => 'still waiting')]);
      await pass;

      expect(outcome).toBe('finished');
      const { rows } = await db.pool.query('SELECT status, attempts, last_error, http_status FROM webhook_deliveries');
      expect(rows).toEqual([{ status: 'pending', attempts: 1, last_error: 'timeout', http_status: null }]);
    });

    it('does not wait for the body of an answer', async () => {
      const hook = await receiver([{ trickle: true }]);
      await addEndpoint(hook.url);
      await queueMessage();
      const d = await dispatcher({ timeoutMs: 1000 });

      const started = Date.now();
      await d.runOnce();
      const elapsed = Date.now() - started;

      expect(elapsed).toBeLessThan(2000);
      const { rows } = await db.pool.query('SELECT status FROM webhook_deliveries');
      expect(rows).toEqual([{ status: 'succeeded' }]);
    });

    it('accepts a large answer without storing it', async () => {
      const hook = await receiver([{ bodyBytes: 5_000_000 }]);
      await addEndpoint(hook.url);
      await queueMessage();
      const d = await dispatcher();

      await d.runOnce();

      const { rows } = await db.pool.query<{ status: string; last_error: string | null; size: number }>(
        "SELECT status, last_error, octet_length(coalesce(last_error, '')) AS size FROM webhook_deliveries",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('succeeded');
      expect(rows[0].last_error).toBeNull();
      expect(rows[0].size).toBeLessThan(1024);
    });
  });
});
