import { ApiKeysService } from '../../src/api-keys.service';
import { createHash } from 'crypto';
import { API_KEY_PATTERN } from '../../src/api-key';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

const hex = (n: number, ch = 'a') => ch.repeat(n);

describe('api keys', () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    await api?.close();
    await db?.drop();
  });

  const createKey = async (key: string, name?: string) => {
    const res = await api.request('POST', '/v1/api-keys', { key, body: name === undefined ? {} : { name } });
    expect(res.status).toBe(201);
    return res.body as { id: string; key: string };
  };

  it('shows a new key once and stores only the hash of its secret', async () => {
    const res = await api.request('POST', '/v1/api-keys', { key: DEMO_KEYS.acme, body: { name: 'ci' } });
    expect(res.status).toBe(201);
    const match = API_KEY_PATTERN.exec(res.body.key);
    expect(match).not.toBeNull();
    const [, id, secret] = match!;
    expect(res.body).toMatchObject({ id, prefix: `mf_${id}`, legacy: false, name: 'ci', revokedAt: null });

    const list = await api.request('GET', '/v1/api-keys', { key: DEMO_KEYS.acme });
    expect(list.status).toBe(200);
    expect(list.body.map((k: { id: string }) => k.id)).toContain(id);
    expect(list.text).not.toContain(secret);
    for (const item of list.body) expect(item).not.toHaveProperty('key');

    const row = await db.pool.query<{ secret_hash: Buffer; row: string }>(
      `SELECT secret_hash, row_to_json(k)::text AS row FROM api_keys k WHERE id = $1`,
      [id],
    );
    expect(row.rows[0].secret_hash.equals(createHash('sha256').update(secret).digest())).toBe(true);
    expect(row.rows[0].row).not.toContain(secret);
  });

  it('a new key works and a revoked key stops working at once', async () => {
    const created = await createKey(DEMO_KEYS.acme);
    const ok = await api.request('GET', '/v1/customers', { key: created.key });
    expect(ok.status).toBe(200);
    expect(ok.body.map((c: { name: string }) => c.name)).toEqual(['Acme Rockets']);

    const revoked = await api.request('POST', `/v1/api-keys/${created.id}/revoke`, { key: DEMO_KEYS.acme });
    expect(revoked.status).toBe(200);
    const after = await api.request('GET', '/v1/customers', { key: created.key });
    expect(after.status).toBe(401);
  });

  it('rotates by creating a new key and revoking the old one', async () => {
    const created = await createKey(DEMO_KEYS.acme);
    const list = await api.request('GET', '/v1/api-keys', { key: created.key });
    const demoId = list.body.find((k: { name: string }) => k.name === 'demo key').id;

    const revoked = await api.request('POST', `/v1/api-keys/${demoId}/revoke`, { key: created.key });
    expect(revoked.status).toBe(200);
    expect((await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme })).status).toBe(401);
    expect((await api.request('GET', '/v1/customers', { key: created.key })).status).toBe(200);
  });

  it('revoking twice returns the same revoked key', async () => {
    const created = await createKey(DEMO_KEYS.acme);
    const first = await api.request('POST', `/v1/api-keys/${created.id}/revoke`, { key: DEMO_KEYS.acme });
    const second = await api.request('POST', `/v1/api-keys/${created.id}/revoke`, { key: DEMO_KEYS.acme });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.revokedAt).not.toBeNull();
    expect(second.body.revokedAt).toBe(first.body.revokedAt);
  });

  it('refuses to revoke the last active key', async () => {
    const list = await api.request('GET', '/v1/api-keys', { key: DEMO_KEYS.acme });
    expect(list.body).toHaveLength(1);
    const res = await api.request('POST', `/v1/api-keys/${list.body[0].id}/revoke`, { key: DEMO_KEYS.acme });
    expect(res.status).toBe(409);
    expect((await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme })).status).toBe(200);
  });

  it('lets only one of two concurrent revokes of the last two keys succeed', async () => {
    const demoId = (await api.request('GET', '/v1/api-keys', { key: DEMO_KEYS.acme })).body[0].id as string;
    for (let i = 0; i < 5; i++) {
      const second = await createKey(DEMO_KEYS.acme);
      // Each request authenticates with the key it revokes, so neither can fail on authentication.
      const results = await Promise.all([
        api.request('POST', `/v1/api-keys/${demoId}/revoke`, { key: DEMO_KEYS.acme }),
        api.request('POST', `/v1/api-keys/${second.id}/revoke`, { key: second.key }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const active = await db.pool.query(`SELECT id FROM api_keys WHERE tenant_id = $1 AND revoked_at IS NULL`, [
        DEMO.acme,
      ]);
      expect(active.rows).toHaveLength(1);
      await db.pool.query(`DELETE FROM api_keys WHERE id = $1`, [second.id]);
      await db.pool.query(`UPDATE api_keys SET revoked_at = NULL WHERE id = $1`, [demoId]);
    }
  });

  it("another tenant's key cannot be revoked or seen", async () => {
    const acmeId = (await api.request('GET', '/v1/api-keys', { key: DEMO_KEYS.acme })).body[0].id as string;
    const globexList = await api.request('GET', '/v1/api-keys', { key: DEMO_KEYS.globex });
    expect(globexList.body.map((k: { id: string }) => k.id)).not.toContain(acmeId);

    expect((await api.request('POST', `/v1/api-keys/${acmeId}/revoke`, { key: DEMO_KEYS.globex })).status).toBe(404);
    expect((await api.request('POST', '/v1/api-keys/x/revoke', { key: DEMO_KEYS.globex })).status).toBe(404);
    expect((await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme })).status).toBe(200);
  });

  describe('garbage keys', () => {
    const acme = DEMO_KEYS.acme;
    const [, acmeId] = /^mf_([0-9a-f]{16})_/.exec(acme)!;
    const cases: Array<[string, () => Promise<string>]> = [
      ['empty', async () => ''],
      ['10000 characters', async () => 'x'.repeat(10000)],
      ['15 hex id', async () => `mf_${hex(15)}_${hex(64)}`],
      ['63 hex secret', async () => `mf_${hex(16)}_${hex(63)}`],
      ['uppercase', async () => acme.toUpperCase()],
      ['non-ASCII', async () => 'mf_ÿþ'],
      ['right id, wrong secret', async () => `mf_${acmeId}_${hex(64, 'c')}`],
      [
        'revoked',
        async () => {
          const created = await createKey(acme);
          await api.request('POST', `/v1/api-keys/${created.id}/revoke`, { key: acme });
          return created.key;
        },
      ],
    ];

    it.each(cases)('answers 401 and does not echo a %s key', async (_label, makeKey) => {
      const key = await makeKey();
      const res = await api.request('GET', '/v1/customers', { headers: { 'x-api-key': key } });
      const reference = await api.request('GET', '/v1/customers');
      expect(res.status).toBe(401);
      expect(res.body).toEqual(reference.body);
      if (key.length > 0) expect(res.text).not.toContain(key);
    });
  });

  it('records last use at most once a minute', async () => {
    const lastUsed = async () =>
      (
        await db.pool.query<{ t: Date | null }>(
          `SELECT last_used_at AS t FROM api_keys WHERE name = 'demo key' AND tenant_id = $1`,
          [DEMO.acme],
        )
      ).rows[0].t;

    await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme });
    const first = await lastUsed();
    expect(first).not.toBeNull();

    await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme });
    expect((await lastUsed())!.getTime()).toBe(first!.getTime());

    await db.pool.query(`UPDATE api_keys SET last_used_at = now() - interval '2 minutes'`);
    const stale = await lastUsed();
    await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme });
    expect((await lastUsed())!.getTime()).toBeGreaterThan(stale!.getTime());
  });

  it('authenticates a key used within the last minute without a write transaction', async () => {
    const service = new ApiKeysService(db.app);
    const transactions = jest.spyOn(db.app, 'withTenant');

    await expect(service.authenticate(DEMO_KEYS.acme)).resolves.toBe(DEMO.acme);
    await expect(service.authenticate(DEMO_KEYS.acme)).resolves.toBe(DEMO.acme);
    expect(transactions).toHaveBeenCalledTimes(1);

    await db.pool.query(`UPDATE api_keys SET last_used_at = now() - interval '2 minutes'`);
    await expect(service.authenticate(DEMO_KEYS.acme)).resolves.toBe(DEMO.acme);
    expect(transactions).toHaveBeenCalledTimes(2);
    transactions.mockRestore();
  });

  it.each([
    ['a number', 123],
    ['101 characters', 'a'.repeat(101)],
    ['a control character', 'bad\nname'],
  ])('rejects a name that is %s', async (_label, name) => {
    const res = await api.request('POST', '/v1/api-keys', { key: DEMO_KEYS.acme, body: { name } });
    expect(res.status).toBe(400);
  });

  it('accepts a name of exactly 100 characters', async () => {
    const res = await api.request('POST', '/v1/api-keys', { key: DEMO_KEYS.acme, body: { name: 'a'.repeat(100) } });
    expect(res.status).toBe(201);
  });
});
