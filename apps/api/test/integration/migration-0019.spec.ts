import * as fs from 'fs';
import { encryptLegacyWebhookSecrets } from '../../src/migrations/legacy-webhook-secrets';
import { migrationHooks } from '../../src/migrations/hooks';
import { migrate } from '../../src/migrations/runner';
import { DEMO } from '../../src/seed';
import { openSecret, webhookSecretAad } from '../../src/secret-box';
import { TEST_WEBHOOK_KEY } from './support/keys';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

const PLAINTEXT = 'starter-secret-123';

describe('migration 0019: drop the legacy plaintext secret column', () => {
  let db: TestDatabase;
  const dirs: string[] = [];

  const dirUpTo = (version: number): string => {
    const dir = migrationsDirUpTo(version);
    dirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    await db.drop();
  });

  async function highestApplied(): Promise<number> {
    const res = await db.pool.query<{ v: number }>('SELECT max(version)::int AS v FROM schema_migrations');
    return res.rows[0].v;
  }

  async function legacyColumnExists(): Promise<boolean> {
    const res = await db.pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'webhook_endpoints' AND column_name = 'legacy_secret'`,
    );
    return res.rows.length === 1;
  }

  async function expectSecretDecrypts(endpointId: string): Promise<void> {
    const stored = await db.pool.query<{ ciphertext: Buffer; nonce: Buffer; auth_tag: Buffer }>(
      'SELECT ciphertext, nonce, auth_tag FROM webhook_secrets WHERE endpoint_id = $1 AND expires_at IS NULL',
      [endpointId],
    );
    expect(stored.rows).toHaveLength(1);
    const { ciphertext, nonce, auth_tag } = stored.rows[0];
    expect(
      openSecret({ ciphertext, nonce, tag: auth_tag }, TEST_WEBHOOK_KEY, webhookSecretAad(DEMO.acme, endpointId)),
    ).toBe(PLAINTEXT);
  }

  async function starterDatabase(): Promise<string> {
    db = await createTestDatabase({ migrated: false });
    await migrate(db.pool, { dir: dirUpTo(5) });
    await db.pool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Acme')`, [DEMO.acme]);
    const inserted = await db.pool.query<{ id: string }>(
      `INSERT INTO webhook_endpoints (tenant_id, url, secret) VALUES ($1, 'http://127.0.0.1:1/x', $2) RETURNING id`,
      [DEMO.acme, PLAINTEXT],
    );
    return inserted.rows[0].id;
  }

  it('encrypts starter secrets and drops their column in one run', async () => {
    const endpointId = await starterDatabase();

    await migrate(db.pool, { dir: dirUpTo(19), before: migrationHooks(TEST_WEBHOOK_KEY) });

    expect(await legacyColumnExists()).toBe(false);
    await expectSecretDecrypts(endpointId);
  });

  it('without the key the run stops before 0019 and keeps the plaintext', async () => {
    const endpointId = await starterDatabase();
    const dir = dirUpTo(19);

    const failure = await migrate(db.pool, { dir, before: migrationHooks(null) }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(failure?.message).toMatch(/WEBHOOK_SECRET_KEY/);
    expect(failure?.message).not.toContain(PLAINTEXT);
    expect(await highestApplied()).toBe(18);
    const kept = await db.pool.query('SELECT legacy_secret FROM webhook_endpoints');
    expect(kept.rows).toEqual([{ legacy_secret: PLAINTEXT }]);

    await migrate(db.pool, { dir, before: migrationHooks(TEST_WEBHOOK_KEY) });
    expect(await highestApplied()).toBe(19);
    expect(await legacyColumnExists()).toBe(false);
    await expectSecretDecrypts(endpointId);
  });

  it('refuses to drop a column that still holds secrets', async () => {
    await starterDatabase();

    const failure = await migrate(db.pool, { dir: dirUpTo(19) }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(failure?.message).toContain('WHERE legacy_secret IS NOT NULL');
    expect(failure?.message).not.toContain(PLAINTEXT);
    expect(await highestApplied()).toBe(18);
    const kept = await db.pool.query('SELECT legacy_secret FROM webhook_endpoints');
    expect(kept.rows).toEqual([{ legacy_secret: PLAINTEXT }]);
  });

  it('drops the column of a database whose secrets are already encrypted', async () => {
    await starterDatabase();
    await migrate(db.pool, { dir: dirUpTo(18) });
    await expect(encryptLegacyWebhookSecrets(db.pool, TEST_WEBHOOK_KEY)).resolves.toBe(1);

    await migrate(db.pool, { dir: dirUpTo(19) });

    expect(await highestApplied()).toBe(19);
    expect(await legacyColumnExists()).toBe(false);
  });
});
