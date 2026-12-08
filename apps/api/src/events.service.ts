import { Injectable } from '@nestjs/common';
import type { DecimalString } from '@meterflow/billing-core';
import { Db } from './db';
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

        const candidates: { index: number; event: ValidEvent }[] = [];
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
            results[v.index] = { index: v.index, idempotencyKey: v.event.idempotencyKey, status: 'duplicate' };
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
          results[c.index] = {
            index: c.index,
            idempotencyKey: c.event.idempotencyKey,
            status: insertedKeys.has(c.event.idempotencyKey) ? 'accepted' : 'duplicate',
          };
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
