import { randomBytes } from 'crypto';
import { verifyWebhook } from '@meterflow/billing-core';
import { DEMO, seedDemo } from '../../src/seed';
import { TestDispatcher, startDispatcher } from './support/dispatcher';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { Receiver, ReceiverStep, startReceiver } from './support/receiver';
import { TestDatabase, createTestDatabase } from './support/test-db';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const signatureOf = (headers: Receiver['received'][number]['headers']): string =>
  String(headers['x-meterflow-signature']);

// The `t` of a signature header, in unix seconds.
const timestampOf = (header: string): number => Number(/(?:^|,)t=(\d+)/.exec(header)![1]);

const signatureCount = (header: string): number => header.split(',').filter((p) => p.startsWith('v1=')).length;

describe('webhook signatures', () => {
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

  async function dispatcher(): Promise<TestDispatcher> {
    const started = await startDispatcher(db);
    dispatchers.push(started);
    return started;
  }

  async function addEndpoint(url: string): Promise<{ id: string; secret: string }> {
    const res = await api.request('POST', '/v1/webhooks', { key: DEMO_KEYS.acme, body: { url } });
    expect(res.status).toBe(201);
    return { id: String(res.body.id), secret: res.body.secret };
  }

  const rotate = (id: string) => api.request('POST', `/v1/webhooks/${id}/rotate-secret`, { key: DEMO_KEYS.acme });

  const queueMessage = (n = 1) =>
    db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', $2)`, [
      DEMO.acme,
      JSON.stringify({ n }),
    ]);

  it('signs the timestamp and the body with the endpoint secret', async () => {
    const hook = await receiver();
    const { secret } = await addEndpoint(hook.url);
    await queueMessage(7);
    const d = await dispatcher();
    const before = Math.floor(Date.now() / 1000);

    await d.runOnce();

    expect(hook.received).toHaveLength(1);
    const { body, headers } = hook.received[0];
    const header = signatureOf(headers);
    const t = timestampOf(header);
    expect(verifyWebhook(header, body, [secret], t)).toEqual({ ok: true });
    expect(Math.abs(t - before)).toBeLessThanOrEqual(5);

    const owner = await db.pool.query<{ webhook_id: string; created_at: Date; payload: unknown }>(
      'SELECT webhook_id, created_at, payload FROM outbox',
    );
    const message = JSON.parse(body);
    expect(headers['x-meterflow-webhook-id']).toBe(String(owner.rows[0].webhook_id));
    expect(message.id).toBe(String(owner.rows[0].webhook_id));
    expect(message.type).toBe('invoice.issued');
    expect(message.createdAt).toBe(owner.rows[0].created_at.toISOString());
    expect(message.data).toEqual(owner.rows[0].payload);
    expect(message.data).toEqual({ n: 7 });
    expect(headers['user-agent']).toBe('MeterFlow-Webhooks/1');
  });

  it('a captured delivery cannot be replayed after five minutes', async () => {
    const hook = await receiver();
    const { secret } = await addEndpoint(hook.url);
    await queueMessage();
    const d = await dispatcher();

    await d.runOnce();

    const { body, headers } = hook.received[0];
    const header = signatureOf(headers);
    const t = timestampOf(header);
    expect(verifyWebhook(header, body, [secret], t + 301)).toEqual({ ok: false, reason: 'outside_tolerance' });
    expect(verifyWebhook(header, body, [secret], t - 301)).toEqual({ ok: false, reason: 'outside_tolerance' });
    expect(verifyWebhook(header, body, [secret], t + 300)).toEqual({ ok: true });
  });

  it('a retry is signed again with a new timestamp and the same webhook id', async () => {
    const hook = await receiver([{ status: 500 }, { status: 200 }]);
    const { secret } = await addEndpoint(hook.url);
    await queueMessage();
    const d = await dispatcher();

    await d.runOnce();
    await d.makeRetriesDue();
    await sleep(1100);
    await d.runOnce();

    expect(hook.received).toHaveLength(2);
    const [first, second] = hook.received;
    expect(second.headers['x-meterflow-webhook-id']).toBe(first.headers['x-meterflow-webhook-id']);
    expect(second.body).toBe(first.body);
    const h1 = signatureOf(first.headers);
    const h2 = signatureOf(second.headers);
    expect(timestampOf(h2)).toBeGreaterThan(timestampOf(h1));
    expect(h2).not.toBe(h1);
    expect(verifyWebhook(h1, first.body, [secret], timestampOf(h1))).toEqual({ ok: true });
    expect(verifyWebhook(h2, second.body, [secret], timestampOf(h2))).toEqual({ ok: true });
  });

  it('after a rotation both secrets verify for 24 hours', async () => {
    const hook = await receiver();
    const { id, secret: a } = await addEndpoint(hook.url);

    const rotated = await rotate(id);
    expect(rotated.status).toBe(200);
    const b: string = rotated.body.secret;
    expect(b).not.toBe(a);
    const hours = (new Date(rotated.body.previousSecretExpiresAt).getTime() - Date.now()) / 3_600_000;
    expect(Math.abs(hours - 24)).toBeLessThan(1 / 60);

    await queueMessage(1);
    const d = await dispatcher();
    await d.runOnce();
    expect(hook.received).toHaveLength(1);
    const h1 = signatureOf(hook.received[0].headers);
    const t1 = timestampOf(h1);
    expect(signatureCount(h1)).toBe(2);
    expect(verifyWebhook(h1, hook.received[0].body, [a], t1)).toEqual({ ok: true });
    expect(verifyWebhook(h1, hook.received[0].body, [b], t1)).toEqual({ ok: true });

    // The previous secret is the one with an expiry. The earliest expiry the table allows is just after creation.
    await db.pool.query(
      `UPDATE webhook_secrets SET expires_at = created_at + interval '1 millisecond' WHERE expires_at IS NOT NULL`,
    );
    await queueMessage(2);
    await d.runOnce();
    expect(hook.received).toHaveLength(2);
    const h2 = signatureOf(hook.received[1].headers);
    const t2 = timestampOf(h2);
    expect(signatureCount(h2)).toBe(1);
    expect(verifyWebhook(h2, hook.received[1].body, [b], t2)).toEqual({ ok: true });
    expect(verifyWebhook(h2, hook.received[1].body, [a], t2)).toEqual({ ok: false, reason: 'no_match' });
  });

  it('a second rotation keeps at most two valid secrets', async () => {
    const hook = await receiver();
    const { id, secret: a } = await addEndpoint(hook.url);
    const second = await rotate(id);
    const third = await rotate(id);
    expect([second.status, third.status]).toEqual([200, 200]);

    const { rows } = await db.pool.query<{ current: string; unexpired: string; first_expired: boolean }>(
      `SELECT count(*) FILTER (WHERE expires_at IS NULL) AS current,
              count(*) FILTER (WHERE expires_at > now()) AS unexpired,
              bool_and(expires_at <= now()) FILTER (WHERE created_at = (SELECT min(created_at) FROM webhook_secrets)) AS first_expired
         FROM webhook_secrets`,
    );
    expect(rows[0].current).toBe('1');
    expect(rows[0].unexpired).toBe('1');
    expect(rows[0].first_expired).toBe(true);

    await queueMessage();
    const d = await dispatcher();
    await d.runOnce();
    const header = signatureOf(hook.received[0].headers);
    const t = timestampOf(header);
    const { body } = hook.received[0];
    expect(signatureCount(header)).toBe(2);
    expect(verifyWebhook(header, body, [third.body.secret], t)).toEqual({ ok: true });
    expect(verifyWebhook(header, body, [second.body.secret], t)).toEqual({ ok: true });
    expect(verifyWebhook(header, body, [a], t)).toEqual({ ok: false, reason: 'no_match' });
  });

  it('concurrent rotations leave exactly one current secret', async () => {
    const hook = await receiver();
    const { id } = await addEndpoint(hook.url);

    const results = await Promise.all(Array.from({ length: 5 }, () => rotate(id)));
    for (const res of results) expect(res.status).toBe(200);

    const { rows } = await db.pool.query<{ current: string; unexpired: string }>(
      `SELECT count(*) FILTER (WHERE expires_at IS NULL) AS current,
              count(*) FILTER (WHERE expires_at > now()) AS unexpired
         FROM webhook_secrets`,
    );
    expect(rows[0].current).toBe('1');
    expect(Number(rows[0].unexpired)).toBeLessThanOrEqual(1);

    await queueMessage();
    const d = await dispatcher();
    await d.runOnce();
    const header = signatureOf(hook.received[0].headers);
    const t = timestampOf(header);
    const { body } = hook.received[0];
    const current = results.filter((res) => verifyWebhook(header, body, [res.body.secret], t).ok);
    expect(current.length).toBeGreaterThanOrEqual(1);
  });

  it('an endpoint with an empty or undecryptable secret is never sent unsigned', async () => {
    const hook = await receiver();
    await addEndpoint(hook.url);
    await db.pool.query(`UPDATE webhook_secrets SET ciphertext = $1 WHERE expires_at IS NULL`, [randomBytes(32)]);
    await queueMessage();
    const d = await dispatcher();

    await d.runOnce();

    expect(hook.received).toHaveLength(0);
    const { rows } = await db.pool.query<{ last_error: string }>('SELECT last_error FROM webhook_deliveries');
    expect(rows).toEqual([{ last_error: 'secret_unavailable' }]);
  });

  it('rotating away from an unusable secret delivers at once with the new secret', async () => {
    const hook = await receiver();
    const { id } = await addEndpoint(hook.url);
    await db.pool.query(`UPDATE webhook_secrets SET ciphertext = $1`, [randomBytes(32)]);
    const rotated = await rotate(id);
    expect(rotated.status).toBe(200);
    await queueMessage();
    const d = await dispatcher();

    await d.runOnce();

    expect(hook.received).toHaveLength(1);
    const header = signatureOf(hook.received[0].headers);
    expect(signatureCount(header)).toBe(1);
    const verified = verifyWebhook(header, hook.received[0].body, [rotated.body.secret], timestampOf(header));
    expect(verified).toEqual({ ok: true });
  });

  it('a rotation reports no previous expiry when the endpoint had no current secret', async () => {
    const hook = await receiver();
    const { id } = await addEndpoint(hook.url);
    await db.pool.query('DELETE FROM webhook_secrets');

    const rotated = await rotate(id);

    expect(rotated.status).toBe(200);
    expect(rotated.body.previousSecretExpiresAt).toBeNull();
  });

  it('rotating an unknown endpoint is 404', async () => {
    expect((await rotate('999999')).status).toBe(404);
    expect((await rotate('abc')).status).toBe(404);
  });
});
