import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { WEBHOOK_SECRET_KEY } from './config';
import { Db } from './db';
import { sealSecret, webhookSecretAad } from './secret-box';
import { DestinationPolicy, WEBHOOK_DESTINATION_POLICY, checkEndpointUrl } from './webhook-destination';

/**
 * Enabled endpoints one tenant may have. Every message is sent to each of them, so the number bounds the work one
 * message makes for the dispatcher and how much one tenant can make the server send. Enforced by the database
 * (migration 0021, `webhook_endpoints_limit`; disabled endpoints do not count since 0027) for every writer, under a
 * per-tenant lock; the API answers 409 when it refuses.
 */
export const MAX_ENDPOINTS_PER_TENANT = 20;

/** How long the previous secret of a rotated endpoint stays valid. */
export const PREVIOUS_SECRET_HOURS = 24;

@Injectable()
export class WebhooksService {
  constructor(
    private readonly db: Db,
    @Inject(WEBHOOK_SECRET_KEY) private readonly key: Buffer,
    @Inject(WEBHOOK_DESTINATION_POLICY) private readonly policy: DestinationPolicy,
  ) {}

  // The signing secret is generated here and returned only by this call; it is stored encrypted.
  // The URL is checked against the destination policy and stored in its normal form. The database counts the
  // tenant's endpoints under a per-tenant lock, so concurrent requests cannot together pass the endpoint limit.
  async createEndpoint(tenantId: string, url: unknown) {
    const check = checkEndpointUrl(url, this.policy);
    if (!check.ok) throw new BadRequestException(check.reason);
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    const { id, url: storedUrl } = await this.db.withTenant(tenantId, async (q) => {
      const { rows } = await q
        .query<{ id: string; url: string }>(
          `INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, $2) RETURNING id, url`,
          [tenantId, check.url.href],
        )
        .catch((err: { code?: string; constraint?: string }) => {
          if (err.code === '23514' && err.constraint === 'webhook_endpoints_limit') {
            throw new ConflictException(
              `a tenant may have at most ${MAX_ENDPOINTS_PER_TENANT} enabled webhook endpoints`,
            );
          }
          throw err;
        });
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

  /**
   * Gives an endpoint a new secret, returned only by this call. The current secret stays valid for
   * `PREVIOUS_SECRET_HOURS` more, so receivers can switch without missing a delivery; any older secret still in its
   * overlap expires now, so at most two are valid. Rotations of one endpoint wait for each other on an advisory
   * lock: two at once would otherwise both try to insert the one current secret and fail on its unique index. Times
   * are taken after the lock, so a rotation that waited never dates an expiry before the secret it ends was created.
   * `previousSecretExpiresAt` is when the replaced secret stops being valid, null when the endpoint had no current
   * secret. Null when the tenant has no such endpoint.
   */
  async rotateSecret(
    tenantId: string,
    endpointId: string,
  ): Promise<{ id: string; secret: string; previousSecretExpiresAt: string | null } | 'disabled' | null> {
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    return this.db.withTenant(tenantId, async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('webhook_endpoints/' || $1 || '/' || $2, 0))`, [
        tenantId,
        endpointId,
      ]);
      const endpoint = await q.query<{ disabled: boolean }>(
        'SELECT disabled_at IS NOT NULL AS disabled FROM webhook_endpoints WHERE tenant_id = $1 AND id = $2',
        [tenantId, endpointId],
      );
      if (endpoint.rows.length === 0) return null;
      if (endpoint.rows[0].disabled) return 'disabled';
      await q.query(
        `UPDATE webhook_secrets SET expires_at = statement_timestamp()
          WHERE tenant_id = $1 AND endpoint_id = $2 AND expires_at > statement_timestamp()`,
        [tenantId, endpointId],
      );
      const previous = await q.query<{ expires_at: Date }>(
        `UPDATE webhook_secrets SET expires_at = statement_timestamp() + make_interval(hours => $3)
          WHERE tenant_id = $1 AND endpoint_id = $2 AND expires_at IS NULL
          RETURNING expires_at`,
        [tenantId, endpointId, PREVIOUS_SECRET_HOURS],
      );
      const sealed = sealSecret(secret, this.key, webhookSecretAad(tenantId, endpointId));
      await q.query(
        `INSERT INTO webhook_secrets (tenant_id, endpoint_id, ciphertext, nonce, auth_tag) VALUES ($1, $2, $3, $4, $5)`,
        [tenantId, endpointId, sealed.ciphertext, sealed.nonce, sealed.tag],
      );
      return {
        id: endpointId,
        secret,
        previousSecretExpiresAt: previous.rows[0] ? previous.rows[0].expires_at.toISOString() : null,
      };
    });
  }

  /**
   * Disables an endpoint for good: it gets no new messages (the fan-out trigger skips it), its pending deliveries are
   * cancelled, its secrets expire, and it no longer counts toward the endpoint limit. Its deliveries and attempts
   * stay as the record of what was sent. One transaction, under the endpoint's lock that rotations take, so a
   * rotation cannot add a secret to an endpoint being disabled. A delivery a dispatcher is sending at this moment
   * loses its lease: that attempt may still reach the receiver, but its result is dropped and nothing is sent again.
   * A message committed by a transaction that read the endpoints before this one can still get a delivery for the
   * endpoint; the dispatcher reads `disabled_at` before sending and cancels it. Disabling again changes nothing and
   * answers the same time. Null when the tenant has no such endpoint.
   */
  async disableEndpoint(
    tenantId: string,
    endpointId: string,
  ): Promise<{ id: string; disabledAt: string; cancelledDeliveries: number } | null> {
    return this.db.withTenant(tenantId, async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('webhook_endpoints/' || $1 || '/' || $2, 0))`, [
        tenantId,
        endpointId,
      ]);
      const found = await q.query<{ disabled_at: Date | null }>(
        'SELECT disabled_at FROM webhook_endpoints WHERE tenant_id = $1 AND id = $2',
        [tenantId, endpointId],
      );
      if (found.rows.length === 0) return null;
      const already = found.rows[0].disabled_at;
      if (already !== null) return { id: endpointId, disabledAt: already.toISOString(), cancelledDeliveries: 0 };
      const disabled = await q.query<{ disabled_at: Date }>(
        `UPDATE webhook_endpoints SET disabled_at = statement_timestamp()
          WHERE tenant_id = $1 AND id = $2 RETURNING disabled_at`,
        [tenantId, endpointId],
      );
      const cancelled = await q.query(
        `UPDATE webhook_deliveries SET status = 'cancelled', lease_token = NULL, lease_expires_at = NULL
          WHERE tenant_id = $1 AND endpoint_id = $2 AND status = 'pending'`,
        [tenantId, endpointId],
      );
      await q.query(
        `UPDATE webhook_secrets SET expires_at = statement_timestamp()
          WHERE tenant_id = $1 AND endpoint_id = $2 AND (expires_at IS NULL OR expires_at > statement_timestamp())`,
        [tenantId, endpointId],
      );
      return {
        id: endpointId,
        disabledAt: disabled.rows[0].disabled_at.toISOString(),
        cancelledDeliveries: cancelled.rowCount ?? 0,
      };
    });
  }

  /** The tenant's endpoints, oldest first; disabled ones too, with `disabled_at`, so their deliveries can be read. */
  async listEndpoints(tenantId: string) {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query(`SELECT id, url, disabled_at FROM webhook_endpoints WHERE tenant_id = $1 ORDER BY id`, [tenantId]),
    );
    return rows;
  }
}
