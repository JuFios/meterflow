import { OnModuleDestroy } from '@nestjs/common';
import type { Pool, QueryResult, QueryResultRow } from 'pg';
import { Queryable, connectFromEnv, inTenantTransaction } from './db';

/**
 * The webhook dispatcher's connection, as the worker role. The outbox is a queue across all tenants, so it is
 * read and updated without a tenant scope (the role has permissive policies on `outbox` only). Endpoints and
 * their secrets are read only inside a transaction scoped to the message's tenant.
 */
export class WorkerDb implements OnModuleDestroy {
  private closed = false;

  constructor(private readonly pool: Pool) {}

  static async connect(): Promise<WorkerDb> {
    return new WorkerDb(await connectFromEnv('WORKER_DATABASE_URL', 5));
  }

  queue<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>> {
    return this.pool.query<R>(text, params);
  }

  withTenant<T>(tenantId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    return inTenantTransaction(this.pool, tenantId, fn);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }

  onModuleDestroy(): Promise<void> {
    return this.close();
  }
}
