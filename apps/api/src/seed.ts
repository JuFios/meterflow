import { createHash } from 'crypto';
import type { Pool } from 'pg';
import type { Plan } from '@meterflow/billing-core';

export const DEMO = {
  acme: '00000000-0000-4000-8000-00000000a000',
  globex: '00000000-0000-4000-8000-00000000b000',
  acmeCustomer: '00000000-0000-4000-8000-00000000a001',
  globexCustomer: '00000000-0000-4000-8000-00000000b001',
};

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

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

export async function seedDemo(pool: Pool): Promise<void> {
  await pool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Acme'), ($2, 'Globex') ON CONFLICT DO NOTHING`, [
    DEMO.acme,
    DEMO.globex,
  ]);
  await pool.query(`INSERT INTO api_keys (key_hash, tenant_id) VALUES ($1, $2), ($3, $4) ON CONFLICT DO NOTHING`, [
    hashKey('mk_acme_demo'),
    DEMO.acme,
    hashKey('mk_globex_demo'),
    DEMO.globex,
  ]);
  for (const t of [DEMO.acme, DEMO.globex]) {
    await pool.query(`INSERT INTO plans (id, tenant_id, definition) VALUES ('starter', $1, $2) ON CONFLICT DO NOTHING`, [
      t,
      JSON.stringify(STARTER),
    ]);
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
