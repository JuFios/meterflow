import { Logger } from '@nestjs/common';
import { verifyWebhook } from '@meterflow/billing-core';
import { randomBytes, randomUUID } from 'crypto';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { DEMO, seedDemo } from '../../src/seed';
import { startDispatcher } from './support/dispatcher';
import { TestApi, logText, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('tenant isolation', () => {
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

  it("does not show one tenant's invoice to another", async () => {
    const run = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month: '2026-11' } });
    expect(run.status).toBe(201);
    const [invoiceId] = run.body.invoiceIds as number[];

    const own = await api.request('GET', `/v1/invoices/${invoiceId}`, { key: DEMO_KEYS.acme });
    expect(own.status).toBe(200);

    const foreign = await api.request('GET', `/v1/invoices/${invoiceId}`, { key: DEMO_KEYS.globex });
    expect(foreign.status).toBe(404);
  });

  it.each([
    ["another tenant's customer", DEMO.globexCustomer],
    ['a customer that does not exist', randomUUID()],
  ])('refuses usage for a customer the caller does not have (%s)', async (_label, customerId) => {
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: {
        events: [
          { idempotencyKey: 'cross-1', customerId, meter: 'api_calls', quantity: '5', occurredAt: '2026-11-10T00:00:00Z' },
        ],
      },
    });

    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ status: 'rejected', reason: 'unknown_customer' });
    const { rows } = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM usage_events WHERE customer_id = $1',
      [customerId],
    );
    expect(rows[0].n).toBe(0);
  });
});

const USAGE_QUERY = 'from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z';

interface AcmeIds {
  customer: string;
  invoice: string;
  keys: string[];
  webhook: string;
  delivery: string;
}

interface MatrixContext {
  api: TestApi;
  db: TestDatabase;
  acme: AcmeIds;
  connectAs: 'roles' | 'owner';
}

interface MatrixRow {
  name: string;
  check: (ctx: MatrixContext) => Promise<void>;
}

// Records a late November event for the acme customer and runs November; returns the adjustment id.
async function createAdjustment(api: TestApi, acme: AcmeIds): Promise<number> {
  const event = await api.request('POST', '/v1/events', {
    key: DEMO_KEYS.acme,
    body: {
      events: [
        {
          idempotencyKey: 'late-adjustment',
          customerId: acme.customer,
          meter: 'api_calls',
          quantity: '5',
          occurredAt: '2026-11-20T00:00:00Z',
        },
      ],
    },
  });
  expect(event.status).toBe(200);
  const run = await api.request('POST', '/v1/invoices/run', { key: DEMO_KEYS.acme, body: { month: '2026-11' } });
  expect(run.status).toBeLessThan(300);
  expect(run.body.adjustmentIds).toHaveLength(1);
  return run.body.adjustmentIds[0];
}

const idsOf = (list: unknown): string[] => (list as { id: unknown }[]).map((item) => String(item.id));

interface Receiver {
  url: string;
  received: { body: string; signature: string }[];
  close(): Promise<void>;
}

// A local webhook receiver, so dispatch tests never reach the network.
async function startReceiver(): Promise<Receiver> {
  const received: Receiver['received'] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const signature = String(req.headers['x-meterflow-signature']);
      received.push({ body: Buffer.concat(chunks).toString('utf8'), signature });
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// A UTC midnight two days ahead of the database clock, always beyond the minimum notice of a plan change.
async function futureMidnight(db: TestDatabase): Promise<string> {
  const { rows } = await db.pool.query<{ d: Date }>(
    `SELECT (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '2 days') AT TIME ZONE 'UTC' AS d`,
  );
  return rows[0].d.toISOString();
}

const countSubscriptions = async (db: TestDatabase, tenantId: string): Promise<number> =>
  (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM subscriptions WHERE tenant_id = $1', [tenantId]))
    .rows[0].n;

const insertPlan = (db: TestDatabase, tenantId: string, id: string) =>
  db.pool.query(`INSERT INTO plans (id, tenant_id, definition) VALUES ($1, $2, $3)`, [
    id,
    tenantId,
    JSON.stringify({ id, name: 'Only', baseCents: 1, meters: {} }),
  ]);

const matrix: MatrixRow[] = [
  {
    name: "GET another tenant's customer is 404, identical to an unknown one",
    check: async ({ api, acme }) => {
      const foreign = await api.request('GET', `/v1/customers/${acme.customer}`, { key: DEMO_KEYS.globex });
      const missing = await api.request('GET', `/v1/customers/${randomUUID()}`, { key: DEMO_KEYS.globex });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
    },
  },
  {
    name: "GET another tenant's customer usage is 404, identical to an unknown one",
    check: async ({ api, acme }) => {
      const foreign = await api.request('GET', `/v1/customers/${acme.customer}/usage?${USAGE_QUERY}`, {
        key: DEMO_KEYS.globex,
      });
      const missing = await api.request('GET', `/v1/customers/${randomUUID()}/usage?${USAGE_QUERY}`, {
        key: DEMO_KEYS.globex,
      });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
    },
  },
  {
    name: "GET another tenant's customer daily usage is 404, identical to an unknown one",
    check: async ({ api, acme }) => {
      const query = 'from=2026-11-01&to=2026-12-01';
      const foreign = await api.request('GET', `/v1/customers/${acme.customer}/usage/daily?${query}`, {
        key: DEMO_KEYS.globex,
      });
      const missing = await api.request('GET', `/v1/customers/${randomUUID()}/usage/daily?${query}`, {
        key: DEMO_KEYS.globex,
      });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
    },
  },
  {
    name: "GET another tenant's invoice is 404, identical to an unused id",
    check: async ({ api, acme }) => {
      const foreign = await api.request('GET', `/v1/invoices/${acme.invoice}`, {
        key: DEMO_KEYS.globex,
      });
      const missing = await api.request('GET', '/v1/invoices/999999', {
        key: DEMO_KEYS.globex,
      });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
    },
  },
  {
    name: "POST another tenant's invoice void is 404, identical to an unused id",
    check: async ({ api, acme }) => {
      const foreign = await api.request('POST', `/v1/invoices/${acme.invoice}/void`, { key: DEMO_KEYS.globex });
      const missing = await api.request('POST', '/v1/invoices/999999/void', { key: DEMO_KEYS.globex });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      const still = await api.request('GET', `/v1/invoices/${acme.invoice}`, { key: DEMO_KEYS.acme });
      expect(still.body.status).toBe('issued');
    },
  },
  {
    name: "GET another tenant's adjustment is 404",
    check: async ({ api, acme }) => {
      const adjustment = await createAdjustment(api, acme);
      const foreign = await api.request('GET', `/v1/invoices/${adjustment}`, { key: DEMO_KEYS.globex });
      const missing = await api.request('GET', '/v1/invoices/999999', { key: DEMO_KEYS.globex });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
    },
  },
  {
    name: "POST void of another tenant's adjustment is 404 and changes nothing",
    check: async ({ api, acme }) => {
      const adjustment = await createAdjustment(api, acme);
      const foreign = await api.request('POST', `/v1/invoices/${adjustment}/void`, { key: DEMO_KEYS.globex });
      const missing = await api.request('POST', '/v1/invoices/999999/void', { key: DEMO_KEYS.globex });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      const still = await api.request('GET', `/v1/invoices/${adjustment}`, { key: DEMO_KEYS.acme });
      expect(still.body.status).toBe('issued');
    },
  },
  {
    name: "revoking another tenant's API key is 404 and leaves the key working",
    check: async ({ api, db, acme }) => {
      const missingId = randomBytes(8).toString('hex');
      const missing = await api.request('POST', `/v1/api-keys/${missingId}/revoke`, { key: DEMO_KEYS.globex });
      for (const keyId of acme.keys) {
        const foreign = await api.request('POST', `/v1/api-keys/${keyId}/revoke`, { key: DEMO_KEYS.globex });
        expect(foreign.status).toBe(404);
        expect(foreign.body).toEqual(missing.body);
      }
      const still = await api.request('GET', '/v1/customers', {
        key: DEMO_KEYS.acme,
      });
      expect(still.status).toBe(200);
      const { rows } = await db.pool.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM api_keys WHERE id = ANY($1)',
        [acme.keys],
      );
      expect(rows).toHaveLength(acme.keys.length);
      for (const row of rows) expect(row.revoked_at).toBeNull();
    },
  },
  {
    name: "usage for another tenant's customer is refused and writes nothing",
    check: async ({ api, db, acme }) => {
      const before = await db.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM usage_events WHERE customer_id = $1',
        [acme.customer],
      );
      const res = await api.request('POST', '/v1/events', {
        key: DEMO_KEYS.globex,
        body: {
          events: [
            {
              idempotencyKey: 'matrix-1',
              customerId: acme.customer,
              meter: 'api_calls',
              quantity: '1',
              occurredAt: '2026-11-11T00:00:00Z',
            },
          ],
        },
      });
      expect(res.status).toBe(200);
      expect(res.body.results[0]).toMatchObject({ status: 'rejected', reason: 'unknown_customer' });
      const globex = await db.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM usage_events WHERE tenant_id = $1',
        [DEMO.globex],
      );
      expect(globex.rows[0].n).toBe(0);
      const after = await db.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM usage_events WHERE customer_id = $1',
        [acme.customer],
      );
      expect(after.rows[0].n).toBe(before.rows[0].n);
    },
  },
  {
    name: "running invoices as another tenant touches only that tenant's customers",
    check: async ({ api, db }) => {
      const count = () =>
        db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM invoices WHERE tenant_id = $1', [DEMO.acme]);
      const before = await count();
      const run = await api.request('POST', '/v1/invoices/run', {
        key: DEMO_KEYS.globex,
        body: { month: '2026-11' },
      });
      expect(run.status).toBe(201);
      expect(run.body.invoiceIds.length).toBeGreaterThan(0);
      for (const id of run.body.invoiceIds as number[]) {
        const invoice = await api.request('GET', `/v1/invoices/${id}`, {
          key: DEMO_KEYS.globex,
        });
        expect(invoice.status).toBe(200);
        expect(invoice.body.customer_id).toBe(DEMO.globexCustomer);
      }
      expect((await count()).rows[0].n).toBe(before.rows[0].n);
    },
  },
  {
    name: "the dispatcher delivers a tenant's messages only to that tenant's endpoints",
    check: async ({ api, db, connectAs }) => {
      const acmeReceiver = await startReceiver();
      const globexReceiver = await startReceiver();
      try {
        const acmeEndpoint = await api.request('POST', '/v1/webhooks', {
          key: DEMO_KEYS.acme,
          body: { url: acmeReceiver.url },
        });
        const globexEndpoint = await api.request('POST', '/v1/webhooks', {
          key: DEMO_KEYS.globex,
          body: { url: globexReceiver.url },
        });
        expect([acmeEndpoint.status, globexEndpoint.status]).toEqual([201, 201]);
        await db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.finalized', '{}')`, [
          DEMO.acme,
        ]);

        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const d = await startDispatcher(db, { connectAs });
        try {
          await d.runOnce();
        } finally {
          await d.close();
        }

        // The secrets' associated data would also stop a delivery to another tenant's endpoint; the endpoint
        // must not even be considered, or the code line would rest on the encryption alone.
        const lines = warn.mock.calls.map((c) => logText(c[0]));
        expect(lines.filter((l) => l.startsWith(`webhook endpoint ${globexEndpoint.body.id}:`))).toEqual([]);
        expect(acmeReceiver.received.length).toBeGreaterThan(0);
        for (const r of acmeReceiver.received) {
          const t = Number(/^t=(\d+)/.exec(r.signature)![1]);
          expect(verifyWebhook(r.signature, r.body, [acmeEndpoint.body.secret], t)).toEqual({ ok: true });
        }
        expect(globexReceiver.received).toHaveLength(0);
      } finally {
        jest.restoreAllMocks();
        await acmeReceiver.close();
        await globexReceiver.close();
      }
    },
  },
  {
    name: "another tenant's endpoint secret cannot be rotated",
    check: async ({ api, db }) => {
      const endpoint = await api.request('POST', '/v1/webhooks', {
        key: DEMO_KEYS.acme,
        body: { url: 'http://127.0.0.1:9/hook' },
      });
      expect(endpoint.status).toBe(201);
      const secretsOf = () =>
        db.pool.query<{ id: string; expires_at: Date | null }>(
          'SELECT id, expires_at FROM webhook_secrets WHERE endpoint_id = $1 ORDER BY id',
          [endpoint.body.id],
        );
      const before = await secretsOf();

      const res = await api.request('POST', `/v1/webhooks/${endpoint.body.id}/rotate-secret`, {
        key: DEMO_KEYS.globex,
      });

      expect(res.status).toBe(404);
      const after = await secretsOf();
      expect(after.rows).toHaveLength(1);
      expect(after.rows[0].expires_at).toBeNull();
      expect(after.rows[0].id).toBe(before.rows[0].id);
    },
  },
  {
    name: "another tenant's endpoint cannot be disabled",
    check: async ({ api, db, acme }) => {
      const foreign = await api.request('POST', `/v1/webhooks/${acme.webhook}/disable`, { key: DEMO_KEYS.globex });
      const missing = await api.request('POST', '/v1/webhooks/999999/disable', { key: DEMO_KEYS.globex });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      const { rows } = await db.pool.query('SELECT disabled_at FROM webhook_endpoints WHERE id = $1', [acme.webhook]);
      expect(rows).toEqual([{ disabled_at: null }]);
      const delivery = await db.pool.query('SELECT status FROM webhook_deliveries WHERE id = $1', [acme.delivery]);
      expect(delivery.rows).toEqual([{ status: 'pending' }]);
    },
  },
  {
    name: "another tenant's delivery attempts are not found",
    check: async ({ api, acme }) => {
      const own = await api.request('GET', `/v1/webhooks/deliveries/${acme.delivery}/attempts`, { key: DEMO_KEYS.acme });
      expect(own.status).toBe(200);
      const foreign = await api.request('GET', `/v1/webhooks/deliveries/${acme.delivery}/attempts`, {
        key: DEMO_KEYS.globex,
      });
      const missing = await api.request('GET', '/v1/webhooks/deliveries/999999/attempts', { key: DEMO_KEYS.globex });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
    },
  },
  {
    name: "another tenant's delivery cannot be retried",
    check: async ({ api, db, acme }) => {
      await db.pool.query(`UPDATE webhook_deliveries SET status = 'dead' WHERE id = $1`, [acme.delivery]);
      const foreign = await api.request('POST', `/v1/webhooks/deliveries/${acme.delivery}/retry`, {
        key: DEMO_KEYS.globex,
      });
      const missing = await api.request('POST', '/v1/webhooks/deliveries/999999/retry', { key: DEMO_KEYS.globex });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      const { rows } = await db.pool.query('SELECT status FROM webhook_deliveries WHERE id = $1', [acme.delivery]);
      expect(rows).toEqual([{ status: 'dead' }]);
    },
  },
  {
    name: "the deliveries list shows only the caller's deliveries",
    check: async ({ api, acme }) => {
      const own = await api.request('GET', '/v1/webhooks/deliveries', { key: DEMO_KEYS.acme });
      expect(idsOf(own.body)).toContain(acme.delivery);
      const res = await api.request('GET', '/v1/webhooks/deliveries', { key: DEMO_KEYS.globex });
      expect(res.status).toBe(200);
      expect(idsOf(res.body)).not.toContain(acme.delivery);
      expect(res.body).toEqual([]);
    },
  },
  {
    name: "GET another tenant's customer subscriptions is 404, identical to an unknown one",
    check: async ({ api, acme }) => {
      const foreign = await api.request('GET', `/v1/customers/${acme.customer}/subscriptions`, { key: DEMO_KEYS.globex });
      const missing = await api.request('GET', `/v1/customers/${randomUUID()}/subscriptions`, { key: DEMO_KEYS.globex });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
    },
  },
  {
    name: "POST a plan change for another tenant's customer is 404 and writes nothing",
    check: async ({ api, db, acme }) => {
      const before = await countSubscriptions(db, DEMO.acme);
      const effectiveAt = await futureMidnight(db);
      const foreign = await api.request('POST', `/v1/customers/${acme.customer}/subscription`, {
        key: DEMO_KEYS.globex,
        body: { planId: 'growth', effectiveAt },
      });
      const missing = await api.request('POST', `/v1/customers/${randomUUID()}/subscription`, {
        key: DEMO_KEYS.globex,
        body: { planId: 'growth', effectiveAt },
      });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(await countSubscriptions(db, DEMO.acme)).toBe(before);
      const ended = await db.pool.query('SELECT 1 FROM subscriptions WHERE tenant_id = $1 AND ended_at IS NOT NULL', [
        DEMO.acme,
      ]);
      expect(ended.rows).toHaveLength(0);
    },
  },
  {
    name: "POST a cancellation for another tenant's customer is 404 and writes nothing",
    check: async ({ api, db, acme }) => {
      const effectiveAt = await futureMidnight(db);
      const foreign = await api.request('POST', `/v1/customers/${acme.customer}/subscription/cancel`, {
        key: DEMO_KEYS.globex,
        body: { effectiveAt },
      });
      const missing = await api.request('POST', `/v1/customers/${randomUUID()}/subscription/cancel`, {
        key: DEMO_KEYS.globex,
        body: { effectiveAt },
      });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      const ended = await db.pool.query('SELECT 1 FROM subscriptions WHERE tenant_id = $1 AND ended_at IS NOT NULL', [
        DEMO.acme,
      ]);
      expect(ended.rows).toHaveLength(0);
    },
  },
  {
    name: "POST a plan change with another tenant's plan is 400 unknown plan and writes nothing",
    check: async ({ api, db, acme }) => {
      await insertPlan(db, DEMO.globex, 'globex-only');
      const before = await countSubscriptions(db, DEMO.acme);
      const res = await api.request('POST', `/v1/customers/${acme.customer}/subscription`, {
        key: DEMO_KEYS.acme,
        body: { planId: 'globex-only', effectiveAt: await futureMidnight(db) },
      });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('unknown plan');
      expect(await countSubscriptions(db, DEMO.acme)).toBe(before);
    },
  },
  {
    name: "the plans list of another tenant contains nothing of the owner's",
    check: async ({ api, db }) => {
      await insertPlan(db, DEMO.acme, 'acme-only');
      const res = await api.request('GET', '/v1/plans', { key: DEMO_KEYS.globex });
      expect(res.status).toBe(200);
      expect(idsOf(res.body)).not.toContain('acme-only');
      expect(res.text).not.toContain('acme-only');
    },
  },
  {
    name: "the reconciliation of another tenant contains nothing of the owner's",
    check: async ({ api, acme }) => {
      const res = await api.request('GET', '/v1/reconciliation?month=2026-11', { key: DEMO_KEYS.globex });
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(acme.customer);
    },
  },
  ...[
    ['customers', '/v1/customers'],
    ['invoices', '/v1/invoices'],
    ['webhooks', '/v1/webhooks'],
    ['api keys', '/v1/api-keys'],
  ].map(([label, path]): MatrixRow => ({
    name: `the ${label} list of another tenant contains nothing of the owner's`,
    check: async ({ api, acme }) => {
      const res = await api.request('GET', path, { key: DEMO_KEYS.globex });
      expect(res.status).toBe(200);
      const ids = idsOf(res.body);
      for (const forbidden of [acme.customer, acme.invoice, acme.webhook, ...acme.keys]) {
        expect(ids).not.toContain(forbidden);
      }
      expect(res.text).not.toContain(acme.customer);
      for (const keyId of acme.keys) expect(res.text).not.toContain(keyId);
    },
  })),
];

describe.each([
  ['with row-level security', 'roles'],
  ['with code checks alone (owner connection, row-level security bypassed)', 'owner'],
] as const)('isolation matrix %s', (_label, connectAs) => {
  let db: TestDatabase;
  let api: TestApi;
  let acme: AcmeIds;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db, { connectAs });

    const event = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body: {
        events: [
          {
            idempotencyKey: 'seed-1',
            customerId: DEMO.acmeCustomer,
            meter: 'api_calls',
            quantity: '10',
            occurredAt: '2026-11-10T00:00:00Z',
          },
        ],
      },
    });
    expect(event.status).toBe(200);
    const run = await api.request('POST', '/v1/invoices/run', {
      key: DEMO_KEYS.acme,
      body: { month: '2026-11' },
    });
    expect(run.status).toBe(201);
    const webhook = await api.request('POST', '/v1/webhooks', {
      key: DEMO_KEYS.acme,
      body: { url: 'http://127.0.0.1:9/hook' }, // a closed local port: dispatch tests never reach the network
    });
    expect(webhook.status).toBe(201);
    // The owner queues a message; the trigger creates the delivery to the endpoint above.
    await db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}')`, [
      DEMO.acme,
    ]);
    const delivery = await db.pool.query<{ id: string }>('SELECT id FROM webhook_deliveries WHERE tenant_id = $1', [
      DEMO.acme,
    ]);
    expect(delivery.rows).toHaveLength(1);
    const extra = await api.request('POST', '/v1/api-keys', {
      key: DEMO_KEYS.acme,
      body: { name: 'extra' },
    });
    expect(extra.status).toBe(201);
    const keys = await api.request('GET', '/v1/api-keys', {
      key: DEMO_KEYS.acme,
    });
    acme = {
      customer: DEMO.acmeCustomer,
      invoice: String(run.body.invoiceIds[0]),
      keys: idsOf(keys.body),
      webhook: String(webhook.body.id),
      delivery: String(delivery.rows[0].id),
    };
    expect(acme.keys.length).toBeGreaterThanOrEqual(2);
  });

  afterEach(async () => {
    await api?.close();
    await db?.drop();
  });

  it.each(matrix.map((row) => [row.name, row] as const))('%s', async (_name, row) => {
    await row.check({ api, db, acme, connectAs });
  });

  it('shows the owner its own resources', async () => {
    const customer = await api.request('GET', `/v1/customers/${acme.customer}`, { key: DEMO_KEYS.acme });
    expect(customer.status).toBe(200);
    expect(customer.body).toEqual({
      id: DEMO.acmeCustomer,
      name: 'Acme Rockets',
    });
    const usage = await api.request('GET', `/v1/customers/${acme.customer}/usage?${USAGE_QUERY}`, {
      key: DEMO_KEYS.acme,
    });
    expect(usage.status).toBe(200);
    expect(usage.body).toHaveProperty('api_calls');
  });
});

describe('malformed ids', () => {
  let db: TestDatabase;
  let api: TestApi;

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterAll(async () => {
    await api?.close();
    await db?.drop();
  });

  it.each([
    ['GET', '/v1/customers/not-a-uuid'],
    ['GET', `/v1/customers/not-a-uuid/usage?${USAGE_QUERY}`],
    ['GET', '/v1/invoices/99999999999999999999'],
    ['GET', '/v1/invoices/abc'],
    ['GET', '/v1/invoices/0'],
    ['GET', '/v1/invoices/-1'],
    ['POST', '/v1/api-keys/x/revoke'],
  ])('%s %s is 404', async (method, path) => {
    const res = await api.request(method, path, { key: DEMO_KEYS.acme });
    expect(res.status).toBe(404);
  });
});

describe('row-level security without the code checks', () => {
  let db: TestDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    await db?.drop();
  });

  it("the starter's unscoped invoice query finds nothing of another tenant", async () => {
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO invoices (tenant_id, customer_id, period_start, period_end, total_cents, status)
       VALUES ($1, $2, '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 100, 'draft') RETURNING id`,
      [DEMO.acme, DEMO.acmeCustomer],
    );
    const invoiceId = rows[0].id;
    const query = (tenant: string) =>
      db.app.withTenant(tenant, (q) => q.query('SELECT * FROM invoices WHERE id = $1', [invoiceId]));
    expect((await query(DEMO.globex)).rows).toHaveLength(0);
    expect((await query(DEMO.acme)).rows).toHaveLength(1);
  });

  it("the starter's unchecked usage insert for another tenant's customer is refused", async () => {
    const insert = (tenantId: string) =>
      db.app.withTenant(DEMO.globex, (q) =>
        q.query(
          `INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
           VALUES ($1, 'k', $2, 'api_calls', 1, '2026-11-01T00:00:00Z')`,
          [tenantId, DEMO.acmeCustomer],
        ),
      );
    await expect(insert(DEMO.globex)).rejects.toMatchObject({ code: '23503' });
    await expect(insert(DEMO.acme)).rejects.toMatchObject({ code: '42501' });
  });

  it('unfiltered lists show only the scoped tenant', async () => {
    const { rows } = await db.app.withTenant(DEMO.globex, (q) => q.query<{ id: string }>('SELECT id FROM customers'));
    expect(rows.map((r) => r.id)).toEqual([DEMO.globexCustomer]);
  });
});
