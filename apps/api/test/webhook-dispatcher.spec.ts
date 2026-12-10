import { DeliveryMetrics } from '../src/metrics';
import { WebhookDispatcher } from '../src/webhook-dispatcher';
import { WorkerDb } from '../src/worker-db';

interface HeldClaim {
  limit: number;
  resolve(rows: { id: string }[]): void;
}

const deliveries = (...ids: number[]) => ids.map((id) => ({ id: String(id) }));

describe('WebhookDispatcher scheduling', () => {
  let claims: HeldClaim[];
  let attempts: Array<() => void>;
  let dispatcher: WebhookDispatcher;

  beforeEach(() => {
    jest.useFakeTimers();
    claims = [];
    attempts = [];
    // The claim lock and the dead sweep answer at once; the claim itself is held until the test answers it.
    const q = {
      query: jest.fn((text: string, params: unknown[] = []) => {
        if (text.includes('pg_advisory_xact_lock') || text.includes("SET status = 'dead'")) {
          return Promise.resolve({ rows: [], rowCount: 0 });
        }
        return new Promise((resolve) => {
          claims.push({ limit: params[0] as number, resolve: (rows) => resolve({ rows, rowCount: rows.length }) });
        });
      }),
    };
    const stub = { transaction: jest.fn((fn: (q: unknown) => Promise<unknown>) => fn(q)) };
    // An attempt (send and record) finishes when the test says so.
    jest
      .spyOn(WebhookDispatcher.prototype as unknown as { attempt(): Promise<void> }, 'attempt')
      .mockImplementation(() => new Promise<void>((resolve) => attempts.push(resolve)));
    dispatcher = new WebhookDispatcher(
      stub as unknown as WorkerDb,
      Buffer.alloc(32),
      { pollIntervalMs: 100, timeoutMs: 1000, batchSize: 3, endpointConcurrency: 3 },
      { allowHttp: false, allowPrivateAddresses: false },
      new DeliveryMetrics(),
    );
  });

  afterEach(async () => {
    for (const claim of claims) claim.resolve([]);
    for (const finish of attempts) finish();
    await dispatcher.onModuleDestroy();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('never runs a claim while the previous one is still running', async () => {
    dispatcher.onApplicationBootstrap();

    await jest.advanceTimersByTimeAsync(100);
    expect(claims.map((c) => c.limit)).toEqual([3]);

    await jest.advanceTimersByTimeAsync(1000);
    expect(claims).toHaveLength(1);

    claims[0].resolve([]);
    await jest.advanceTimersByTimeAsync(100);
    expect(claims).toHaveLength(2);
  });

  it('refills a slot as soon as its attempt finishes after a claim that filled every slot', async () => {
    dispatcher.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(100);
    claims[0].resolve(deliveries(1, 2, 3));
    await jest.advanceTimersByTimeAsync(0);
    expect(attempts).toHaveLength(3);

    // Every slot is busy: nothing is claimed, however long the attempts take.
    await jest.advanceTimersByTimeAsync(1000);
    expect(claims).toHaveLength(1);

    attempts[1]();
    await jest.advanceTimersByTimeAsync(0);
    expect(claims.map((c) => c.limit)).toEqual([3, 1]);

    claims[1].resolve(deliveries(4));
    await jest.advanceTimersByTimeAsync(0);
    expect(attempts).toHaveLength(4);
  });

  it('after a claim that found fewer due deliveries than free slots, looks again after the interval', async () => {
    dispatcher.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(100);
    claims[0].resolve(deliveries(1));
    await jest.advanceTimersByTimeAsync(99);
    expect(claims).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1);
    expect(claims.map((c) => c.limit)).toEqual([3, 2]);
  });

  it('claims again when an attempt finishes, also after a claim that found fewer than it had slots for', async () => {
    dispatcher.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(100);
    claims[0].resolve(deliveries(1));
    await jest.advanceTimersByTimeAsync(10);

    // The endpoint's cap may have held back more of its deliveries: the freed slot looks at once.
    attempts[0]();
    await jest.advanceTimersByTimeAsync(0);
    expect(claims.map((c) => c.limit)).toEqual([3, 3]);

    // That claim restarts the interval instead of adding a second timer.
    claims[1].resolve([]);
    await jest.advanceTimersByTimeAsync(99);
    expect(claims).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(claims).toHaveLength(3);
  });

  it('claims again for a slot that freed while a claim was running', async () => {
    dispatcher.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(100);
    claims[0].resolve(deliveries(1, 2, 3));
    await jest.advanceTimersByTimeAsync(0);

    attempts[0]();
    await jest.advanceTimersByTimeAsync(0);
    expect(claims.map((c) => c.limit)).toEqual([3, 1]);

    // Another slot frees during the second claim, which fills the slot it was started for.
    attempts[1]();
    await jest.advanceTimersByTimeAsync(0);
    expect(claims).toHaveLength(2);
    claims[1].resolve(deliveries(4));
    await jest.advanceTimersByTimeAsync(0);
    expect(claims.map((c) => c.limit)).toEqual([3, 1, 1]);
  });

  it('when stopped, waits for the running claim and its attempts and claims nothing more', async () => {
    dispatcher.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(100);
    expect(claims).toHaveLength(1);

    let stopped = false;
    const stopping = dispatcher.onModuleDestroy().then(() => {
      stopped = true;
    });
    await jest.advanceTimersByTimeAsync(500);
    expect(stopped).toBe(false);

    // The deliveries the claim leased are still sent: dropping them would leave them leased for a minute.
    claims[0].resolve(deliveries(1));
    await jest.advanceTimersByTimeAsync(0);
    expect(attempts).toHaveLength(1);
    expect(stopped).toBe(false);

    attempts[0]();
    await stopping;
    expect(stopped).toBe(true);

    await jest.advanceTimersByTimeAsync(1000);
    expect(claims).toHaveLength(1);
  });
});
