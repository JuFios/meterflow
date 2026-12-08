import type { Pool } from 'pg';
import type { Plan } from '@meterflow/billing-core';
import { parseApiKey } from './api-key';

export const DEMO = {
  acme: '00000000-0000-4000-8000-00000000a000',
  globex: '00000000-0000-4000-8000-00000000b000',
  acmeCustomer: '00000000-0000-4000-8000-00000000a001',
  globexCustomer: '00000000-0000-4000-8000-00000000b001',
};

export const DEMO_KEYS = {
  acme: `mf_acacacacacac0001_${'0123456789abcdef'.repeat(4)}`,
  globex: `mf_6b6b6b6b6b6b0002_${'fedcba9876543210'.repeat(4)}`,
};

const STARTER: Plan = {
  id: 'starter',
  name: 'Starter',
  baseCents: 4900,
  meters: {
    api_calls: {
      model: 'graduated',
      tiers: [
        { upTo: '100000', unitPrice: '0' },
        { upTo: '1000000', unitPrice: '0.0023' },
        { upTo: null, unitPrice: '0.0011' },
      ],
    },
    storage_gb: { model: 'per_unit', unitPrice: '0.023' },
  },
};

const GROWTH: Plan = {
  id: 'growth',
  name: 'Growth',
  baseCents: 9900,
  meters: {
    api_calls: { model: 'per_unit', unitPrice: '0.001' },
    storage_gb: { model: 'per_unit', unitPrice: '0.02' },
  },
};

export async function seedDemo(pool: Pool): Promise<void> {
  await pool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Acme'), ($2, 'Globex') ON CONFLICT DO NOTHING`, [
    DEMO.acme,
    DEMO.globex,
  ]);
  for (const [tenantId, key] of [
    [DEMO.acme, DEMO_KEYS.acme],
    [DEMO.globex, DEMO_KEYS.globex],
  ]) {
    const parsed = parseApiKey(key)!;
    await pool.query(
      `INSERT INTO api_keys (id, tenant_id, secret_hash, name) VALUES ($1, $2, $3, 'demo key') ON CONFLICT DO NOTHING`,
      [parsed.id, tenantId, parsed.secretHash],
    );
  }
  for (const t of [DEMO.acme, DEMO.globex]) {
    for (const plan of [STARTER, GROWTH]) {
      await pool.query(`INSERT INTO plans (id, tenant_id, definition) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [
        plan.id,
        t,
        JSON.stringify(plan),
      ]);
    }
  }
  await pool.query(
    `INSERT INTO customers (id, tenant_id, name) VALUES ($1, $2, 'Acme Rockets'), ($3, $4, 'Globex Labs') ON CONFLICT DO NOTHING`,
    [DEMO.acmeCustomer, DEMO.acme, DEMO.globexCustomer, DEMO.globex],
  );
  const { rowCount } = await pool.query(`SELECT 1 FROM subscriptions WHERE tenant_id = $1`, [DEMO.acme]);
  if (!rowCount) {
    await pool.query(
      `INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at) VALUES
         ($1, $2, 'starter', '2026-01-01T00:00:00Z'), ($3, $4, 'starter', '2026-01-01T00:00:00Z')`,
      [DEMO.acme, DEMO.acmeCustomer, DEMO.globex, DEMO.globexCustomer],
    );
  }
}
