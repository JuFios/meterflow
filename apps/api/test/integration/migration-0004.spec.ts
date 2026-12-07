import { createHash } from 'crypto';
import * as fs from 'fs';
import { ApiKeysService } from '../../src/api-keys.service';
import { migrate } from '../../src/migrations/runner';
import { DEMO } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, asDb, createTestDatabase } from './support/test-db';

const sha256hex = (value: string) => createHash('sha256').update(value).digest('hex');

describe('migration 0004: api keys', () => {
  let db: TestDatabase;
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    await db.drop();
  });

  it('keeps starter keys working as legacy keys', async () => {
    db = await createTestDatabase({ migrated: false });
    dir = migrationsDirUpTo(3);
    await migrate(db.pool, { dir });
    await db.pool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Acme')`, [DEMO.acme]);
    await db.pool.query(`INSERT INTO api_keys (key_hash, tenant_id) VALUES ($1, $2)`, [
      sha256hex('mk_acme_demo'),
      DEMO.acme,
    ]);

    await migrate(db.pool);

    const service = new ApiKeysService(asDb(db.pool));
    await expect(service.authenticate('mk_acme_demo')).resolves.toBe(DEMO.acme);
    await expect(service.authenticate('mk_acme_demoX')).resolves.toBeNull();
    const keys = await service.list(DEMO.acme);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ legacy: true, name: 'starter key', prefix: keys[0].id });
  });
});
