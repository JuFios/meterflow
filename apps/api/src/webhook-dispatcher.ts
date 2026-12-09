import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { signWebhook } from '@meterflow/billing-core';
import { WEBHOOK_DELIVERY_CONFIG, WEBHOOK_SECRET_KEY, WebhookDeliveryConfig } from './config';
import { openSecret, webhookSecretAad } from './secret-box';
import { DestinationPolicy, WEBHOOK_DESTINATION_POLICY, checkEndpointUrl } from './webhook-destination';
import { retryDelaySeconds } from './webhook-retry';
import { postWebhook } from './webhook-sender';
import { WorkerDb } from './worker-db';

/** How long a claimed delivery belongs to the dispatcher that claimed it. Longer than any attempt may take. */
export const LEASE_SECONDS = 60;

/**
 * Attempts a delivery gets before it is dead. With the backoff of `retryDelaySeconds` the last one comes about
 * 4.5 to 9 hours after the first, long enough to ride out a receiver that is down overnight.
 */
export const MAX_ATTEMPTS = 15;

/**
 * Makes dead the deliveries whose dispatcher died during their last allowed attempt: no attempts left and a lease
 * that expired. Such a delivery always still holds its lease (only a recorded result clears it), so the statement
 * reads the small index of leased deliveries instead of every pending one. $1 is MAX_ATTEMPTS.
 */
export const DEAD_SWEEP_SQL = `UPDATE webhook_deliveries
    SET status = 'dead', lease_token = NULL, lease_expires_at = NULL
  WHERE status = 'pending' AND lease_token IS NOT NULL AND attempts >= $1 AND lease_expires_at <= now()`;

interface ClaimedDelivery {
  id: string;
  tenant_id: string;
  endpoint_id: string;
  /** Attempts including the one just claimed. */
  attempts: number;
  lease_token: string;
  outbox_id: string;
  /** The message's id for receivers: the same on every attempt and every endpoint. */
  webhook_id: string;
  type: string;
  payload: unknown;
  message_created_at: Date;
  /** The database's clock at the claim, in unix seconds: the signature's timestamp. */
  now_seconds: string;
}

interface SecretRow {
  url: string;
  /** The secret without an expiry; at most one per endpoint. */
  current: boolean;
  ciphertext: Buffer;
  nonce: Buffer;
  auth_tag: Buffer;
}

/**
 * The codes a failed attempt is recorded with, in `webhook_attempts.error` and `webhook_deliveries.last_error`. Both
 * columns have a CHECK with this list; a test compares them, so a new code needs a migration.
 */
export const DELIVERY_ERROR_CODES = [
  'http_status',
  'timeout',
  'connection_failed',
  'dns_failed',
  'forbidden_destination',
  'invalid_response',
  'secret_unavailable',
] as const;

type FailureCode = (typeof DELIVERY_ERROR_CODES)[number];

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

  /**
   * Runs a pass, then the next one once it finished: passes never overlap. After a full batch more deliveries are
   * probably due, so the next pass starts at once; otherwise it waits `pollIntervalMs`.
   */
  onModuleInit(): void {
    this.logger.log('webhook dispatcher started');
    const tick = (): void => {
      let claimed = 0;
      this.running = this.dispatchOnce()
        .then((n) => {
          claimed = n;
        })
        .catch((e: Error) => this.logger.error(`dispatch failed: ${e.message}`))
        .finally(() => {
          this.running = undefined;
          const wait = claimed >= this.config.batchSize ? 0 : this.config.pollIntervalMs;
          if (!this.stopped) this.timer = setTimeout(tick, wait);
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
   * Outside any tenant scope. First, a delivery whose dispatcher died during its last allowed attempt (no valid lease,
   * no attempts left) becomes dead. Then one statement locks up to `batchSize` due deliveries that no valid lease
   * holds and that have attempts left, skipping rows another dispatcher is locking at this moment, and gives each a
   * new lease. The attempt is counted here, so an attempt whose dispatcher died still counts.
   */
  private async claim(): Promise<ClaimedDelivery[]> {
    await this.workerDb.queue(DEAD_SWEEP_SQL, [MAX_ATTEMPTS]);
    const { rows } = await this.workerDb.queue<ClaimedDelivery>(
      `WITH due AS (
         SELECT id FROM webhook_deliveries
          WHERE status = 'pending' AND next_attempt_at <= now() AND attempts < $3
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
       SELECT l.id, l.tenant_id, l.endpoint_id, l.attempts, l.lease_token, l.outbox_id, o.webhook_id, o.type,
              o.payload, o.created_at AS message_created_at, floor(extract(epoch FROM now()))::bigint AS now_seconds
         FROM leased l
         JOIN outbox o ON o.tenant_id = l.tenant_id AND o.id = l.outbox_id`,
      [this.config.batchSize, LEASE_SECONDS, MAX_ATTEMPTS],
    );
    return rows;
  }

  private async attempt(delivery: ClaimedDelivery): Promise<void> {
    const started = performance.now();
    const outcome = await this.send(delivery);
    await this.record(delivery, outcome, Math.round(performance.now() - started));
  }

  /**
   * The endpoint's URL and every secret valid now, the current one first: during a rotation the message is signed
   * with both, so receivers holding either secret can verify it. Null when the current secret is missing, cannot be
   * decrypted or is empty; the message is then not sent at all, rather than unsigned or signed with a key anyone
   * could compute. A previous secret that is unusable is left out, so rotating away from a broken secret works at
   * once.
   */
  private async endpoint(delivery: ClaimedDelivery): Promise<{ url: string; secrets: string[] } | null> {
    const { rows } = await this.workerDb.withTenant(delivery.tenant_id, (q) =>
      q.query<SecretRow>(
        `SELECT e.url, s.ciphertext, s.nonce, s.auth_tag, s.expires_at IS NULL AS current
           FROM webhook_endpoints e
           JOIN webhook_secrets s ON s.tenant_id = e.tenant_id AND s.endpoint_id = e.id
          WHERE e.tenant_id = $1 AND e.id = $2 AND (s.expires_at IS NULL OR s.expires_at > now())
          ORDER BY s.expires_at DESC NULLS FIRST`,
        [delivery.tenant_id, delivery.endpoint_id],
      ),
    );
    if (rows.length === 0 || !rows[0].current) return null;
    const secrets: string[] = [];
    for (const row of rows) {
      let secret = '';
      try {
        secret = openSecret(
          { ciphertext: row.ciphertext, nonce: row.nonce, tag: row.auth_tag },
          this.key,
          webhookSecretAad(delivery.tenant_id, String(delivery.endpoint_id)),
        );
      } catch {
        secret = '';
      }
      if (secret !== '') secrets.push(secret);
      else if (row.current) return null;
    }
    return { url: rows[0].url, secrets };
  }

  private async send(delivery: ClaimedDelivery): Promise<Outcome> {
    const endpoint = await this.endpoint(delivery);
    if (endpoint === null) {
      this.logger.warn(`webhook endpoint ${delivery.endpoint_id}: secret cannot be decrypted, delivery skipped`);
      return { ok: false, code: 'secret_unavailable', httpStatus: null };
    }

    const body = JSON.stringify({
      id: delivery.webhook_id,
      type: delivery.type,
      createdAt: delivery.message_created_at.toISOString(),
      data: delivery.payload,
    });
    // The stored URL is checked again: it may predate the checks or have been stored under a looser policy.
    const check = checkEndpointUrl(endpoint.url, this.policy);
    if (!check.ok) return { ok: false, code: 'forbidden_destination', httpStatus: null };
    // The deadline covers connecting and the receiver's status line and headers. Redirects are not followed and the
    // body of the answer is not read: the status decides, so a receiver that answers slowly or at length cannot hold
    // the attempt.
    const result = await postWebhook(
      check.url,
      {
        'content-type': 'application/json',
        'user-agent': 'MeterFlow-Webhooks/1',
        'x-meterflow-webhook-id': delivery.webhook_id,
        // Signed afresh on every attempt: the timestamp lets a receiver refuse a request replayed later.
        'x-meterflow-signature': signWebhook(body, endpoint.secrets, Number(delivery.now_seconds)),
      },
      body,
      { timeoutMs: this.config.timeoutMs, policy: this.policy },
    );
    if ('error' in result) return { ok: false, code: result.error, httpStatus: null };
    if (result.status >= 200 && result.status < 300) return { ok: true, httpStatus: result.status };
    return { ok: false, code: 'http_status', httpStatus: result.status };
  }

  /**
   * Writes the result in the delivery's tenant scope, only while this dispatcher still holds the lease. A result
   * that arrives after the lease expired is dropped: another dispatcher may have claimed the delivery since. The
   * attempt is logged either way, in the same transaction: it was made. A failure of the last allowed attempt makes
   * the delivery dead; any other failure schedules the next attempt after the backoff. The attempt's start is the
   * database's clock less the measured duration, so all times of a delivery come from one clock.
   */
  private async record(delivery: ClaimedDelivery, outcome: Outcome, durationMs: number): Promise<void> {
    const lastAttempt = delivery.attempts >= MAX_ATTEMPTS;
    const result = await this.workerDb.withTenant(delivery.tenant_id, async (q) => {
      await q.query(
        `INSERT INTO webhook_attempts (tenant_id, delivery_id, started_at, duration_ms, http_status, error)
         VALUES ($1, $2, now() - $3::integer * interval '1 millisecond', $3, $4, $5)`,
        [delivery.tenant_id, delivery.id, durationMs, outcome.httpStatus, outcome.ok ? null : outcome.code],
      );
      if (outcome.ok) {
        return q.query(
          `UPDATE webhook_deliveries
              SET status = 'succeeded', delivered_at = now(), http_status = $4, last_error = NULL,
                  lease_token = NULL, lease_expires_at = NULL
            WHERE tenant_id = $1 AND id = $2 AND lease_token = $3`,
          [delivery.tenant_id, delivery.id, delivery.lease_token, outcome.httpStatus],
        );
      }
      if (lastAttempt) {
        return q.query(
          `UPDATE webhook_deliveries
              SET status = 'dead', http_status = $4, last_error = $5, lease_token = NULL, lease_expires_at = NULL
            WHERE tenant_id = $1 AND id = $2 AND lease_token = $3`,
          [delivery.tenant_id, delivery.id, delivery.lease_token, outcome.httpStatus, outcome.code],
        );
      }
      return q.query(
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
      );
    });
    if (result.rowCount === 0) {
      this.logger.warn(`delivery ${delivery.id}: lease expired before the result was recorded; result dropped`);
    }
    if (!outcome.ok) {
      const status = outcome.httpStatus === null ? '' : ` (HTTP ${outcome.httpStatus})`;
      const fate = lastAttempt ? ', no attempts left' : '';
      this.logger.warn(
        `delivery ${delivery.id} to endpoint ${delivery.endpoint_id} failed: ${outcome.code}${status}${fate}`,
      );
    }
  }
}
