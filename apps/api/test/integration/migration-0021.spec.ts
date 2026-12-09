import { Client, Pool } from 'pg';
import { Db } from '../../src/db';
import { DEMO, seedDemo } from '../../src/seed';
import { MAX_ENDPOINTS_PER_TENANT, PREVIOUS_SECRET_HOURS } from '../../src/webhooks.service';
import { TestDatabase, createTestDatabase, roleUrl } from './support/test-db';

// Every statement here writes the tables directly, as the owner, past the API: the limits hold for any writer.
describe('migration 0021: endpoint and secret limits in the database', () => {
  let db: TestDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    await db?.drop();
  });

  const storeEndpoints = (tenantId: string, n: number) =>
    db.pool.query(
      `INSERT INTO webhook_endpoints (tenant_id, url)
       SELECT $1, 'https://hooks.example.com/' || i FROM generate_series(1, $2::int) AS i`,
      [tenantId, n],
    );

  const count = async (tenantId: string) =>
    Number(
      (await db.pool.query('SELECT count(*) AS n FROM webhook_endpoints WHERE tenant_id = $1', [tenantId])).rows[0].n,
    );

  it('refuses an endpoint over the limit, also within one statement', async () => {
    await expect(storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT + 1)).rejects.toMatchObject({
      code: '23514',
      constraint: 'webhook_endpoints_limit',
    });
    await storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT);
    await expect(storeEndpoints(DEMO.acme, 1)).rejects.toMatchObject({ constraint: 'webhook_endpoints_limit' });
    expect(await count(DEMO.acme)).toBe(MAX_ENDPOINTS_PER_TENANT);
  });

  it('counts each tenant on its own', async () => {
    await storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT);
    await storeEndpoints(DEMO.globex, 1);
    expect(await count(DEMO.globex)).toBe(1);
  });

  it('concurrent writers on separate connections do not pass the limit together', async () => {
    await storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT - 5);
    const clients = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const client = new Client({ connectionString: db.url });
        await client.connect();
        return client;
      }),
    );
    try {
      const results = await Promise.allSettled(
        clients.map((client, i) =>
          client.query(`INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, $2)`, [
            DEMO.acme,
            `https://hooks.example.com/race/${i}`,
          ]),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
      for (const r of results) {
        if (r.status === 'rejected') expect(r.reason).toMatchObject({ constraint: 'webhook_endpoints_limit' });
      }
    } finally {
      await Promise.all(clients.map((client) => client.end()));
    }
    expect(await count(DEMO.acme)).toBe(MAX_ENDPOINTS_PER_TENANT);
  });

  // A writer counts what its snapshot shows. Under REPEATABLE READ and SERIALIZABLE the snapshot can predate a write
  // committed by another writer, and SERIALIZABLE detects that only among SERIALIZABLE transactions, not against the
  // API's READ COMMITTED ones. So only READ COMMITTED writers are accepted (READ UNCOMMITTED is the same level).
  const inTransaction = async <T>(isolation: string, work: (client: Client) => Promise<T>) => {
    const client = new Client({ connectionString: db.url });
    await client.connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      await client.end();
    }
  };

  it.each(['REPEATABLE READ', 'SERIALIZABLE'])(
    'an endpoint writer under %s whose snapshot misses a committed endpoint cannot pass the limit',
    async (isolation) => {
      await storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT - 1);
      await expect(
        inTransaction(isolation, async (client) => {
          await client.query('SELECT count(*) FROM webhook_endpoints');
          await storeEndpoints(DEMO.acme, 1);
          await client.query(`INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, $2)`, [
            DEMO.acme,
            'https://hooks.example.com/x',
          ]);
        }),
      ).rejects.toMatchObject({ code: '0A000' });
      expect(await count(DEMO.acme)).toBe(MAX_ENDPOINTS_PER_TENANT);
    },
  );

  it('accepts an endpoint writer under read uncommitted, which is read committed', async () => {
    await inTransaction('READ UNCOMMITTED', (client) =>
      client.query(`INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, 'https://hooks.example.com/ru')`, [
        DEMO.acme,
      ]),
    );
    expect(await count(DEMO.acme)).toBe(1);
  });

  it('the API writes at READ COMMITTED whatever the default isolation level of the server', async () => {
    await db.pool.query(`ALTER DATABASE "${db.name}" SET default_transaction_isolation = 'serializable'`);
    const scoped = new Db(new Pool({ connectionString: roleUrl(db.name, 'app'), max: 1 }));
    try {
      const level = await scoped.withTenant(DEMO.acme, async (q) => {
        await q.query(`INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, 'https://hooks.example.com/d')`, [
          DEMO.acme,
        ]);
        return (await q.query<{ level: string }>(`SELECT current_setting('transaction_isolation') AS level`)).rows[0]
          .level;
      });
      expect(level).toBe('read committed');
    } finally {
      await scoped.close();
    }
    expect(await count(DEMO.acme)).toBe(1);
  });

  it('refuses moving an endpoint to another tenant', async () => {
    await storeEndpoints(DEMO.globex, MAX_ENDPOINTS_PER_TENANT);
    await storeEndpoints(DEMO.acme, 1);

    await expect(
      db.pool.query('UPDATE webhook_endpoints SET tenant_id = $1 WHERE tenant_id = $2', [DEMO.globex, DEMO.acme]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'webhook_endpoints_fixed_tenant' });
    expect(await count(DEMO.globex)).toBe(MAX_ENDPOINTS_PER_TENANT);
  });

  describe('valid secrets', () => {
    let endpointId: string;

    beforeEach(async () => {
      const { rows } = await storeEndpoints(DEMO.acme, 1).then(() =>
        db.pool.query<{ id: string }>('SELECT id FROM webhook_endpoints WHERE tenant_id = $1', [DEMO.acme]),
      );
      endpointId = String(rows[0].id);
    });

    // The values do not matter here: the table stores what the API sealed.
    const storeSecret = (expiresAt: string | null, createdAt = 'now()') =>
      db.pool.query(
        `INSERT INTO webhook_secrets (tenant_id, endpoint_id, ciphertext, nonce, auth_tag, created_at, expires_at)
         VALUES ($1, $2, '\\x00', decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'), ${createdAt},
                 ${expiresAt ?? 'NULL'})`,
        [DEMO.acme, endpointId],
      );

    it('refuses a third valid secret', async () => {
      await storeSecret(`now() + interval '${PREVIOUS_SECRET_HOURS} hours'`);
      await storeSecret(null);

      await expect(storeSecret(`now() + interval '1 hour'`)).rejects.toMatchObject({
        code: '23514',
        constraint: 'webhook_secrets_valid_limit',
      });
    });

    it('accepts any number of expired secrets', async () => {
      for (let i = 0; i < 3; i++) {
        await storeSecret(`now() - interval '1 hour'`, `now() - interval '2 hours'`);
      }
      await storeSecret(`now() + interval '1 hour'`);
      await storeSecret(null);
    });

    it.each(['REPEATABLE READ', 'SERIALIZABLE'])(
      'a secret writer under %s whose snapshot misses a committed secret cannot pass the limit',
      async (isolation) => {
        await storeSecret(`now() + interval '1 hour'`);
        await expect(
          inTransaction(isolation, async (client) => {
            await client.query('SELECT count(*) FROM webhook_secrets');
            await storeSecret(null);
            await client.query(
              `INSERT INTO webhook_secrets (tenant_id, endpoint_id, ciphertext, nonce, auth_tag)
               VALUES ($1, $2, '\\x00', decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'))`,
              [DEMO.acme, endpointId],
            );
          }),
        ).rejects.toMatchObject({ code: '0A000' });
        const valid = await db.pool.query(
          'SELECT count(*) AS n FROM webhook_secrets WHERE expires_at IS NULL OR expires_at > now()',
        );
        expect(Number(valid.rows[0].n)).toBe(2);
      },
    );

    it('refuses moving a secret to another endpoint', async () => {
      await storeEndpoints(DEMO.acme, 1);
      const other = await db.pool.query<{ id: string }>(
        'SELECT id FROM webhook_endpoints WHERE tenant_id = $1 AND id <> $2',
        [DEMO.acme, endpointId],
      );
      await storeSecret(`now() + interval '1 hour'`);
      await storeSecret(null);
      await db.pool.query(
        `INSERT INTO webhook_secrets (tenant_id, endpoint_id, ciphertext, nonce, auth_tag, expires_at)
         VALUES ($1, $2, '\\x00', decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'),
                 now() + interval '1 hour')`,
        [DEMO.acme, other.rows[0].id],
      );

      await expect(
        db.pool.query('UPDATE webhook_secrets SET endpoint_id = $1 WHERE endpoint_id = $2 AND expires_at IS NOT NULL', [
          endpointId,
          other.rows[0].id,
        ]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'webhook_secrets_fixed_owner' });
    });

    it('refuses making an expired secret valid again while two are valid', async () => {
      await storeSecret(`now() - interval '1 hour'`, `now() - interval '2 hours'`);
      await storeSecret(`now() + interval '1 hour'`);
      await storeSecret(null);

      await expect(
        db.pool.query(
          `UPDATE webhook_secrets SET expires_at = now() + interval '2 hours' WHERE expires_at < now()`,
        ),
      ).rejects.toMatchObject({ constraint: 'webhook_secrets_valid_limit' });
    });
  });
});
