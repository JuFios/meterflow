import { WebhookDispatcher } from '../src/webhook-dispatcher';
import { WorkerDb } from '../src/worker-db';

describe('WebhookDispatcher scheduling', () => {
  let resolvers: Array<(value: { rows: never[] }) => void>;
  let queueCalls: number;
  let dispatcher: WebhookDispatcher;

  beforeEach(() => {
    jest.useFakeTimers();
    resolvers = [];
    queueCalls = 0;
    // A pass first sweeps the dead deliveries, which answers at once, then claims; only the claim is held back.
    const stub = {
      queue: jest.fn(() => {
        queueCalls++;
        if (queueCalls % 2 === 1) return Promise.resolve({ rows: [] as never[], rowCount: 0 });
        return new Promise<{ rows: never[] }>((resolve) => resolvers.push(resolve));
      }),
    };
    dispatcher = new WebhookDispatcher(stub as unknown as WorkerDb, Buffer.alloc(32), {
      pollIntervalMs: 100,
      timeoutMs: 1000,
      batchSize: 5,
    }, { allowHttp: false, allowPrivateAddresses: false });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('never starts a pass while the previous one is still running', async () => {
    dispatcher.onModuleInit();

    await jest.advanceTimersByTimeAsync(100);
    expect(resolvers).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(1000);
    expect(resolvers).toHaveLength(1);

    resolvers[0]({ rows: [] });
    await jest.advanceTimersByTimeAsync(100);
    expect(resolvers).toHaveLength(2);

    resolvers[1]({ rows: [] });
    await dispatcher.onModuleDestroy();
  });

  it('waits for the running pass when it is stopped and starts no other', async () => {
    dispatcher.onModuleInit();
    await jest.advanceTimersByTimeAsync(100);
    expect(resolvers).toHaveLength(1);

    let stopped = false;
    const stopping = dispatcher.onModuleDestroy().then(() => {
      stopped = true;
    });
    await jest.advanceTimersByTimeAsync(500);
    expect(stopped).toBe(false);

    resolvers[0]({ rows: [] });
    await stopping;
    expect(stopped).toBe(true);

    await jest.advanceTimersByTimeAsync(1000);
    expect(resolvers).toHaveLength(1);
  });

  it('starts the next pass at once after a full batch', async () => {
    const pass = jest
      .spyOn(WebhookDispatcher.prototype, 'dispatchOnce')
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(0)
      .mockResolvedValue(0);
    dispatcher.onModuleInit();

    await jest.advanceTimersByTimeAsync(100);
    expect(pass).toHaveBeenCalledTimes(1);

    // The batch was full: the next pass does not wait for the interval (a timer of 0 ms fires within 1 ms).
    await jest.advanceTimersByTimeAsync(1);
    expect(pass).toHaveBeenCalledTimes(2);

    // The batch was not full: the third pass waits for the interval.
    await jest.advanceTimersByTimeAsync(99);
    expect(pass).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(pass).toHaveBeenCalledTimes(3);

    await dispatcher.onModuleDestroy();
  });
});
