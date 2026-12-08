import { DEMO, seedDemo } from '../../src/seed';
import { TestDispatcher, startDispatcher } from './support/dispatcher';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { Receiver, ReceiverStep, startReceiver } from './support/receiver';
import { TestDatabase, createTestDatabase } from './support/test-db';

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

  async function dispatcher(): Promise<TestDispatcher> {
    const started = await startDispatcher(db);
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
});
