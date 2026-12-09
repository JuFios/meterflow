import * as fs from 'fs';
import { encryptLegacyWebhookSecrets } from '../../src/migrations/legacy-webhook-secrets';
import { migrate } from '../../src/migrations/runner';
import { DEMO } from '../../src/seed';
import { openSecret, webhookSecretAad } from '../../src/secret-box';
import { TEST_WEBHOOK_KEY } from './support/keys';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('migration 0006: encrypted webhook secrets', () => {
  let db: TestDatabase;
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    await db.drop();
  });

  it('moves starter plaintext secrets into encrypted storage', async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(5);
    const dirUpTo6 = migrationsDirUpTo(6);
    await migrate(db.pool, { dir });
    await db.pool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Acme')`, [DEMO.acme]);
    const inserted = await db.pool.query<{ id: string }>(
      `INSERT INTO webhook_endpoints (tenant_id, url, secret) VALUES ($1, 'http://127.0.0.1:1/x', 'starter-secret-123') RETURNING id`,
      [DEMO.acme],
    );
    const endpointId = inserted.rows[0].id;

    try {
      await migrate(db.pool, { dir: dirUpTo6 });
    } finally {
      fs.rmSync(dirUpTo6, { recursive: true, force: true });
    }

    const refusal = await encryptLegacyWebhookSecrets(db.pool, null).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(refusal?.message).toContain('WEBHOOK_SECRET_KEY');
    expect(refusal?.message).not.toContain('starter-secret-123');

    await expect(encryptLegacyWebhookSecrets(db.pool, TEST_WEBHOOK_KEY)).resolves.toBe(1);

    const legacy = await db.pool.query('SELECT legacy_secret FROM webhook_endpoints');
    expect(legacy.rows).toEqual([{ legacy_secret: null }]);
    const stored = await db.pool.query<{ ciphertext: Buffer; nonce: Buffer; auth_tag: Buffer }>(
      'SELECT ciphertext, nonce, auth_tag FROM webhook_secrets',
    );
    expect(stored.rows).toHaveLength(1);
    const { ciphertext, nonce, auth_tag } = stored.rows[0];
    expect(
      openSecret({ ciphertext, nonce, tag: auth_tag }, TEST_WEBHOOK_KEY, webhookSecretAad(DEMO.acme, endpointId)),
    ).toBe('starter-secret-123');

    await expect(encryptLegacyWebhookSecrets(db.pool, TEST_WEBHOOK_KEY)).resolves.toBe(0);
    await expect(encryptLegacyWebhookSecrets(db.pool, null)).resolves.toBe(0);
  });
});
