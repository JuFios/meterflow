import type { Pool } from 'pg';
import { Db } from '../src/db';

function dbWith(query: () => Promise<unknown>): Db {
  return new Db({ query } as unknown as Pool);
}

describe('Db.ping', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('resolves when the pool answers', async () => {
    await expect(dbWith(() => Promise.resolve({ rows: [{ '?column?': 1 }] })).ping(1000)).resolves.toBeUndefined();
  });

  it('rejects when the pool fails', async () => {
    await expect(dbWith(() => Promise.reject(new Error('refused'))).ping(1000)).rejects.toThrow('refused');
  });

  it('rejects when the pool does not answer within the timeout', async () => {
    jest.useFakeTimers();
    const pending = dbWith(() => new Promise(() => undefined)).ping(1000);
    const outcome = expect(pending).rejects.toThrow('timed out');

    await jest.advanceTimersByTimeAsync(1000);

    await outcome;
  });

  it('does not leave an unhandled rejection when the answer comes late', async () => {
    jest.useFakeTimers();
    let fail: (e: Error) => void = () => undefined;
    const pending = dbWith(() => new Promise((_, reject) => (fail = reject))).ping(10);
    const outcome = expect(pending).rejects.toThrow('timed out');
    await jest.advanceTimersByTimeAsync(10);
    await outcome;

    fail(new Error('late'));
    await jest.advanceTimersByTimeAsync(10);
  });
});
