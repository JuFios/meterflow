import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { signWebhook } from '@meterflow/billing-core';
import { WEBHOOK_DELIVERY_CONFIG, WEBHOOK_SECRET_KEY, WebhookDeliveryConfig } from './config';
import { DeliveryMetrics } from './metrics';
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

/**
 * Claims of all dispatchers take this transaction-scoped advisory lock first, as a statement of its own, so they run
 * one at a time and each one's snapshot already holds the leases the previous claim committed. Overlapping claims
 * mostly keep the cap without it – each takes a prefix of the same per-endpoint order, and rows another claim locked
 * or just leased drop out – but a lease that expires between two snapshots, or claims whose `now()` differ, could let
 * them pass it together. A claim is one short statement, so waiting for the lock is brief.
 *
 * The same statement turns JIT off for the rest of the transaction. The planner's estimates for a large deliveries
 * table pass `jit_above_cost`, and compiling the claim's plan took 15-22 ms on the bench data while running it took
 * 0.1-0.9 ms, every claim and behind the lock. Service sessions already plan without JIT (`SERVICE_PLANNER`); the
 * claim keeps its own setting because a deployment's connection options may turn JIT back on for the session.
 */
const CLAIM_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('webhook-claim', 0)),
                                set_config('jit', 'off', true)`;

/**
 * Leases up to $1 due deliveries for $2 seconds, counting the attempt. $3 is MAX_ATTEMPTS, $4 the per-endpoint cap.
 *
 * `endpoints` walks the distinct endpoints that have pending deliveries with one index probe each (a loose index scan
 * on `webhook_deliveries_endpoint_queue_idx`). `busy` and `tenant_busy` count the deliveries under a valid lease, the
 * ones in flight now, per endpoint and per tenant. From every endpoint `candidates` takes its earliest due deliveries
 * that no valid lease holds, at most the cap less what is in flight and never more than $1 (a later one could not be
 * picked: $1 of its tenant would rank before it), each with the endpoint's load if it were sent too: in flight plus its
 * place in the endpoint's queue. `ranked` does the same per tenant, taking each tenant's candidates from its least
 * loaded endpoint first. The $1 candidates with the lowest tenant load are locked and leased; ties go to the less
 * loaded endpoint, then to the earlier due. So a free slot goes to the tenant with the fewest deliveries in flight and,
 * within it, to the endpoint with the fewest: a tenant whose receivers do not answer fills every slot while no other
 * tenant has due deliveries, but a tenant with fewer deliveries in flight is served from the slots that free next
 * instead of waiting for that backlog. Within an endpoint deliveries are still claimed in the order they fell due;
 * across endpoints and tenants a later delivery can pass an earlier one.
 */
const CLAIM_SQL = `WITH RECURSIVE endpoints AS (
    (SELECT endpoint_id FROM webhook_deliveries WHERE status = 'pending' ORDER BY endpoint_id LIMIT 1)
    UNION ALL
    SELECT (SELECT d.endpoint_id FROM webhook_deliveries d
             WHERE d.status = 'pending' AND d.endpoint_id > e.endpoint_id
             ORDER BY d.endpoint_id LIMIT 1)
      FROM endpoints e
     WHERE e.endpoint_id IS NOT NULL
  ), busy AS (
    SELECT endpoint_id, count(*)::int AS n FROM webhook_deliveries
     WHERE status = 'pending' AND lease_token IS NOT NULL AND lease_expires_at > now()
     GROUP BY endpoint_id
  ), tenant_busy AS (
    SELECT tenant_id, count(*)::int AS n FROM webhook_deliveries
     WHERE status = 'pending' AND lease_token IS NOT NULL AND lease_expires_at > now()
     GROUP BY tenant_id
  ), candidates AS (
    SELECT c.id, c.tenant_id, c.next_attempt_at, coalesce(b.n, 0) + c.place AS endpoint_load
      FROM endpoints e
      LEFT JOIN busy b ON b.endpoint_id = e.endpoint_id
      CROSS JOIN LATERAL (
        SELECT d.id, d.tenant_id, d.next_attempt_at, row_number() OVER (ORDER BY d.next_attempt_at, d.id) AS place
          FROM webhook_deliveries d
         WHERE d.endpoint_id = e.endpoint_id AND d.status = 'pending' AND d.next_attempt_at <= now()
           AND d.attempts < $3 AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= now())
         ORDER BY d.next_attempt_at, d.id
         LIMIT least(greatest($4 - coalesce(b.n, 0), 0), $1)
      ) c
     WHERE e.endpoint_id IS NOT NULL
  ), ranked AS (
    SELECT c.id, c.next_attempt_at, c.endpoint_load,
           coalesce(t.n, 0)
             + row_number() OVER (PARTITION BY c.tenant_id ORDER BY c.endpoint_load, c.next_attempt_at, c.id)
             AS tenant_load
      FROM candidates c
      LEFT JOIN tenant_busy t ON t.tenant_id = c.tenant_id
  ), due AS (
    SELECT d.id FROM webhook_deliveries d
      JOIN (SELECT id FROM ranked ORDER BY tenant_load, endpoint_load, next_attempt_at, id LIMIT $1) pick
        ON pick.id = d.id
     WHERE d.status = 'pending' AND d.next_attempt_at <= now() AND d.attempts < $3
       AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= now())
     FOR UPDATE OF d SKIP LOCKED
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
    JOIN outbox o ON o.tenant_id = l.tenant_id AND o.id = l.outbox_id`;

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
  disabled: boolean;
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
 * Any number of dispatchers may run, in one process or in several. A dispatcher keeps up to `batchSize` attempts in
 * flight: it claims due deliveries with a lease (`claim`) for its free slots, sends each outside any transaction
 * within a deadline, records each result only if it still holds the lease (`record`), and claims again for a slot as
 * soon as its attempt finished, so a slow receiver holds only its own slots. A delivery is therefore sent by one
 * dispatcher at a time; it is sent again only after its lease expired, when the dispatcher holding it stalled or died
 * before recording a result. No endpoint has more than `endpointConcurrency` deliveries in flight across all
 * dispatchers, and a free slot goes to the tenant with the fewest deliveries in flight: a tenant's dead receivers
 * may take every slot while no other tenant has due deliveries, but a tenant with fewer in flight is served first
 * from the slots that free.
 */
@Injectable()
export class WebhookDispatcher implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WebhookDispatcher.name);
  /** The next look for due deliveries when no attempt finishes first. */
  private timer?: NodeJS.Timeout;
  /** The claim running now, including starting its attempts; at most one at a time. */
  private claiming?: Promise<void>;
  /** A slot freed while a claim was running: claim again once it is done. */
  private refill = false;
  private readonly inFlight = new Set<Promise<void>>();
  private stopped = false;

  constructor(
    private readonly workerDb: WorkerDb,
    @Inject(WEBHOOK_SECRET_KEY) private readonly key: Buffer,
    @Inject(WEBHOOK_DELIVERY_CONFIG) private readonly config: WebhookDeliveryConfig,
    @Inject(WEBHOOK_DESTINATION_POLICY) private readonly policy: DestinationPolicy,
    private readonly metrics: DeliveryMetrics,
  ) {}

  /**
   * Starts sending: the first claim comes after `pollIntervalMs`, then `fill` keeps the slots busy. Nest runs this
   * hook only once every module has initialised, so a worker whose start fails (its metrics port taken) sends nothing.
   */
  onApplicationBootstrap(): void {
    this.logger.log('webhook dispatcher started');
    this.wait();
  }

  /**
   * Stops claiming and waits for the claim running now and every attempt in flight, deliveries that claim leased
   * included, so their results are recorded before the pool closes.
   */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.claiming;
    await Promise.allSettled([...this.inFlight]);
  }

  private wait(): void {
    clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.fill();
    }, this.config.pollIntervalMs);
  }

  /**
   * Claims deliveries for the free slots and starts their attempts. Every attempt that finishes claims again at once:
   * its slot is free, and its endpoint may have more due deliveries that the cap held back. When a claim found fewer
   * due deliveries than free slots and no attempt finishes, the dispatcher looks again after `pollIntervalMs`, which
   * is how deliveries that became due meanwhile are found. At most one claim runs at a time.
   */
  private fill(): void {
    if (this.stopped) return;
    if (this.claiming) {
      this.refill = true;
      return;
    }
    const free = this.config.batchSize - this.inFlight.size;
    if (free <= 0) return;
    this.refill = false;
    this.claiming = this.claim(free)
      .then((claimed) => {
        for (const delivery of claimed) this.start(delivery);
        return claimed.length;
      })
      .catch((e: Error) => {
        this.logger.error(`claiming deliveries failed: ${e.message}`);
        return 0;
      })
      .then((claimed) => {
        this.claiming = undefined;
        if (this.refill) this.fill();
        else if (claimed < free) this.wait();
      });
  }

  private start(delivery: ClaimedDelivery): void {
    const attempt: Promise<void> = this.attempt(delivery)
      .catch((e: Error) => this.logger.error(`delivery ${delivery.id}: ${e.message}`))
      .finally(() => {
        this.inFlight.delete(attempt);
        this.fill();
      });
    this.inFlight.add(attempt);
  }

  /**
   * One pass for tests and tools: claims up to `batchSize` due deliveries, sends them at once and records each result;
   * returns how many it claimed. Not used together with the running loop.
   */
  async dispatchOnce(): Promise<number> {
    const claimed = await this.claim(this.config.batchSize);
    const results = await Promise.allSettled(claimed.map((d) => this.attempt(d)));
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        this.logger.error(`delivery ${claimed[i].id}: ${(result.reason as Error).message}`);
      }
    }
    return claimed.length;
  }

  /**
   * Outside any tenant scope, in one transaction behind the claim lock. First, a delivery whose dispatcher died during
   * its last allowed attempt (no valid lease, no attempts left) becomes dead. Then `CLAIM_SQL` leases up to `limit` due
   * deliveries within each endpoint's cap, skipping rows a recording transaction is locking at this moment. The
   * attempt is counted here, so an attempt whose dispatcher died still counts.
   */
  private async claim(limit: number): Promise<ClaimedDelivery[]> {
    const { swept, rows } = await this.workerDb.transaction(async (q) => {
      await q.query(CLAIM_LOCK_SQL);
      const sweep = await q.query(DEAD_SWEEP_SQL, [MAX_ATTEMPTS]);
      const claimed = await q.query<ClaimedDelivery>(CLAIM_SQL, [
        limit,
        LEASE_SECONDS,
        MAX_ATTEMPTS,
        this.config.endpointConcurrency,
      ]);
      return { swept: sweep.rowCount ?? 0, rows: claimed.rows };
    });
    // Counted once the transaction committed, so a claim that rolled back counts nothing.
    if (swept > 0) this.metrics.deliveries.inc({ outcome: 'dead' }, swept);
    return rows;
  }

  private async attempt(delivery: ClaimedDelivery): Promise<void> {
    const started = performance.now();
    const outcome = await this.send(delivery);
    if (outcome === 'cancelled') return this.cancel(delivery);
    await this.record(delivery, outcome, Math.round(performance.now() - started));
  }

  /**
   * Cancels, without sending, a delivery whose endpoint was disabled after the delivery was written (its message
   * committed while the disable was in flight). Nothing was sent, so no attempt is logged. Only while this
   * dispatcher holds the lease, like any result.
   */
  private async cancel(delivery: ClaimedDelivery): Promise<void> {
    const result = await this.workerDb.withTenant(delivery.tenant_id, (q) =>
      q.query(
        `UPDATE webhook_deliveries SET status = 'cancelled', lease_token = NULL, lease_expires_at = NULL
          WHERE tenant_id = $1 AND id = $2 AND lease_token = $3`,
        [delivery.tenant_id, delivery.id, delivery.lease_token],
      ),
    );
    if (result.rowCount === 0) return;
    this.metrics.deliveries.inc({ outcome: 'cancelled' });
    this.logger.log({
      msg: `delivery ${delivery.id} cancelled: endpoint ${delivery.endpoint_id} is disabled`,
      tenantId: delivery.tenant_id,
    });
  }

  /**
   * The endpoint's URL and every secret valid now, the current one first: during a rotation the message is signed
   * with both, so receivers holding either secret can verify it. Null when the current secret is missing, cannot be
   * decrypted or is empty; the message is then not sent at all, rather than unsigned or signed with a key anyone
   * could compute. A previous secret that is unusable is left out, so rotating away from a broken secret works at
   * once. 'disabled' when the endpoint was disabled after the delivery was written.
   */
  private async endpoint(delivery: ClaimedDelivery): Promise<{ url: string; secrets: string[] } | 'disabled' | null> {
    const { rows } = await this.workerDb.withTenant(delivery.tenant_id, (q) =>
      q.query<SecretRow>(
        `SELECT e.url, e.disabled_at IS NOT NULL AS disabled,
                s.ciphertext, s.nonce, s.auth_tag, s.ciphertext IS NOT NULL AND s.expires_at IS NULL AS current
           FROM webhook_endpoints e
           LEFT JOIN webhook_secrets s ON s.tenant_id = e.tenant_id AND s.endpoint_id = e.id
                                      AND (s.expires_at IS NULL OR s.expires_at > now())
          WHERE e.tenant_id = $1 AND e.id = $2
          ORDER BY s.expires_at DESC NULLS FIRST`,
        [delivery.tenant_id, delivery.endpoint_id],
      ),
    );
    // Checked before the secrets: disabling an endpoint also expires them.
    if (rows.length > 0 && rows[0].disabled) return 'disabled';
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

  private async send(delivery: ClaimedDelivery): Promise<Outcome | 'cancelled'> {
    const endpoint = await this.endpoint(delivery);
    if (endpoint === 'disabled') return 'cancelled';
    if (endpoint === null) {
      this.logger.warn({
        msg: `webhook endpoint ${delivery.endpoint_id}: secret cannot be decrypted, delivery skipped`,
        tenantId: delivery.tenant_id,
      });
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
    // The attempt was made whether or not its result can be recorded; the delivery's outcome counts only once it is.
    this.metrics.attempts.inc({ result: outcome.ok ? 'ok' : outcome.code });
    this.metrics.attemptDuration.observe(durationMs / 1000);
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
      this.logger.warn({
        msg: `delivery ${delivery.id}: lease expired or delivery cancelled before the result was recorded; dropped`,
        tenantId: delivery.tenant_id,
      });
    } else if (outcome.ok) {
      this.metrics.deliveries.inc({ outcome: 'succeeded' });
    } else if (lastAttempt) {
      this.metrics.deliveries.inc({ outcome: 'dead' });
    }
    if (!outcome.ok) {
      const status = outcome.httpStatus === null ? '' : ` (HTTP ${outcome.httpStatus})`;
      const fate = lastAttempt ? ', no attempts left' : '';
      this.logger.warn({
        msg: `delivery ${delivery.id} to endpoint ${delivery.endpoint_id} failed: ${outcome.code}${status}${fate}`,
        tenantId: delivery.tenant_id,
      });
    }
  }
}
