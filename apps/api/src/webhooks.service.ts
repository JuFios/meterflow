import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { WEBHOOK_SECRET_KEY } from './config';
import { Db } from './db';
import { sealSecret, webhookSecretAad } from './secret-box';
import { DestinationPolicy, WEBHOOK_DESTINATION_POLICY, checkEndpointUrl } from './webhook-destination';

@Injectable()
export class WebhooksService {
  constructor(
    private readonly db: Db,
    @Inject(WEBHOOK_SECRET_KEY) private readonly key: Buffer,
    @Inject(WEBHOOK_DESTINATION_POLICY) private readonly policy: DestinationPolicy,
  ) {}

  // The signing secret is generated here and returned only by this call; it is stored encrypted.
  // The URL is checked against the destination policy and stored in its normal form.
  async createEndpoint(tenantId: string, url: unknown) {
    const check = checkEndpointUrl(url, this.policy);
    if (!check.ok) throw new BadRequestException(check.reason);
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    const { id, url: storedUrl } = await this.db.withTenant(tenantId, async (q) => {
      const { rows } = await q.query<{ id: string; url: string }>(
        `INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, $2) RETURNING id, url`,
        [tenantId, check.url.href],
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
}
