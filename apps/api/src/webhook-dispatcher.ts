import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { sign } from '@meterflow/billing-core';
import { WEBHOOK_DELIVERY_CONFIG, WEBHOOK_SECRET_KEY, WebhookDeliveryConfig } from './config';
import { openSecret, webhookSecretAad } from './secret-box';
import { retryDelaySeconds } from './webhook-retry';
import { WorkerDb } from './worker-db';

interface DueDelivery {
  id: string;
  tenant_id: string;
  endpoint_id: string;
  attempts: number;
  outbox_id: string;
  type: string;
  payload: unknown;
}

interface EndpointRow {
  url: string;
  ciphertext: Buffer;
  nonce: Buffer;
  auth_tag: Buffer;
}

type FailureCode = 'http_status' | 'connection_failed' | 'secret_unavailable';

type Outcome = { ok: true; httpStatus: number } | { ok: false; code: FailureCode; httpStatus: number | null };

/**
 * Sends the webhook messages. A delivery counts as delivered only after the receiver answered 2xx; any other
 * outcome is recorded and the delivery is retried later with backoff. Each endpoint has its own delivery of a
 * message, so one failing receiver never makes another receive the message again.
 */
@Injectable()
export class WebhookDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookDispatcher.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly workerDb: WorkerDb,
    @Inject(WEBHOOK_SECRET_KEY) private readonly key: Buffer,
    @Inject(WEBHOOK_DELIVERY_CONFIG) private readonly config: WebhookDeliveryConfig,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(
      () => void this.dispatchOnce().catch((e: Error) => this.logger.error(e.message)),
      this.config.pollIntervalMs,
    );
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Handles the deliveries that are due, one after another; returns how many it handled. */
  async dispatchOnce(): Promise<number> {
    const { rows } = await this.workerDb.queue<DueDelivery>(
      `SELECT d.id, d.tenant_id, d.endpoint_id, d.attempts, o.id AS outbox_id, o.type, o.payload
         FROM webhook_deliveries d
         JOIN outbox o ON o.tenant_id = d.tenant_id AND o.id = d.outbox_id
        WHERE d.status = 'pending' AND d.next_attempt_at <= now()
        ORDER BY d.next_attempt_at, d.id
        LIMIT 50`,
    );
    for (const delivery of rows) {
      const outcome = await this.send(delivery);
      await this.record(delivery, outcome);
    }
    return rows.length;
  }

  private async send(delivery: DueDelivery): Promise<Outcome> {
    const { rows } = await this.workerDb.withTenant(delivery.tenant_id, (q) =>
      q.query<EndpointRow>(
        `SELECT e.url, s.ciphertext, s.nonce, s.auth_tag
           FROM webhook_endpoints e
           JOIN webhook_secrets s ON s.tenant_id = e.tenant_id AND s.endpoint_id = e.id AND s.expires_at IS NULL
          WHERE e.tenant_id = $1 AND e.id = $2`,
        [delivery.tenant_id, delivery.endpoint_id],
      ),
    );
    const endpoint = rows[0];
    let secret: string | undefined;
    if (endpoint) {
      try {
        secret = openSecret(
          { ciphertext: endpoint.ciphertext, nonce: endpoint.nonce, tag: endpoint.auth_tag },
          this.key,
          webhookSecretAad(delivery.tenant_id, String(delivery.endpoint_id)),
        );
      } catch {
        secret = undefined;
      }
    }
    if (endpoint === undefined || secret === undefined) {
      this.logger.warn(`webhook endpoint ${delivery.endpoint_id}: secret cannot be decrypted, delivery skipped`);
      return { ok: false, code: 'secret_unavailable', httpStatus: null };
    }

    const body = JSON.stringify({ id: String(delivery.outbox_id), type: delivery.type, data: delivery.payload });
    try {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-meterflow-signature': sign(secret, body) },
        body,
      });
      await res.body?.cancel();
      if (res.status >= 200 && res.status < 300) return { ok: true, httpStatus: res.status };
      return { ok: false, code: 'http_status', httpStatus: res.status };
    } catch {
      return { ok: false, code: 'connection_failed', httpStatus: null };
    }
  }

  private async record(delivery: DueDelivery, outcome: Outcome): Promise<void> {
    if (outcome.ok) {
      await this.workerDb.withTenant(delivery.tenant_id, (q) =>
        q.query(
          `UPDATE webhook_deliveries
              SET status = 'succeeded', delivered_at = now(), attempts = attempts + 1, http_status = $3, last_error = NULL
            WHERE tenant_id = $1 AND id = $2 AND status = 'pending'`,
          [delivery.tenant_id, delivery.id, outcome.httpStatus],
        ),
      );
      return;
    }
    const delay = retryDelaySeconds(delivery.attempts + 1);
    await this.workerDb.withTenant(delivery.tenant_id, (q) =>
      q.query(
        `UPDATE webhook_deliveries
            SET attempts = attempts + 1, http_status = $3, last_error = $4,
                next_attempt_at = now() + make_interval(secs => $5::int)
          WHERE tenant_id = $1 AND id = $2 AND status = 'pending'`,
        [delivery.tenant_id, delivery.id, outcome.httpStatus, outcome.code, delay],
      ),
    );
    const status = outcome.httpStatus === null ? '' : ` (HTTP ${outcome.httpStatus})`;
    this.logger.warn(`delivery ${delivery.id} to endpoint ${delivery.endpoint_id} failed: ${outcome.code}${status}`);
  }
}
