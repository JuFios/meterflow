import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { sign } from '@meterflow/billing-core';
import { Db } from './db';

interface OutboxRow {
  id: string;
  tenant_id: string;
  type: string;
  payload: unknown;
}

@Injectable()
export class WebhooksService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhooksService.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly db: Db) {}

  onModuleInit(): void {
    const every = Number(process.env.DISPATCH_INTERVAL_MS ?? 2000);
    this.timer = setInterval(() => void this.dispatch().catch((e: Error) => this.logger.error(e.message)), every);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // Endpoint secrets are never returned: they are only needed to sign deliveries.
  async createEndpoint(tenantId: string, url: string, secret: string) {
    const { rows } = await this.db.pool.query(
      `INSERT INTO webhook_endpoints (tenant_id, url, secret) VALUES ($1, $2, $3) RETURNING id, url`,
      [tenantId, url, secret],
    );
    return rows[0];
  }

  async listEndpoints(tenantId: string) {
    const { rows } = await this.db.pool.query(`SELECT id, url FROM webhook_endpoints WHERE tenant_id = $1`, [tenantId]);
    return rows;
  }

  async dispatch(): Promise<number> {
    const { rows } = await this.db.pool.query<OutboxRow>(
      `SELECT id, tenant_id, type, payload FROM outbox WHERE delivered_at IS NULL ORDER BY id LIMIT 50`,
    );
    for (const msg of rows) {
      await this.db.pool.query(`UPDATE outbox SET delivered_at = now() WHERE id = $1`, [msg.id]);
      const { rows: endpoints } = await this.db.pool.query<{ url: string; secret: string }>(
        `SELECT url, secret FROM webhook_endpoints WHERE tenant_id = $1`,
        [msg.tenant_id],
      );
      for (const ep of endpoints) {
        const body = JSON.stringify({ id: msg.id, type: msg.type, data: msg.payload });
        try {
          await fetch(ep.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-meterflow-signature': sign(ep.secret, body) },
            body,
          });
        } catch (e) {
          this.logger.warn(`delivery to ${ep.url} failed: ${(e as Error).message}`);
        }
      }
    }
    return rows.length;
  }
}
