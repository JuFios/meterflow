import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Db, Queryable } from './db';
import { isUuid } from './text';

@Injectable()
export class CustomersService {
  constructor(private readonly db: Db) {}

  async list(tenantId: string): Promise<{ id: string; name: string }[]> {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<{ id: string; name: string }>(`SELECT id, name FROM customers WHERE tenant_id = $1 ORDER BY created_at`, [
        tenantId,
      ]),
    );
    return rows;
  }

  async get(tenantId: string, id: string): Promise<{ id: string; name: string }> {
    // Another tenant's customer is reported exactly like a missing one, so its existence does not leak.
    if (!isUuid(id)) throw new NotFoundException();
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<{ id: string; name: string }>(`SELECT id, name FROM customers WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        id,
      ]),
    );
    if (rows.length === 0) throw new NotFoundException();
    return rows[0];
  }

  /**
   * Runs `fn` in one tenant transaction once the customer is found in it, so a read of the customer's data needs no
   * transaction of its own for the check. A missing customer, or another tenant's, is not found, as in `get`, before
   * `fn` runs; whatever `fn` throws rolls the transaction back.
   */
  async withCustomer<T>(tenantId: string, id: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    if (!isUuid(id)) throw new NotFoundException();
    return this.db.withTenant(tenantId, async (q) => {
      const { rows } = await q.query(`SELECT 1 FROM customers WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
      if (rows.length === 0) throw new NotFoundException();
      return fn(q);
    });
  }

  async create(tenantId: string, name: string): Promise<{ id: string; name: string }> {
    const id = randomUUID();
    await this.db.withTenant(tenantId, (q) =>
      q.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, $3)`, [id, tenantId, name]),
    );
    return { id, name };
  }
}
