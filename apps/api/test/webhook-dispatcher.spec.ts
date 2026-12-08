import { WebhookDispatcher } from '../src/webhook-dispatcher';
import { WorkerDb } from '../src/worker-db';

describe('WebhookDispatcher scheduling', () => {
  let resolvers: Array<(value: { rows: never[] }) => void>;
  let dispatcher: WebhookDispatcher;

  beforeEach(() => {
    jest.useFakeTimers();
    resolvers = [];
    const stub = {
      queue: jest.fn(() => new Promise<{ rows: never[] }>((resolve) => resolvers.push(resolve))),
    };
    dispatcher = new WebhookDispatcher(stub as unknown as WorkerDb, Buffer.alloc(32), {
      pollIntervalMs: 100,
      timeoutMs: 1000,
      batchSize: 5,
    }, { allowHttp: false, allowPrivateAddresses: false });
  });

  afterEach(() => {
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
});
