import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Db } from './db';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    if (typeof id !== 'string' || !UUID.test(id)) throw new NotFoundException();
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<{ id: string; name: string }>(`SELECT id, name FROM customers WHERE tenant_id = $1 AND id = $2`, [
        tenantId,
        id,
      ]),
    );
    if (rows.length === 0) throw new NotFoundException();
    return rows[0];
  }

  async create(tenantId: string, name: string): Promise<{ id: string; name: string }> {
    const id = randomUUID();
    await this.db.withTenant(tenantId, (q) =>
      q.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, $3)`, [id, tenantId, name]),
    );
    return { id, name };
  }
}
