import { Injectable } from '@nestjs/common';
import type { DecimalString } from '@meterflow/billing-core';
import { Db, Queryable } from './db';
import { EventResult, IngestResult, ValidEvent, isValidIdempotencyKey, validateEvent } from './event-validation';

@Injectable()
export class EventsService {
  constructor(private readonly db: Db) {}

  async ingest(tenantId: string, raw: unknown[]): Promise<IngestResult> {
    const results: (EventResult | undefined)[] = new Array(raw.length).fill(undefined);
    const valid: { index: number; event: ValidEvent }[] = [];
    raw.forEach((item, index) => {
      const checked = validateEvent(item);
      if (checked.ok) {
        valid.push({ index, event: checked.event });
        return;
      }
      const key = (item as { idempotencyKey?: unknown } | null)?.idempotencyKey;
      const rejected: EventResult = { index, status: 'rejected', reason: checked.reason, message: checked.message };
      if (typeof item === 'object' && item !== null && !Array.isArray(item) && isValidIdempotencyKey(key)) {
        rejected.idempotencyKey = key;
      }
      results[index] = rejected;
    });

    if (valid.length > 0) {
      await this.db.withTenant(tenantId, async (q) => {
        const customerIds = [...new Set(valid.map((v) => v.event.customerId))];
        const known = await q.query<{ id: string }>(
          `SELECT id FROM customers WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [tenantId, customerIds],
        );
        const knownIds = new Set(known.rows.map((r) => r.id.toLowerCase()));

        // The first occurrence of a key in the batch is the one to insert; later ones are compared with what is
        // stored for the key once the insert has run.
        const candidates: { index: number; event: ValidEvent }[] = [];
        const repeats: { index: number; event: ValidEvent }[] = [];
        const claimed = new Set<string>();
        for (const v of valid) {
          if (!knownIds.has(v.event.customerId)) {
            results[v.index] = {
              index: v.index,
              idempotencyKey: v.event.idempotencyKey,
              status: 'rejected',
              reason: 'unknown_customer',
              message: 'unknown customer',
            };
          } else if (claimed.has(v.event.idempotencyKey)) {
            repeats.push(v);
          } else {
            claimed.add(v.event.idempotencyKey);
            candidates.push(v);
          }
        }

        const insertedKeys = new Set<string>();
        if (candidates.length > 0) {
          // The unique constraint on (tenant_id, idempotency_key) decides: of any number of racing inserts of one
          // key exactly one stores a row. Rows sorted by key give concurrent batches the same lock order.
          const inserted = await q.query<{ idempotency_key: string }>(
            `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
             SELECT $1, i.k, i.c, i.m, i.q::numeric, i.t::timestamptz
               FROM unnest($2::text[], $3::uuid[], $4::text[], $5::text[], $6::text[]) AS i (k, c, m, q, t)
              ORDER BY i.k
             ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
             RETURNING idempotency_key`,
            [
              tenantId,
              candidates.map((c) => c.event.idempotencyKey),
              candidates.map((c) => c.event.customerId),
              candidates.map((c) => c.event.meter),
              candidates.map((c) => c.event.quantity),
              candidates.map((c) => c.event.occurredAt),
            ],
          );
          for (const r of inserted.rows) insertedKeys.add(r.idempotency_key);
        }
        for (const c of candidates) {
          if (insertedKeys.has(c.event.idempotencyKey)) {
            results[c.index] = { index: c.index, idempotencyKey: c.event.idempotencyKey, status: 'accepted' };
          }
        }

        const unresolved = [...candidates.filter((c) => !insertedKeys.has(c.event.idempotencyKey)), ...repeats];
        if (unresolved.length > 0) {
          const same = await this.compareWithStored(q, tenantId, unresolved);
          for (const [i, u] of unresolved.entries()) {
            results[u.index] = same[i]
              ? { index: u.index, idempotencyKey: u.event.idempotencyKey, status: 'duplicate' }
              : {
                  index: u.index,
                  idempotencyKey: u.event.idempotencyKey,
                  status: 'conflict',
                  message: 'idempotency key already used for a different event',
                };
          }
        }
      });
    }

    const final = results as EventResult[];
    const count = (status: EventResult['status']) => final.filter((r) => r.status === status).length;
    return {
      accepted: count('accepted'),
      duplicates: count('duplicate'),
      conflicts: count('conflict'),
      rejected: count('rejected'),
      results: final,
    };
  }

  /**
   * For each event, whether it equals the event stored under its key: same customer, meter, numerically equal
   * quantity and the same instant, compared by Postgres (`1.50` = `1.5`, `+02:00` = `Z` for the same instant).
   * The stored event is visible here: an insert that skipped a key waited for the row's transaction to commit,
   * and a row inserted earlier in this transaction is visible to it. Events are never deleted.
   */
  private async compareWithStored(
    q: Queryable,
    tenantId: string,
    events: { event: ValidEvent }[],
  ): Promise<boolean[]> {
    const { rows } = await q.query<{ ord: string; same: boolean }>(
      `SELECT i.ord, (e.customer_id = i.c AND e.meter = i.m AND e.quantity = i.q::numeric
                      AND e.occurred_at = i.t::timestamptz) AS same
         FROM unnest($2::text[], $3::uuid[], $4::text[], $5::text[], $6::text[]) WITH ORDINALITY AS i (k, c, m, q, t, ord)
         JOIN usage_events e ON e.tenant_id = $1 AND e.idempotency_key = i.k`,
      [
        tenantId,
        events.map((u) => u.event.idempotencyKey),
        events.map((u) => u.event.customerId),
        events.map((u) => u.event.meter),
        events.map((u) => u.event.quantity),
        events.map((u) => u.event.occurredAt),
      ],
    );
    const same = new Map(rows.map((r) => [Number(r.ord), r.same]));
    return events.map((_, i) => {
      const result = same.get(i + 1);
      if (result === undefined) throw new Error('an idempotency key that was not inserted has no stored event');
      return result;
    });
  }

  async usage(tenantId: string, customerId: string, from: Date, to: Date): Promise<Record<string, DecimalString>> {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<{ meter: string; quantity: string }>(
        `SELECT meter, trim_scale(sum(quantity))::text AS quantity FROM usage_events
          WHERE tenant_id = $1 AND customer_id = $2 AND occurred_at >= $3 AND occurred_at < $4
          GROUP BY meter`,
        [tenantId, customerId, from, to],
      ),
    );
    return Object.fromEntries(rows.map((r) => [r.meter, r.quantity]));
  }
}
