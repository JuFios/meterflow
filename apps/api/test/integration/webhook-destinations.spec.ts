import { DEMO, seedDemo } from '../../src/seed';
import { DestinationOptions, TestDispatcher, startDispatcher } from './support/dispatcher';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { Receiver, ReceiverStep, startReceiver } from './support/receiver';
import { TestDatabase, createTestDatabase } from './support/test-db';

// Plain http stays allowed here, so each case is refused for its address alone.
const NO_INTERNAL: DestinationOptions = { allowHttp: true, allowPrivateAddresses: false };

describe('webhook destinations', () => {
  let db: TestDatabase;
  const apis: TestApi[] = [];
  const receivers: Receiver[] = [];
  const dispatchers: TestDispatcher[] = [];

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    for (const receiver of receivers.splice(0)) await receiver.close();
    for (const dispatcher of dispatchers.splice(0)) await dispatcher.close();
    for (const api of apis.splice(0)) await api.close();
    await db?.drop();
  });

  async function api(webhookDestinations?: DestinationOptions): Promise<TestApi> {
    const started = await startTestApi(db, { webhookDestinations });
    apis.push(started);
    return started;
  }

  async function receiver(script?: ReceiverStep[], opts?: { host?: '127.0.0.1' | '::' }): Promise<Receiver> {
    const started = await startReceiver(script, opts);
    receivers.push(started);
    return started;
  }

  async function dispatcher(destinations?: DestinationOptions): Promise<TestDispatcher> {
    const started = await startDispatcher(db, { destinations });
    dispatchers.push(started);
    return started;
  }

  const endpointCount = async () => Number((await db.pool.query('SELECT count(*) AS n FROM webhook_endpoints')).rows[0].n);

  const queueMessage = () =>
    db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}')`, [DEMO.acme]);

  describe('when an endpoint is created', () => {
    it.each([
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1/hook',
      'http://localhost/hook',
      'http://localhost./hook',
      'http://app.localhost/hook',
      'http://10.1.2.3/',
      'http://172.16.5.4/',
      'http://192.168.0.10/',
      'http://100.64.0.1/',
      'http://0.0.0.0/',
      'http://2130706433/',
      'http://0x7f.1/',
      'http://[::1]/',
      'http://[fd00::1]/',
      'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[2002:7f00:1::]/',
    ])('refuses an endpoint URL that could reach an internal service: %s', async (url) => {
      const client = await api(NO_INTERNAL);

      const res = await client.request('POST', '/v1/webhooks', { key: DEMO_KEYS.acme, body: { url } });

      expect(res.status).toBe(400);
      expect(await endpointCount()).toBe(0);
    });

    it('accepts a public https URL', async () => {
      const client = await api({ allowHttp: false, allowPrivateAddresses: false });

      const res = await client.request('POST', '/v1/webhooks', {
        key: DEMO_KEYS.acme,
        body: { url: 'https://hooks.example.com/meterflow?token=abc' },
      });

      expect(res.status).toBe(201);
      expect(await endpointCount()).toBe(1);
    });
  });

  describe('when a message is sent', () => {
    // An endpoint stored before addresses were checked, or whose name now resolves to an internal address: the
    // dispatcher must check the address it connects to, not only the one checked when the endpoint was created.
    it.each(['127.0.0.1', 'localhost'])('does not deliver to an internal address that is stored: %s', async (host) => {
      const hook = await receiver([{ status: 200 }], { host: '::' });
      const client = await api();
      const created = await client.request('POST', '/v1/webhooks', {
        key: DEMO_KEYS.acme,
        body: { url: 'https://hooks.example.com/meterflow' },
      });
      expect(created.status).toBe(201);
      await db.pool.query('UPDATE webhook_endpoints SET url = $1', [`http://${host}:${hook.port}/hook`]);
      await queueMessage();
      const d = await dispatcher(NO_INTERNAL);

      await d.runOnce();

      expect(hook.received).toHaveLength(0);
      const { rows } = await db.pool.query('SELECT status, last_error FROM webhook_deliveries');
      expect(rows).toEqual([{ status: 'pending', last_error: 'forbidden_destination' }]);
    });

    // A redirect would send the message to an address that was never checked.
    it('does not follow a redirect', async () => {
      const target = await receiver([{ status: 200 }]);
      const redirecting = await receiver([{ status: 302, headers: { location: target.url } }]);
      const client = await api();
      const created = await client.request('POST', '/v1/webhooks', {
        key: DEMO_KEYS.acme,
        body: { url: redirecting.url },
      });
      expect(created.status).toBe(201);
      await queueMessage();
      const d = await dispatcher();

      await d.runOnce();

      expect(redirecting.received).toHaveLength(1);
      expect(target.received).toHaveLength(0);
      const { rows } = await db.pool.query('SELECT status, http_status FROM webhook_deliveries');
      expect(rows).toEqual([{ status: 'pending', http_status: 302 }]);
    });

    it('does not deliver over http when http is not allowed', async () => {
      const hook = await receiver([{ status: 200 }]);
      const client = await api();
      const created = await client.request('POST', '/v1/webhooks', { key: DEMO_KEYS.acme, body: { url: hook.url } });
      expect(created.status).toBe(201);
      await queueMessage();
      const d = await dispatcher({ allowHttp: false, allowPrivateAddresses: true });

      await d.runOnce();

      expect(hook.received).toHaveLength(0);
      const { rows } = await db.pool.query('SELECT last_error FROM webhook_deliveries');
      expect(rows).toEqual([{ last_error: 'forbidden_destination' }]);
    });
  });

  describe('URL format', () => {
    it.each([
      'http://hooks.example.com/x',
      'ftp://hooks.example.com/x',
      'https://user:pass@hooks.example.com/x',
      'not a url',
      'https://' + 'a'.repeat(2050),
    ])('refuses %s', async (url) => {
      const client = await api({ allowHttp: false, allowPrivateAddresses: false });

      const res = await client.request('POST', '/v1/webhooks', { key: DEMO_KEYS.acme, body: { url } });

      expect(res.status).toBe(400);
      expect(await endpointCount()).toBe(0);
      expect(res.text).not.toContain(url);
    });

    it('stores the URL in its normal form', async () => {
      const client = await api({ allowHttp: false, allowPrivateAddresses: false });

      const res = await client.request('POST', '/v1/webhooks', {
        key: DEMO_KEYS.acme,
        body: { url: 'HTTPS://Hooks.Example.com/x' },
      });

      expect(res.status).toBe(201);
      expect(res.body.url).toBe('https://hooks.example.com/x');
      const { rows } = await db.pool.query('SELECT url FROM webhook_endpoints');
      expect(rows).toEqual([{ url: 'https://hooks.example.com/x' }]);
    });
  });
});
