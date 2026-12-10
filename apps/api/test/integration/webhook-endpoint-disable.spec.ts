import { DEMO, seedDemo } from '../../src/seed';
import { DeliveryMetrics } from '../../src/metrics';
import { MAX_ENDPOINTS_PER_TENANT } from '../../src/webhooks.service';
import { TestDispatcher, startDispatcher } from './support/dispatcher';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { Receiver, ReceiverStep, startReceiver } from './support/receiver';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('disabling a webhook endpoint', () => {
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

  const addEndpoint = async (url = 'https://hooks.example.com/a', key = DEMO_KEYS.acme): Promise<string> => {
    const res = await api.request('POST', '/v1/webhooks', { key, body: { url } });
    expect(res.status).toBe(201);
    return String(res.body.id);
  };

  const disable = (id: string, key = DEMO_KEYS.acme) => api.request('POST', `/v1/webhooks/${id}/disable`, { key });

  const queueMessage = () =>
    db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}')`, [DEMO.acme]);

  const deliveriesOf = async (endpointId: string) =>
    (
      await db.pool.query<{
        id: string;
        status: string;
        lease_token: string | null;
        lease_expires_at: Date | null;
      }>(
        'SELECT id, status, lease_token, lease_expires_at FROM webhook_deliveries WHERE endpoint_id = $1 ORDER BY id',
        [endpointId],
      )
    ).rows;

  const storeEndpoints = (tenantId: string, n: number) =>
    db.pool.query(
      `INSERT INTO webhook_endpoints (tenant_id, url)
       SELECT $1, 'https://hooks.example.com/stored/' || i FROM generate_series(1, $2::int) AS i`,
      [tenantId, n],
    );

  describe('the API', () => {
    it('cancels the pending deliveries of the endpoint and leaves every other delivery alone', async () => {
      const target = await addEndpoint('https://hooks.example.com/target');
      const other = await addEndpoint('https://hooks.example.com/other');
      await queueMessage();
      await queueMessage();
      await queueMessage();
      await queueMessage();
      const targetRows = await deliveriesOf(target);
      expect(targetRows).toHaveLength(4);
      await db.pool.query(`UPDATE webhook_deliveries SET status = 'dead' WHERE id = $1`, [targetRows[0].id]);
      await db.pool.query(
        `UPDATE webhook_deliveries SET status = 'succeeded', delivered_at = now() WHERE id = $1`,
        [targetRows[1].id],
      );
      // A delivery being sent holds a lease; it is cancelled too, and the lease goes.
      await db.pool.query(
        `UPDATE webhook_deliveries
            SET lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 minute'
          WHERE id = $1`,
        [targetRows[2].id],
      );

      const res = await disable(target);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: target, disabledAt: expect.any(String), cancelledDeliveries: 2 });
      expect(Number.isNaN(Date.parse(res.body.disabledAt))).toBe(false);
      const after = await deliveriesOf(target);
      expect(after.map((d) => d.status)).toEqual(['dead', 'succeeded', 'cancelled', 'cancelled']);
      for (const d of after) {
        expect(d.lease_token).toBeNull();
        expect(d.lease_expires_at).toBeNull();
      }
      expect((await deliveriesOf(other)).map((d) => d.status)).toEqual(['pending', 'pending', 'pending', 'pending']);
    });

    it('expires every secret of the endpoint, including the previous one of a rotation', async () => {
      const target = await addEndpoint();
      const other = await addEndpoint();
      const rotated = await api.request('POST', `/v1/webhooks/${target}/rotate-secret`, { key: DEMO_KEYS.acme });
      expect(rotated.status).toBe(200);

      expect((await disable(target)).status).toBe(200);

      const secrets = await db.pool.query<{ endpoint_id: string; valid: boolean }>(
        'SELECT endpoint_id, (expires_at IS NULL OR expires_at > now()) AS valid FROM webhook_secrets',
      );
      expect(secrets.rows.filter((s) => String(s.endpoint_id) === target)).toHaveLength(2);
      for (const s of secrets.rows) expect(s.valid).toBe(String(s.endpoint_id) === other);
    });

    it('answers the same time and no cancellations when disabled again', async () => {
      const id = await addEndpoint();
      await queueMessage();
      const first = await disable(id);
      expect(first.body.cancelledDeliveries).toBe(1);

      const second = await disable(id);

      expect(second.status).toBe(200);
      expect(second.body).toEqual({ id, disabledAt: first.body.disabledAt, cancelledDeliveries: 0 });
    });

    it('lists the endpoint with disabled_at, ordered by id', async () => {
      const first = await addEndpoint('https://hooks.example.com/1');
      const second = await addEndpoint('https://hooks.example.com/2');
      const third = await addEndpoint('https://hooks.example.com/3');
      const res = await disable(second);

      const list = await api.request('GET', '/v1/webhooks', { key: DEMO_KEYS.acme });

      expect(list.status).toBe(200);
      expect(list.body.map((e: { id: unknown }) => String(e.id))).toEqual([first, second, third]);
      expect(list.body.map((e: { disabled_at: unknown }) => e.disabled_at)).toEqual([null, res.body.disabledAt, null]);
    });

    it('answers 404 for an unknown or malformed id', async () => {
      expect((await disable('999999')).status).toBe(404);
      expect((await disable('abc')).status).toBe(404);
    });

    it('refuses to rotate the secret of a disabled endpoint', async () => {
      const id = await addEndpoint();
      await disable(id);

      const res = await api.request('POST', `/v1/webhooks/${id}/rotate-secret`, { key: DEMO_KEYS.acme });

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('endpoint is disabled');
      const { rows } = await db.pool.query('SELECT 1 FROM webhook_secrets WHERE endpoint_id = $1', [id]);
      expect(rows).toHaveLength(1);
    });

    it('does not retry a dead delivery of a disabled endpoint, nor a cancelled one', async () => {
      const id = await addEndpoint();
      await queueMessage();
      await queueMessage();
      const [dead, cancelled] = await deliveriesOf(id);
      await db.pool.query(`UPDATE webhook_deliveries SET status = 'dead' WHERE id = $1`, [dead.id]);
      await disable(id);
      // The disable cancelled only the pending one; the dead one stays dead.
      expect((await deliveriesOf(id)).map((d) => d.status)).toEqual(['dead', 'cancelled']);

      const retryDead = await api.request('POST', `/v1/webhooks/deliveries/${dead.id}/retry`, { key: DEMO_KEYS.acme });
      const retryCancelled = await api.request('POST', `/v1/webhooks/deliveries/${cancelled.id}/retry`, {
        key: DEMO_KEYS.acme,
      });

      expect(retryDead.status).toBe(409);
      expect(retryDead.body.message).toBe('endpoint is disabled');
      expect(retryCancelled.status).toBe(409);
      expect(retryCancelled.body.message).toBe('only a dead delivery can be retried');
      expect((await deliveriesOf(id)).map((d) => d.status)).toEqual(['dead', 'cancelled']);
    });

    it('does not retry a dead delivery while its endpoint is being disabled', async () => {
      const id = await addEndpoint();
      await queueMessage();
      const [dead] = await deliveriesOf(id);
      await db.pool.query(`UPDATE webhook_deliveries SET status = 'dead' WHERE id = $1`, [dead.id]);

      // A disable in flight: it holds the endpoint's lock and has set disabled_at, but has not committed yet.
      const disabling = await db.pool.connect();
      try {
        await disabling.query('BEGIN');
        await disabling.query(
          `SELECT pg_advisory_xact_lock(hashtextextended('webhook_endpoints/' || $1 || '/' || $2, 0))`,
          [DEMO.acme, id],
        );
        await disabling.query('UPDATE webhook_endpoints SET disabled_at = now() WHERE id = $1', [id]);
        const retry = api.request('POST', `/v1/webhooks/deliveries/${dead.id}/retry`, { key: DEMO_KEYS.acme });
        await new Promise((resolve) => setTimeout(resolve, 300));
        await disabling.query('COMMIT');

        const res = await retry;
        expect(res.status).toBe(409);
        expect(res.body.message).toBe('endpoint is disabled');
        expect((await deliveriesOf(id)).map((d) => d.status)).toEqual(['dead']);
      } finally {
        disabling.release();
      }
    });

    it('still retries a dead delivery of an enabled endpoint', async () => {
      const id = await addEndpoint();
      await queueMessage();
      const [dead] = await deliveriesOf(id);
      await db.pool.query(`UPDATE webhook_deliveries SET status = 'dead' WHERE id = $1`, [dead.id]);

      const res = await api.request('POST', `/v1/webhooks/deliveries/${dead.id}/retry`, { key: DEMO_KEYS.acme });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('pending');
    });

    it('lists exactly the cancelled deliveries for status=cancelled', async () => {
      const target = await addEndpoint();
      const other = await addEndpoint();
      await queueMessage();
      await queueMessage();
      const [dead] = await deliveriesOf(target);
      await db.pool.query(`UPDATE webhook_deliveries SET status = 'dead' WHERE id = $1`, [dead.id]);
      await disable(target);
      const expected = (await deliveriesOf(target)).filter((d) => d.status === 'cancelled').map((d) => d.id);
      expect(expected).toHaveLength(1);

      const res = await api.request('GET', '/v1/webhooks/deliveries?status=cancelled', { key: DEMO_KEYS.acme });

      expect(res.status).toBe(200);
      expect(res.body.map((d: { id: unknown }) => String(d.id))).toEqual(expected);
      expect((await deliveriesOf(other)).every((d) => d.status === 'pending')).toBe(true);
    });

    it('names cancelled among the statuses of a bad status filter', async () => {
      const res = await api.request('GET', '/v1/webhooks/deliveries?status=paused', { key: DEMO_KEYS.acme });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('status must be pending, succeeded, dead or cancelled');
    });

    it('lets a tenant at the limit create an endpoint after disabling one', async () => {
      await storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT - 1);
      const last = await addEndpoint();
      const full = await api.request('POST', '/v1/webhooks', {
        key: DEMO_KEYS.acme,
        body: { url: 'https://hooks.example.com/over' },
      });
      expect(full.status).toBe(409);

      expect((await disable(last)).status).toBe(200);

      const again = await api.request('POST', '/v1/webhooks', {
        key: DEMO_KEYS.acme,
        body: { url: 'https://hooks.example.com/over' },
      });
      expect(again.status).toBe(201);
    });

    it('never leaves a valid secret on an endpoint disabled while its secret is rotated', async () => {
      for (let round = 0; round < 8; round++) {
        const id = await addEndpoint(`https://hooks.example.com/race/${round}`);

        const [disabled, rotated] = await Promise.all([
          disable(id),
          api.request('POST', `/v1/webhooks/${id}/rotate-secret`, { key: DEMO_KEYS.acme }),
        ]);

        expect(disabled.status).toBe(200);
        expect([200, 409]).toContain(rotated.status);
        const { rows } = await db.pool.query(
          `SELECT count(*)::int AS valid FROM webhook_secrets
            WHERE endpoint_id = $1 AND (expires_at IS NULL OR expires_at > now())`,
          [id],
        );
        expect(rows[0].valid).toBe(0);
      }
    });
  });

  describe('the dispatcher', () => {
    it('cancels, without sending, a delivery whose endpoint was disabled after it was written', async () => {
      const hook = await receiver();
      const id = await addEndpoint(hook.url);
      await queueMessage();
      // What a message committed while the disable was in flight leaves behind: a pending delivery of a disabled
      // endpoint (the endpoint's secrets stay valid in this state).
      await db.pool.query('UPDATE webhook_endpoints SET disabled_at = now() WHERE id = $1', [id]);
      const metrics = new DeliveryMetrics();
      const d = await dispatcher({ metrics });

      await d.runOnce();

      expect(hook.received).toHaveLength(0);
      const rows = await deliveriesOf(id);
      expect(rows.map((r) => r.status)).toEqual(['cancelled']);
      expect(rows[0].lease_token).toBeNull();
      expect((await db.pool.query('SELECT 1 FROM webhook_attempts')).rowCount).toBe(0);
      expect(await metrics.registry.metrics()).toContain('meterflow_webhook_deliveries_total{outcome="cancelled"} 1');

      await d.makeRetriesDue();
      await d.runOnce();
      expect(hook.received).toHaveLength(0);
    });

    it('keeps a delivery cancelled when the endpoint is disabled while it is being sent', async () => {
      const hook = await receiver([{ hold: true }]);
      const id = await addEndpoint(hook.url);
      await queueMessage();
      const d = await dispatcher();

      const pass = d.runOnce();
      await hook.waitFor(1);
      const res = await disable(id);
      expect(res.status).toBe(200);
      expect(res.body.cancelledDeliveries).toBe(1);
      hook.releaseAll();
      await pass;

      const rows = await deliveriesOf(id);
      expect(rows.map((r) => r.status)).toEqual(['cancelled']);
      expect(rows[0].lease_token).toBeNull();

      await d.makeRetriesDue();
      await d.runOnce();
      expect(hook.received).toHaveLength(1);
      expect((await deliveriesOf(id)).map((r) => r.status)).toEqual(['cancelled']);
    });

    it('still delivers to an enabled endpoint of the same tenant', async () => {
      const gone = await receiver();
      const kept = await receiver();
      const goneId = await addEndpoint(gone.url);
      const keptId = await addEndpoint(kept.url);
      await queueMessage();
      await disable(goneId);
      const d = await dispatcher();

      await d.runOnce();

      expect(gone.received).toHaveLength(0);
      expect(kept.received).toHaveLength(1);
      expect((await deliveriesOf(keptId)).map((r) => r.status)).toEqual(['succeeded']);
      expect((await deliveriesOf(goneId)).map((r) => r.status)).toEqual(['cancelled']);
    });

    it('delivers to an enabled endpoint while cancelling the disabled one in the same pass', async () => {
      const gone = await receiver();
      const kept = await receiver();
      const goneId = await addEndpoint(gone.url);
      await addEndpoint(kept.url);
      await queueMessage();
      // Disabled without cancelling, as in the race above.
      await db.pool.query('UPDATE webhook_endpoints SET disabled_at = now() WHERE id = $1', [goneId]);
      const d = await dispatcher();

      await d.runOnce();

      expect(gone.received).toHaveLength(0);
      expect(kept.received).toHaveLength(1);
      expect((await deliveriesOf(goneId)).map((r) => r.status)).toEqual(['cancelled']);
    });
  });
});
