import { OnApplicationShutdown } from '@nestjs/common';
import type { Pool, QueryResult, QueryResultRow } from 'pg';
import { Queryable, connectFromEnv, inTenantTransaction } from './db';

/**
 * The webhook dispatcher's connection, as the worker role. The outbox and the deliveries queue hold the messages of
 * all tenants, so the worker reads the outbox and works the deliveries without a tenant scope (the role has
 * permissive policies on those two tables only). Endpoints and their secrets are read only inside a transaction
 * scoped to the delivery's tenant.
 */
export class WorkerDb implements OnApplicationShutdown {
  private closed = false;

  constructor(private readonly pool: Pool) {}

  /** `poolSize`: attempts hold a connection only while they read the endpoint or record a result, never while sending. */
  static async connect(poolSize = 5): Promise<WorkerDb> {
    return new WorkerDb(await connectFromEnv('WORKER_DATABASE_URL', poolSize));
  }

  queue<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>> {
    return this.pool.query<R>(text, params);
  }

  withTenant<T>(tenantId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    return inTenantTransaction(this.pool, tenantId, fn);
  }

  /** Runs `fn` in one READ COMMITTED transaction without a tenant scope, for the cross-tenant queue only. */
  async transaction<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch((rollbackErr: Error) => {
        broken = rollbackErr;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  /**
   * Runs `fn` while holding the session-level advisory lock named by `key`, if no other session holds it; otherwise
   * returns `{ acquired: false }` without running it. The lock lives on one connection set aside for the whole call,
   * so it is released when `fn` ends, and also by Postgres if the process or the connection dies. A connection whose
   * unlock failed is destroyed instead of being reused, so the lock cannot outlive the call on a pooled connection.
   */
  async withSessionLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    // A connection that ends while it is checked out (the server restarts or terminates it) emits 'error' on the
    // client, and the pool listens only to idle ones: without this listener the process would crash. The unlock then
    // fails and the client is destroyed; the server has released the lock with the session.
    const onError = (err: Error): void => {
      broken ??= err;
    };
    client.on('error', onError);
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [key],
      );
      if (!rows[0].locked) return { acquired: false };
      try {
        return { acquired: true, value: await fn() };
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch((err: Error) => {
          broken = err;
        });
      }
    } catch (err) {
      broken ??= err as Error;
      throw err;
    } finally {
      client.off('error', onError);
      client.release(broken);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }

  /**
   * Nest runs the destroy hooks of all providers at once, and the dispatcher's waits for the attempts in flight, which
   * still record their results here. Shutdown hooks run after every destroy hook, so the pool closes only then.
   */
  onApplicationShutdown(): Promise<void> {
    return this.close();
  }
}
