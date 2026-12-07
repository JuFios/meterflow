import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { sign } from '@meterflow/billing-core';
import { randomBytes } from 'crypto';
import { WEBHOOK_SECRET_KEY } from './config';
import { Db } from './db';
import { openSecret, sealSecret, webhookSecretAad } from './secret-box';
import { WorkerDb } from './worker-db';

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

  constructor(
    private readonly db: Db,
    private readonly workerDb: WorkerDb,
    @Inject(WEBHOOK_SECRET_KEY) private readonly key: Buffer,
  ) {}

  onModuleInit(): void {
    const every = Number(process.env.DISPATCH_INTERVAL_MS ?? 2000);
    this.timer = setInterval(() => void this.dispatch().catch((e: Error) => this.logger.error(e.message)), every);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // The signing secret is generated here and returned only by this call; it is stored encrypted.
  async createEndpoint(tenantId: string, url: string) {
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    const { id, url: storedUrl } = await this.db.withTenant(tenantId, async (q) => {
      const { rows } = await q.query<{ id: string; url: string }>(
        `INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, $2) RETURNING id, url`,
        [tenantId, url],
      );
      const endpoint = rows[0];
      const sealed = sealSecret(secret, this.key, webhookSecretAad(tenantId, String(endpoint.id)));
      await q.query(
        `INSERT INTO webhook_secrets (tenant_id, endpoint_id, ciphertext, nonce, auth_tag) VALUES ($1, $2, $3, $4, $5)`,
        [tenantId, endpoint.id, sealed.ciphertext, sealed.nonce, sealed.tag],
      );
      return endpoint;
    });
    return { id, url: storedUrl, secret };
  }

  async listEndpoints(tenantId: string) {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query(`SELECT id, url FROM webhook_endpoints WHERE tenant_id = $1`, [tenantId]),
    );
    return rows;
  }

  async dispatch(): Promise<number> {
    const { rows } = await this.workerDb.queue<OutboxRow>(
      `SELECT id, tenant_id, type, payload FROM outbox WHERE delivered_at IS NULL ORDER BY id LIMIT 50`,
    );
    for (const msg of rows) {
      await this.workerDb.queue(`UPDATE outbox SET delivered_at = now() WHERE id = $1`, [msg.id]);
      const { rows: endpoints } = await this.workerDb.withTenant(msg.tenant_id, (q) =>
        q.query<{ id: string; url: string; ciphertext: Buffer; nonce: Buffer; auth_tag: Buffer }>(
          `SELECT e.id, e.url, s.ciphertext, s.nonce, s.auth_tag
             FROM webhook_endpoints e
             JOIN webhook_secrets s ON s.tenant_id = e.tenant_id AND s.endpoint_id = e.id AND s.expires_at IS NULL
            WHERE e.tenant_id = $1`,
          [msg.tenant_id],
        ),
      );
      for (const ep of endpoints) {
        let secret: string;
        try {
          secret = openSecret(
            { ciphertext: ep.ciphertext, nonce: ep.nonce, tag: ep.auth_tag },
            this.key,
            webhookSecretAad(msg.tenant_id, String(ep.id)),
          );
        } catch {
          this.logger.warn(`webhook endpoint ${ep.id}: secret cannot be decrypted, delivery skipped`);
          continue;
        }
        const body = JSON.stringify({ id: msg.id, type: msg.type, data: msg.payload });
        try {
          await fetch(ep.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-meterflow-signature': sign(secret, body) },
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
