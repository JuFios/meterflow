import { Pool } from 'pg';
import { sealSecret, webhookSecretAad } from '../secret-box';

/**
 * Moves plaintext webhook secrets left by the starter schema into encrypted storage, one endpoint per
 * transaction. Runs as the owner, a superuser, so row-level security does not apply.
 * Returns the number of secrets moved.
 */
export async function encryptLegacyWebhookSecrets(owner: Pool, key: Buffer | null): Promise<number> {
  const { rows: pending } = await owner.query<{ id: string }>(
    `SELECT id FROM webhook_endpoints WHERE legacy_secret IS NOT NULL ORDER BY id`,
  );
  if (pending.length === 0) return 0;
  if (key === null) throw new Error(`WEBHOOK_SECRET_KEY is required to encrypt ${pending.length} stored webhook secrets`);

  let moved = 0;
  const client = await owner.connect();
  try {
    for (const { id } of pending) {
      await client.query('BEGIN');
      try {
        const { rows } = await client.query<{ id: string; tenant_id: string; legacy_secret: string }>(
          `SELECT id, tenant_id, legacy_secret FROM webhook_endpoints WHERE id = $1 AND legacy_secret IS NOT NULL FOR UPDATE`,
          [id],
        );
        if (rows.length === 0) {
          await client.query('COMMIT');
          continue;
        }
        const row = rows[0];
        const sealed = sealSecret(row.legacy_secret, key, webhookSecretAad(row.tenant_id, String(row.id)));
        await client.query(
          `INSERT INTO webhook_secrets (tenant_id, endpoint_id, ciphertext, nonce, auth_tag) VALUES ($1, $2, $3, $4, $5)`,
          [row.tenant_id, row.id, sealed.ciphertext, sealed.nonce, sealed.tag],
        );
        await client.query(`UPDATE webhook_endpoints SET legacy_secret = NULL WHERE id = $1`, [id]);
        await client.query('COMMIT');
        moved += 1;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    }
  } finally {
    client.release();
  }
  return moved;
}
