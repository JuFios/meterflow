import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { sign } from '@meterflow/billing-core';
import { WEBHOOK_DELIVERY_CONFIG, WEBHOOK_SECRET_KEY, WebhookDeliveryConfig } from './config';
import { openSecret, webhookSecretAad } from './secret-box';
import { DestinationPolicy, WEBHOOK_DESTINATION_POLICY, checkEndpointUrl } from './webhook-destination';
import { retryDelaySeconds } from './webhook-retry';
import { postWebhook } from './webhook-sender';
import { WorkerDb } from './worker-db';

/** How long a claimed delivery belongs to the dispatcher that claimed it. Longer than any attempt may take. */
export const LEASE_SECONDS = 60;

interface ClaimedDelivery {
  id: string;
  tenant_id: string;
  endpoint_id: string;
  /** Attempts including the one just claimed. */
  attempts: number;
  lease_token: string;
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

type FailureCode =
  | 'http_status'
  | 'timeout'
  | 'connection_failed'
  | 'dns_failed'
  | 'forbidden_destination'
  | 'invalid_response'
  | 'secret_unavailable';

type Outcome = { ok: true; httpStatus: number } | { ok: false; code: FailureCode; httpStatus: number | null };

/**
 * Sends the webhook messages. A delivery counts as delivered only after the receiver answered 2xx; any other
 * outcome is recorded and the delivery is retried later with backoff. Each endpoint has its own delivery of a
 * message, so one failing receiver never makes another receive the message again.
 *
 * Any number of dispatchers may run, in one process or in several. Each pass claims a batch of due deliveries with a
 * lease (`claim`), sends them outside any transaction, each within a deadline, and records each result only if it
 * still holds the lease (`record`). A delivery is therefore sent by one dispatcher at a time; it is sent again only
 * after its lease expired, when the dispatcher holding it stalled or died before recording a result.
 */
@Injectable()
export class WebhookDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookDispatcher.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<unknown>;
  private stopped = false;

  constructor(
    private readonly workerDb: WorkerDb,
    @Inject(WEBHOOK_SECRET_KEY) private readonly key: Buffer,
    @Inject(WEBHOOK_DELIVERY_CONFIG) private readonly config: WebhookDeliveryConfig,
    @Inject(WEBHOOK_DESTINATION_POLICY) private readonly policy: DestinationPolicy,
  ) {}

  /** Runs a pass, then waits `pollIntervalMs` after it finished before the next one: passes never overlap. */
  onModuleInit(): void {
    const tick = (): void => {
      this.running = this.dispatchOnce()
        .catch((e: Error) => this.logger.error(`dispatch failed: ${e.message}`))
        .finally(() => {
          this.running = undefined;
          if (!this.stopped) this.timer = setTimeout(tick, this.config.pollIntervalMs);
        });
    };
    this.timer = setTimeout(tick, this.config.pollIntervalMs);
  }

  /** Stops scheduling passes and waits for the running one, so its results are recorded before the pool closes. */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }

  /** Claims the deliveries that are due, sends them at once and records each result; returns how many it claimed. */
  async dispatchOnce(): Promise<number> {
    const claimed = await this.claim();
    const results = await Promise.allSettled(claimed.map((d) => this.attempt(d)));
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        this.logger.error(`delivery ${claimed[i].id}: ${(result.reason as Error).message}`);
      }
    }
    return claimed.length;
  }

  /**
   * One statement, outside any tenant scope: locks up to `batchSize` due deliveries that no valid lease holds,
   * skipping rows another dispatcher is locking at this moment, and gives each a new lease. The attempt is counted
   * here, so an attempt whose dispatcher died still counts.
   */
  private async claim(): Promise<ClaimedDelivery[]> {
    const { rows } = await this.workerDb.queue<ClaimedDelivery>(
      `WITH due AS (
         SELECT id FROM webhook_deliveries
          WHERE status = 'pending' AND next_attempt_at <= now()
            AND (lease_expires_at IS NULL OR lease_expires_at <= now())
          ORDER BY next_attempt_at, id
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       ), leased AS (
         UPDATE webhook_deliveries d
            SET lease_token = gen_random_uuid(),
                lease_expires_at = now() + make_interval(secs => $2),
                attempts = d.attempts + 1
           FROM due
          WHERE d.id = due.id
         RETURNING d.id, d.tenant_id, d.endpoint_id, d.attempts, d.lease_token, d.outbox_id
       )
       SELECT l.id, l.tenant_id, l.endpoint_id, l.attempts, l.lease_token, l.outbox_id, o.type, o.payload
         FROM leased l
         JOIN outbox o ON o.tenant_id = l.tenant_id AND o.id = l.outbox_id`,
      [this.config.batchSize, LEASE_SECONDS],
    );
    return rows;
  }

  private async attempt(delivery: ClaimedDelivery): Promise<void> {
    const outcome = await this.send(delivery);
    await this.record(delivery, outcome);
  }

  private async send(delivery: ClaimedDelivery): Promise<Outcome> {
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
    // The stored URL is checked again: it may predate the checks or have been stored under a looser policy.
    const check = checkEndpointUrl(endpoint.url, this.policy);
    if (!check.ok) return { ok: false, code: 'forbidden_destination', httpStatus: null };
    // The deadline covers connecting and the receiver's status line and headers. Redirects are not followed and the
    // body of the answer is not read: the status decides, so a receiver that answers slowly or at length cannot hold
    // the attempt.
    const result = await postWebhook(
      check.url,
      { 'content-type': 'application/json', 'x-meterflow-signature': sign(secret, body) },
      body,
      { timeoutMs: this.config.timeoutMs, policy: this.policy },
    );
    if ('error' in result) return { ok: false, code: result.error, httpStatus: null };
    if (result.status >= 200 && result.status < 300) return { ok: true, httpStatus: result.status };
    return { ok: false, code: 'http_status', httpStatus: result.status };
  }

  /**
   * Writes the result in the delivery's tenant scope, only while this dispatcher still holds the lease. A result
   * that arrives after the lease expired is dropped: another dispatcher may have claimed the delivery since.
   */
  private async record(delivery: ClaimedDelivery, outcome: Outcome): Promise<void> {
    const result = await this.workerDb.withTenant(delivery.tenant_id, (q) =>
      outcome.ok
        ? q.query(
            `UPDATE webhook_deliveries
                SET status = 'succeeded', delivered_at = now(), http_status = $4, last_error = NULL,
                    lease_token = NULL, lease_expires_at = NULL
              WHERE tenant_id = $1 AND id = $2 AND lease_token = $3`,
            [delivery.tenant_id, delivery.id, delivery.lease_token, outcome.httpStatus],
          )
        : q.query(
            `UPDATE webhook_deliveries
                SET http_status = $4, last_error = $5, next_attempt_at = now() + make_interval(secs => $6),
                    lease_token = NULL, lease_expires_at = NULL
              WHERE tenant_id = $1 AND id = $2 AND lease_token = $3`,
            [
              delivery.tenant_id,
              delivery.id,
              delivery.lease_token,
              outcome.httpStatus,
              outcome.code,
              retryDelaySeconds(delivery.attempts),
            ],
          ),
    );
    if (result.rowCount === 0) {
      this.logger.warn(`delivery ${delivery.id}: lease expired before the result was recorded; result dropped`);
    }
    if (!outcome.ok) {
      const status = outcome.httpStatus === null ? '' : ` (HTTP ${outcome.httpStatus})`;
      this.logger.warn(`delivery ${delivery.id} to endpoint ${delivery.endpoint_id} failed: ${outcome.code}${status}`);
    }
  }
}
