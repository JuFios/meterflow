import { DEMO, seedDemo } from '../../src/seed';
import { TestDispatcher, startDispatcher } from './support/dispatcher';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { Receiver, ReceiverStep, startReceiver } from './support/receiver';
import { TestDatabase, createTestDatabase } from './support/test-db';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('webhook dispatch slots', () => {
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
    // Held requests are answered first, so stopping the dispatchers does not wait for their deadline.
    for (const receiver of receivers) receiver.releaseAll();
    for (const dispatcher of dispatchers.splice(0)) await dispatcher.close();
    for (const receiver of receivers.splice(0)) await receiver.close();
    await api?.close();
    await db?.drop();
  });

  async function receiver(script?: ReceiverStep[]): Promise<Receiver> {
    const started = await startReceiver(script);
    receivers.push(started);
    return started;
  }

  async function dispatcher(opts: Parameters<typeof startDispatcher>[1]): Promise<TestDispatcher> {
    const started = await startDispatcher(db, { pollIntervalMs: 50, ...opts });
    dispatchers.push(started);
    return started;
  }

  async function addEndpoint(key: string, url: string): Promise<string> {
    const res = await api.request('POST', '/v1/webhooks', { key, body: { url } });
    expect(res.status).toBe(201);
    return String((res.body as { id: string | number }).id);
  }

  // `count` messages of one tenant, written as the billing code writes them; each gets a delivery per endpoint.
  const queueMessages = (tenantId: string, count: number) =>
    db.pool.query(
      `INSERT INTO outbox (tenant_id, type, payload)
       SELECT $1, 'invoice.issued', jsonb_build_object('n', n) FROM generate_series(1, $2::int) AS n`,
      [tenantId, count],
    );

  async function succeeded(endpointId: string): Promise<number> {
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM webhook_deliveries WHERE endpoint_id = $1 AND status = 'succeeded'`,
      [endpointId],
    );
    return rows[0].n;
  }

  async function waitForSucceeded(endpointId: string, count: number, timeoutMs: number): Promise<number> {
    const started = Date.now();
    while ((await succeeded(endpointId)) < count) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(`endpoint ${endpointId}: ${await succeeded(endpointId)} of ${count} succeeded in ${timeoutMs} ms`);
      }
      await sleep(20);
    }
    return Date.now() - started;
  }

  it("a receiver that never answers does not hold back another tenant's deliveries", async () => {
    const stuck = await receiver([{ hold: true }]);
    const healthy = await receiver();
    await addEndpoint(DEMO_KEYS.acme, stuck.url);
    const healthyId = await addEndpoint(DEMO_KEYS.globex, healthy.url);
    // The stuck endpoint's deliveries are due first.
    await queueMessages(DEMO.acme, 10);
    await queueMessages(DEMO.globex, 3);

    const d = await dispatcher({ batchSize: 4, endpointConcurrency: 2, timeoutMs: 5000 });
    d.startLoop();

    // Well before the stuck attempts reach their 5 s deadline.
    await waitForSucceeded(healthyId, 3, 2000);
    expect(stuck.maxOpen).toBe(2);
  });

  it('refills a slot as soon as its attempt finishes, without waiting for the slowest one', async () => {
    const stuck = await receiver([{ hold: true }]);
    const slow = await receiver([{ delayMs: 200 }]);
    await addEndpoint(DEMO_KEYS.acme, stuck.url);
    const slowId = await addEndpoint(DEMO_KEYS.globex, slow.url);
    await queueMessages(DEMO.acme, 1);
    await queueMessages(DEMO.globex, 5);

    // One slot stays on the stuck receiver; the other sends the five deliveries one after another.
    const d = await dispatcher({ batchSize: 2, endpointConcurrency: 1, timeoutMs: 5000 });
    d.startLoop();

    const took = await waitForSucceeded(slowId, 5, 4000);
    expect(took).toBeLessThan(4000);
    expect(stuck.received).toHaveLength(1);
  });

  it("drains one endpoint's backlog at the cap without waiting for the poll interval", async () => {
    const fast = await receiver();
    const id = await addEndpoint(DEMO_KEYS.acme, fast.url);
    await queueMessages(DEMO.acme, 20);

    // Two at a time; looking again only every second would take ten seconds.
    const d = await dispatcher({ batchSize: 4, endpointConcurrency: 2, timeoutMs: 5000, pollIntervalMs: 1000 });
    d.startLoop();

    await waitForSucceeded(id, 20, 3000);
    expect(fast.maxOpen).toBeLessThanOrEqual(2);
  });

  it('a claim that overlaps another keeps the endpoint within its cap', async () => {
    const stuck = await receiver([{ hold: true }]);
    await addEndpoint(DEMO_KEYS.acme, stuck.url);
    await queueMessages(DEMO.acme, 10);
    // Leasing a delivery takes 300 ms, so the second claim starts while the first is still leasing.
    await db.pool.query(`
      CREATE FUNCTION test_slow_lease() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.lease_token IS NULL AND NEW.lease_token IS NOT NULL THEN PERFORM pg_sleep(0.3); END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_slow_lease BEFORE UPDATE ON webhook_deliveries
        FOR EACH ROW EXECUTE FUNCTION test_slow_lease();`);

    const first = await dispatcher({ batchSize: 5, endpointConcurrency: 2, timeoutMs: 5000 });
    const second = await dispatcher({ batchSize: 5, endpointConcurrency: 2, timeoutMs: 5000 });
    const passes = [first.runOnce()];
    await sleep(100);
    passes.push(second.runOnce());

    await stuck.waitFor(2);
    await sleep(1000);
    expect(stuck.received).toHaveLength(2);
    stuck.releaseAll();
    await Promise.all(passes);
  });

  it('two workers together keep at most the cap in flight for one endpoint', async () => {
    const stuck = await receiver([{ hold: true }]);
    const id = await addEndpoint(DEMO_KEYS.acme, stuck.url);
    await queueMessages(DEMO.acme, 10);

    const first = await dispatcher({ batchSize: 5, endpointConcurrency: 2, timeoutMs: 5000 });
    const second = await dispatcher({ batchSize: 5, endpointConcurrency: 2, timeoutMs: 5000 });
    first.startLoop();
    second.startLoop();

    await stuck.waitFor(2);
    await sleep(500);
    expect(stuck.received).toHaveLength(2);

    // Answering frees the slots; every delivery gets through, never more than two at a time.
    const started = Date.now();
    while ((await succeeded(id)) < 10) {
      if (Date.now() - started > 10_000) throw new Error(`${await succeeded(id)} of 10 succeeded`);
      stuck.releaseAll();
      await sleep(50);
    }
    expect(stuck.maxOpen).toBe(2);
  });
});
