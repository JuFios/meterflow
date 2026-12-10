import { Injectable } from '@nestjs/common';
import { Db } from './db';

export type DeliveryStatus = 'pending' | 'succeeded' | 'dead' | 'cancelled';

export interface DeliveryFilter {
  status?: DeliveryStatus;
  endpointId?: string;
  before?: string;
  limit: number;
}

export interface DeliveryView {
  id: string;
  endpointId: string;
  webhookId: string;
  type: string;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  httpStatus: number | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface AttemptView {
  startedAt: string;
  durationMs: number;
  httpStatus: number | null;
  error: string | null;
}

export type RetryResult =
  | 'not_found'
  | 'not_dead'
  | 'endpoint_disabled'
  | { id: string; status: 'pending'; nextAttemptAt: string };

interface DeliveryRow {
  id: string;
  endpoint_id: string;
  webhook_id: string;
  type: string;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: Date;
  last_error: string | null;
  http_status: number | null;
  created_at: Date;
  delivered_at: Date | null;
}

interface AttemptRow {
  started_at: Date;
  duration_ms: number;
  http_status: number | null;
  error: string | null;
}

function toView(row: DeliveryRow): DeliveryView {
  return {
    id: String(row.id),
    endpointId: String(row.endpoint_id),
    webhookId: row.webhook_id,
    type: row.type,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at.toISOString(),
    lastError: row.last_error,
    httpStatus: row.http_status,
    createdAt: row.created_at.toISOString(),
    deliveredAt: row.delivered_at ? row.delivered_at.toISOString() : null,
  };
}

/** A tenant's view of its webhook deliveries: the list, the attempt log and the manual retry of a dead delivery. */
@Injectable()
export class WebhookDeliveriesService {
  constructor(private readonly db: Db) {}

  /** Newest first by id; `before` continues after the last id of the previous page. */
  async list(tenantId: string, filter: DeliveryFilter): Promise<DeliveryView[]> {
    const params: unknown[] = [tenantId];
    const conditions = ['d.tenant_id = $1'];
    if (filter.status !== undefined) {
      params.push(filter.status);
      conditions.push(`d.status = $${params.length}`);
    }
    if (filter.endpointId !== undefined) {
      params.push(filter.endpointId);
      conditions.push(`d.endpoint_id = $${params.length}`);
    }
    if (filter.before !== undefined) {
      params.push(filter.before);
      conditions.push(`d.id < $${params.length}`);
    }
    params.push(filter.limit);
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<DeliveryRow>(
        `SELECT d.id, d.endpoint_id, o.webhook_id, o.type, d.status, d.attempts, d.next_attempt_at, d.last_error,
                d.http_status, d.created_at, d.delivered_at
           FROM webhook_deliveries d
           JOIN outbox o ON o.tenant_id = d.tenant_id AND o.id = d.outbox_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY d.id DESC
          LIMIT $${params.length}`,
        params,
      ),
    );
    return rows.map(toView);
  }

  /** The attempts of a delivery, oldest first; null when the tenant has no such delivery. */
  async attempts(tenantId: string, deliveryId: string): Promise<AttemptView[] | null> {
    return this.db.withTenant(tenantId, async (q) => {
      const delivery = await q.query('SELECT 1 FROM webhook_deliveries WHERE tenant_id = $1 AND id = $2', [
        tenantId,
        deliveryId,
      ]);
      if (delivery.rows.length === 0) return null;
      const { rows } = await q.query<AttemptRow>(
        `SELECT started_at, duration_ms, http_status, error
           FROM webhook_attempts
          WHERE tenant_id = $1 AND delivery_id = $2
          ORDER BY id`,
        [tenantId, deliveryId],
      );
      return rows.map((r) => ({
        startedAt: r.started_at.toISOString(),
        durationMs: r.duration_ms,
        httpStatus: r.http_status,
        error: r.error,
      }));
    });
  }

  /**
   * Makes a dead delivery pending again with a fresh attempt budget, due now. The last error and status are cleared:
   * they belong to the attempts before the retry, which the attempt log keeps. A delivery of a disabled endpoint is
   * not retried (`endpoint_disabled`). The retry takes the endpoint's lock, the one a disable holds, so it sees a
   * disable that is in flight instead of retrying behind its back.
   */
  async retry(tenantId: string, deliveryId: string): Promise<RetryResult> {
    return this.db.withTenant(tenantId, async (q) => {
      const target = await q.query<{ endpoint_id: string }>(
        'SELECT endpoint_id FROM webhook_deliveries WHERE tenant_id = $1 AND id = $2',
        [tenantId, deliveryId],
      );
      if (target.rows.length === 0) return 'not_found';
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('webhook_endpoints/' || $1 || '/' || $2, 0))`, [
        tenantId,
        String(target.rows[0].endpoint_id),
      ]);
      const endpoint = await q.query<{ disabled: boolean }>(
        'SELECT disabled_at IS NOT NULL AS disabled FROM webhook_endpoints WHERE tenant_id = $1 AND id = $2',
        [tenantId, target.rows[0].endpoint_id],
      );
      const { rows } = await q.query<{ id: string; next_attempt_at: Date }>(
        `UPDATE webhook_deliveries
            SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL, http_status = NULL
          WHERE tenant_id = $1 AND id = $2 AND status = 'dead' AND NOT $3::boolean
          RETURNING id, next_attempt_at`,
        [tenantId, deliveryId, endpoint.rows[0].disabled],
      );
      if (rows.length > 0) {
        return {
          id: String(rows[0].id),
          status: 'pending' as const,
          nextAttemptAt: rows[0].next_attempt_at.toISOString(),
        };
      }
      const found = await q.query<{ status: string }>(
        'SELECT status FROM webhook_deliveries WHERE tenant_id = $1 AND id = $2',
        [tenantId, deliveryId],
      );
      return found.rows[0].status === 'dead' && endpoint.rows[0].disabled ? 'endpoint_disabled' : 'not_dead';
    });
  }
}
