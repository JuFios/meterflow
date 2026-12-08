import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { CustomersService } from './customers.service';
import { Db, type Queryable } from './db';
import { instantMicros, isInstant } from './instant';

export interface Subscription {
  id: string;
  planId: string;
  startedAt: string;
  endedAt: string | null;
}

interface SubscriptionRow {
  id: string;
  plan_id: string;
  started_at: Date;
  ended_at: Date | null;
}

const MICROS_PER_DAY = 86_400_000_000n;
const MAX_PLAN_ID_LENGTH = 64;

const EFFECTIVE_AT_MESSAGE =
  'effectiveAt must be an RFC 3339 instant with an offset at midnight UTC, more than 5 minutes ahead';
const CONCURRENT_MESSAGE = 'the subscription changed concurrently; retry';

// SQLSTATE of an exclusion constraint violation and of a foreign key violation.
const EXCLUSION_VIOLATION = '23P01';
const FOREIGN_KEY_VIOLATION = '23503';

function toSubscription(row: SubscriptionRow): Subscription {
  return {
    id: String(row.id),
    planId: row.plan_id,
    startedAt: row.started_at.toISOString(),
    endedAt: row.ended_at === null ? null : row.ended_at.toISOString(),
  };
}

function validPlanId(planId: unknown): planId is string {
  return typeof planId === 'string' && planId.length >= 1 && planId.length <= MAX_PLAN_ID_LENGTH && !planId.includes('\u0000');
}

function validEffectiveAt(effectiveAt: unknown): effectiveAt is string {
  return isInstant(effectiveAt) && instantMicros(effectiveAt) % MICROS_PER_DAY === 0n;
}

@Injectable()
export class SubscriptionsService {
  constructor(
    private readonly db: Db,
    private readonly customers: CustomersService,
  ) {}

  async listPlans(tenantId: string): Promise<{ id: string; name: string | null; definition: unknown }[]> {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<{ id: string; name: string | null; definition: unknown }>(
        `SELECT id, definition ->> 'name' AS name, definition FROM plans WHERE tenant_id = $1 ORDER BY id`,
        [tenantId],
      ),
    );
    return rows;
  }

  async list(tenantId: string, customerId: string): Promise<Subscription[]> {
    await this.customers.get(tenantId, customerId);
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<SubscriptionRow>(
        `SELECT id, plan_id, started_at, ended_at FROM subscriptions
          WHERE tenant_id = $1 AND customer_id = $2 ORDER BY started_at, id`,
        [tenantId, customerId],
      ),
    );
    return rows.map(toSubscription);
  }

  /**
   * Moves the customer to `planId` from `effectiveAt`, a future UTC midnight: the subscription that covers that
   * instant ends there and a new one starts, keeping a scheduled end of the old one. Without a subscription at that
   * instant a new open-ended one starts. One transaction, serialized per customer (see `write`); the database refuses
   * overlapping rows whatever the code does.
   */
  async change(tenantId: string, customerId: string, planId: unknown, effectiveAt: unknown): Promise<Subscription> {
    await this.customers.get(tenantId, customerId);
    if (!validPlanId(planId)) throw new BadRequestException('planId must be a string of 1 to 64 characters');
    if (!validEffectiveAt(effectiveAt)) throw new BadRequestException(EFFECTIVE_AT_MESSAGE);
    return this.write(tenantId, customerId, async (q) => {
      await this.requireFuture(q, effectiveAt);
      const plan = await q.query(`SELECT 1 FROM plans WHERE tenant_id = $1 AND id = $2`, [tenantId, planId]);
      if (plan.rows.length === 0) throw new BadRequestException('unknown plan');
      const covering = await this.lockCovering(q, tenantId, customerId, effectiveAt);
      await this.refuseLaterChange(q, tenantId, customerId, effectiveAt);
      if (covering === undefined) return this.insert(q, tenantId, customerId, planId, effectiveAt, null);
      if (covering.plan_id === planId) {
        throw new ConflictException('the subscription already has this plan at effectiveAt');
      }
      await this.endCovering(q, tenantId, covering.id, effectiveAt);
      return this.insert(q, tenantId, customerId, planId, effectiveAt, covering.ended_at);
    });
  }

  /** Ends the subscription that covers `effectiveAt`, a future UTC midnight. */
  async cancel(tenantId: string, customerId: string, effectiveAt: unknown): Promise<Subscription> {
    await this.customers.get(tenantId, customerId);
    if (!validEffectiveAt(effectiveAt)) throw new BadRequestException(EFFECTIVE_AT_MESSAGE);
    return this.write(tenantId, customerId, async (q) => {
      await this.requireFuture(q, effectiveAt);
      const covering = await this.lockCovering(q, tenantId, customerId, effectiveAt);
      await this.refuseLaterChange(q, tenantId, customerId, effectiveAt);
      if (covering === undefined) throw new ConflictException('no subscription is active at effectiveAt');
      return toSubscription(await this.endCovering(q, tenantId, covering.id, effectiveAt));
    });
  }

  /**
   * Changes of one customer's subscriptions run one at a time: the transaction first takes a lock keyed by the
   * customer, and every later statement reads what the previous change committed. Without it, two changes that both
   * insert a row can each wait for the other's row in the exclusion check, and Postgres aborts one as a deadlock.
   * Writers outside the API do not take the lock; the exclusion constraint still refuses any overlap they cause.
   * Database errors are mapped here, outside the transaction callback, so the transaction has rolled back first.
   */
  private async write(
    tenantId: string,
    customerId: string,
    fn: (q: Queryable) => Promise<Subscription>,
  ): Promise<Subscription> {
    try {
      return await this.db.withTenant(tenantId, async (q) => {
        await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('subscriptions/' || $1 || '/' || $2, 0))`, [
          tenantId,
          customerId,
        ]);
        return fn(q);
      });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === EXCLUSION_VIOLATION) throw new ConflictException(CONCURRENT_MESSAGE);
      if (code === FOREIGN_KEY_VIOLATION) throw new BadRequestException('unknown plan');
      throw err;
    }
  }

  // The database clock is the only clock, so API instances never disagree about what is in the future.
  private async requireFuture(q: Queryable, effectiveAt: string): Promise<void> {
    const { rows } = await q.query<{ future: boolean }>(
      `SELECT $1::timestamptz > now() + interval '5 minutes' AS future`,
      [effectiveAt],
    );
    if (!rows[0].future) throw new BadRequestException(EFFECTIVE_AT_MESSAGE);
  }

  // The row lock holds the covering row as read until the transaction ends, so ending it cannot miss a concurrent
  // writer outside the API; Postgres re-checks the condition on the latest row version after waiting for one.
  private async lockCovering(
    q: Queryable,
    tenantId: string,
    customerId: string,
    effectiveAt: string,
  ): Promise<SubscriptionRow | undefined> {
    const { rows } = await q.query<SubscriptionRow>(
      `SELECT id, plan_id, started_at, ended_at FROM subscriptions
        WHERE tenant_id = $1 AND customer_id = $2
          AND started_at < $3::timestamptz AND (ended_at IS NULL OR ended_at > $3::timestamptz)
        FOR UPDATE`,
      [tenantId, customerId, effectiveAt],
    );
    return rows[0];
  }

  private async refuseLaterChange(
    q: Queryable,
    tenantId: string,
    customerId: string,
    effectiveAt: string,
  ): Promise<void> {
    const { rows } = await q.query(
      `SELECT 1 FROM subscriptions WHERE tenant_id = $1 AND customer_id = $2 AND started_at >= $3::timestamptz LIMIT 1`,
      [tenantId, customerId, effectiveAt],
    );
    if (rows.length > 0) throw new ConflictException('a subscription change is already scheduled at or after effectiveAt');
  }

  private async endCovering(q: Queryable, tenantId: string, id: string, effectiveAt: string): Promise<SubscriptionRow> {
    const { rows } = await q.query<SubscriptionRow>(
      `UPDATE subscriptions SET ended_at = $3::timestamptz WHERE tenant_id = $1 AND id = $2
        RETURNING id, plan_id, started_at, ended_at`,
      [tenantId, id, effectiveAt],
    );
    return rows[0];
  }

  private async insert(
    q: Queryable,
    tenantId: string,
    customerId: string,
    planId: string,
    startedAt: string,
    endedAt: Date | null,
  ): Promise<Subscription> {
    const { rows } = await q.query<SubscriptionRow>(
      `INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at, ended_at)
       VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz)
       RETURNING id, plan_id, started_at, ended_at`,
      [tenantId, customerId, planId, startedAt, endedAt],
    );
    return toSubscription(rows[0]);
  }
}
