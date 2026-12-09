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
