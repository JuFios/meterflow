import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Db } from './db';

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

  async create(tenantId: string, name: string): Promise<{ id: string; name: string }> {
    const id = randomUUID();
    await this.db.withTenant(tenantId, (q) =>
      q.query(`INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, $3)`, [id, tenantId, name]),
    );
    return { id, name };
  }
}
