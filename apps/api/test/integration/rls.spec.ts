import { Client } from 'pg';
import { parseApiKey } from '../../src/api-key';
import { DEMO, DEMO_KEYS, seedDemo } from '../../src/seed';
import { SERVICE_ROLES } from '../../src/migrations/roles';
import { sealSecret, webhookSecretAad } from '../../src/secret-box';
import { TEST_WEBHOOK_KEY } from './support/keys';
import { TestDatabase, createTestDatabase, roleUrl } from './support/test-db';

const TENANT_TABLES = [
  'tenants',
  'customers',
  'plans',
  'subscriptions',
  'usage_events',
  'meters',
  'usage_daily',
  'invoices',
  'invoice_lines',
  'late_periods',
  'billing_closes',
  'webhook_endpoints',
  'webhook_secrets',
  'webhook_attempts',
  'outbox',
  'webhook_deliveries',
  'api_keys',
];

describe('roles and row-level security', () => {
  let db: TestDatabase;
  let app: Client;
  let worker: Client;

  async function inTenant<T>(client: Client, tenantId: string | null, fn: () => Promise<T>): Promise<T> {
    await client.query('BEGIN');
    try {
      if (tenantId) await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      return await fn();
    } finally {
      await client.query('ROLLBACK');
    }
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    for (const [tenant, customer, n] of [
      [DEMO.acme, DEMO.acmeCustomer, 'acme'],
      [DEMO.globex, DEMO.globexCustomer, 'globex'],
    ]) {
      await db.pool.query(
        `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
         VALUES ($1, $3, $2, 'api_calls', 1, '2026-11-01T00:00:00Z')`,
        [tenant, customer, `k-${n}`],
      );
      const inv = await db.pool.query<{ id: string }>(
        `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
         VALUES ($1, $2, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 0, 'draft') RETURNING id`,
        [tenant, customer],
      );
      await db.pool.query(
        `INSERT INTO invoice_lines (tenant_id, invoice_id, kind, description, quantity, amount_cents) VALUES ($1, $2, 'usage', 'line', 1, 0)`,
        [tenant, inv.rows[0].id],
      );
      const endpoint = await db.pool.query<{ id: string }>(
        `INSERT INTO webhook_endpoints (tenant_id, url) VALUES ($1, $2) RETURNING id`,
        [tenant, `https://example.test/${n}`],
      );
      const sealed = sealSecret('whsec_test', TEST_WEBHOOK_KEY, webhookSecretAad(tenant, endpoint.rows[0].id));
      await db.pool.query(
        `INSERT INTO webhook_secrets (tenant_id, endpoint_id, ciphertext, nonce, auth_tag) VALUES ($1, $2, $3, $4, $5)`,
        [tenant, endpoint.rows[0].id, sealed.ciphertext, sealed.nonce, sealed.tag],
      );
      await db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.finalized', '{}')`, [tenant]);
    }
    app = new Client({ connectionString: roleUrl(db.name, 'app') });
    worker = new Client({ connectionString: roleUrl(db.name, 'worker') });
    await Promise.all([app.connect(), worker.connect()]);
  });

  afterAll(async () => {
    await Promise.all([app?.end(), worker?.end()]);
    await db?.drop();
  });

  it('every tenant table forces row-level security and has a tenant policy', async () => {
    const { rows } = await db.pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)`,
      [TENANT_TABLES],
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...TENANT_TABLES].sort());
    for (const r of rows) {
      expect([r.relname, r.relrowsecurity, r.relforcerowsecurity]).toEqual([r.relname, true, true]);
    }
    const policies = await db.pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_policies WHERE schemaname = 'public' AND policyname = 'tenant_isolation'`,
    );
    expect(policies.rows.map((r) => r.tablename).sort()).toEqual([...TENANT_TABLES].sort());
  });

  it('every table with a tenant column is covered, so a new one cannot be missed', async () => {
    const { rows } = await db.pool.query<{ table_name: string }>(
      `SELECT DISTINCT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'tenant_id'`,
    );
    const withTenantColumn = rows.map((r) => r.table_name);
    expect([...withTenantColumn, 'tenants'].sort()).toEqual([...TENANT_TABLES].sort());
  });

  it('the application role is subject to no policy but the tenant policy', async () => {
    const { rows } = await db.pool.query<{ tablename: string; policyname: string }>(
      `SELECT tablename, policyname FROM pg_policies
        WHERE schemaname = 'public' AND policyname <> 'tenant_isolation'
          AND roles && ARRAY['public', 'meterflow_app']::name[]`,
    );
    expect(rows).toEqual([]);
  });

  it('the application role has privileges only on tables that force row-level security', async () => {
    for (const role of ['meterflow_app', 'meterflow_worker']) {
      const { rows } = await db.pool.query<{ relname: string; relforcerowsecurity: boolean; privileged: boolean }>(
        `SELECT relname, relforcerowsecurity,
                has_table_privilege($1, oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                  OR has_any_column_privilege($1, oid, 'SELECT,INSERT,UPDATE,REFERENCES') AS privileged
           FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`,
        [role],
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        if (r.privileged) expect([role, r.relname, r.relforcerowsecurity]).toEqual([role, r.relname, true]);
      }
      const migrations = rows.find((r) => r.relname === 'schema_migrations');
      expect(migrations?.privileged).toBe(false);
    }
  });

  it('no service role is a superuser or bypasses row-level security', async () => {
    const { rows } = await db.pool.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = ANY($1)`,
      [[...SERVICE_ROLES]],
    );
    expect(rows.map((r) => r.rolname).sort()).toEqual([...SERVICE_ROLES].sort());
    for (const r of rows) expect([r.rolname, r.rolsuper, r.rolbypassrls]).toEqual([r.rolname, false, false]);
  });

  it("in one tenant's transaction, unfiltered SQL sees no other tenant's rows", async () => {
    const tables = ['customers', 'plans', 'subscriptions', 'usage_events', 'usage_daily', 'invoices', 'invoice_lines', 'webhook_endpoints', 'api_keys'];
    for (const tenant of [DEMO.acme, DEMO.globex]) {
      await inTenant(app, tenant, async () => {
        for (const table of tables) {
          const { rows } = await app.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${table}`);
          expect([table, rows.length > 0]).toEqual([table, true]);
          expect([table, rows.every((r) => r.tenant_id === tenant)]).toEqual([table, true]);
        }
      });
    }
  });

  it('refuses to write a row for another tenant', async () => {
    await inTenant(app, DEMO.acme, async () => {
      await expect(
        app.query(`INSERT INTO customers (id, tenant_id, name) VALUES (gen_random_uuid(), $1, 'Intruder')`, [DEMO.globex]),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('without a tenant nothing is visible and nothing can be written', async () => {
    await inTenant(app, null, async () => {
      for (const table of ['customers', 'usage_events', 'invoices']) {
        const { rows } = await app.query(`SELECT tenant_id FROM ${table}`);
        expect([table, rows.length]).toEqual([table, 0]);
      }
      await expect(
        app.query(`INSERT INTO customers (id, tenant_id, name) VALUES (gen_random_uuid(), $1, 'Nobody')`, [DEMO.acme]),
      ).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('the application role cannot read API key hashes', async () => {
    await inTenant(app, DEMO.acme, async () => {
      await expect(app.query('SELECT secret_hash FROM api_keys')).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('the application role cannot update or delete usage events', async () => {
    await inTenant(app, DEMO.acme, async () => {
      await expect(app.query(`UPDATE usage_events SET meter = 'x'`)).rejects.toMatchObject({ code: '42501' });
    });
    await inTenant(app, DEMO.acme, async () => {
      await expect(app.query('DELETE FROM usage_events')).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('the application role can read aggregates but cannot write them', async () => {
    await inTenant(app, DEMO.acme, async () => {
      const { rows } = await app.query<{ tenant_id: string }>('SELECT tenant_id FROM usage_daily');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenant_id === DEMO.acme)).toBe(true);
    });
    await inTenant(app, DEMO.acme, async () => {
      await expect(app.query('UPDATE usage_daily SET quantity = quantity + 1')).rejects.toMatchObject({ code: '42501' });
    });
    await inTenant(app, DEMO.acme, async () => {
      await expect(
        app.query(
          `INSERT INTO usage_daily (tenant_id, customer_id, meter, day, quantity, event_count)
           VALUES ($1, $2, 'api_calls', '2026-01-01', 1, 1)`,
          [DEMO.acme, DEMO.acmeCustomer],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });
    await inTenant(app, DEMO.acme, async () => {
      await expect(app.query('SELECT usage_daily_add()')).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('the key lookup finds an active key of any tenant and nothing for a revoked one', async () => {
    const parsed = parseApiKey(DEMO_KEYS.globex)!;
    await inTenant(app, null, async () => {
      const { rows } = await app.query<{ tenant_id: string; secret_hash: Buffer }>('SELECT * FROM api_key_lookup($1)', [
        parsed.id,
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0].tenant_id).toBe(DEMO.globex);
      expect(rows[0].secret_hash.equals(parsed.secretHash)).toBe(true);
    });

    await db.pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [parsed.id]);
    await inTenant(app, null, async () => {
      const { rows } = await app.query('SELECT * FROM api_key_lookup($1)', [parsed.id]);
      expect(rows).toHaveLength(0);
    });
    await db.pool.query('UPDATE api_keys SET revoked_at = NULL WHERE id = $1', [parsed.id]);

    await inTenant(worker, null, async () => {
      await expect(worker.query('SELECT * FROM api_key_lookup($1)', [parsed.id])).rejects.toMatchObject({ code: '42501' });
    });
  });

  it("the worker role reads every tenant's outbox and deliveries but cannot change the outbox or read customer data", async () => {
    await inTenant(worker, null, async () => {
      const { rows } = await worker.query<{ tenant_id: string }>('SELECT tenant_id FROM outbox');
      const tenants = new Set(rows.map((r) => r.tenant_id));
      expect(tenants.has(DEMO.acme)).toBe(true);
      expect(tenants.has(DEMO.globex)).toBe(true);
    });
    for (const tenant of [DEMO.acme, DEMO.globex]) {
      await inTenant(worker, null, async () => {
        await expect(worker.query('UPDATE outbox SET type = type WHERE tenant_id = $1', [tenant])).rejects.toMatchObject({
          code: '42501',
        });
      });
    }
    await inTenant(worker, null, async () => {
      const { rows } = await worker.query<{ tenant_id: string }>('SELECT tenant_id FROM webhook_deliveries');
      const tenants = new Set(rows.map((r) => r.tenant_id));
      expect(tenants.has(DEMO.acme)).toBe(true);
      expect(tenants.has(DEMO.globex)).toBe(true);
    });
    await inTenant(worker, null, async () => {
      await expect(worker.query('SELECT * FROM customers')).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('the worker role sees endpoints only of the tenant set in its transaction', async () => {
    await inTenant(worker, null, async () => {
      const { rows } = await worker.query('SELECT tenant_id FROM webhook_endpoints');
      expect(rows).toHaveLength(0);
    });
    await inTenant(worker, DEMO.acme, async () => {
      const { rows } = await worker.query<{ tenant_id: string }>('SELECT tenant_id FROM webhook_endpoints');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenant_id === DEMO.acme)).toBe(true);
    });
  });

  it('the application role cannot read webhook secrets', async () => {
    await inTenant(app, DEMO.acme, async () => {
      await expect(app.query('SELECT ciphertext FROM webhook_secrets')).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('the worker role reads secrets only of the tenant set in its transaction', async () => {
    await inTenant(worker, null, async () => {
      const { rows } = await worker.query('SELECT tenant_id FROM webhook_secrets');
      expect(rows).toHaveLength(0);
    });
    for (const tenant of [DEMO.acme, DEMO.globex]) {
      await inTenant(worker, tenant, async () => {
        const { rows } = await worker.query<{ tenant_id: string }>('SELECT tenant_id FROM webhook_secrets');
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r) => r.tenant_id === tenant)).toBe(true);
      });
    }
  });
});
