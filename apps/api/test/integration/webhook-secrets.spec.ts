import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { verifyWebhook } from '@meterflow/billing-core';
import { createServer, Server } from 'http';
import type { AddressInfo } from 'net';
import { AppModule } from '../../src/app.module';
import { Db } from '../../src/db';
import { WorkerDb } from '../../src/worker-db';
import { DEMO, seedDemo } from '../../src/seed';
import { startDispatcher } from './support/dispatcher';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS, TEST_WEBHOOK_KEY } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

interface Received {
  body: string;
  signature: string | undefined;
}

describe('webhook secrets', () => {
  let db: TestDatabase;
  let api: TestApi;
  let receiver: Server | undefined;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await new Promise<void>((resolve) => (receiver ? receiver.close(() => resolve()) : resolve()));
    receiver = undefined;
    await api?.close();
    await db?.drop();
  });

  async function startReceiver(): Promise<{ url: string; received: Received[] }> {
    const received: Received[] = [];
    receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push({
          body: Buffer.concat(chunks).toString('utf8'),
          signature: req.headers['x-meterflow-signature'] as string | undefined,
        });
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => receiver!.listen(0, '127.0.0.1', resolve));
    const { port } = receiver.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/hook`, received };
  }

  const createEndpoint = (url: string) =>
    api.request('POST', '/v1/webhooks', { key: DEMO_KEYS.acme, body: { url } });

  const queueMessage = () =>
    db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.finalized', '{"n":1}')`, [
      DEMO.acme,
    ]);

  it('does not return endpoint secrets when listing endpoints', async () => {
    const created = await createEndpoint('https://receiver.example/hook');
    expect(created.status).toBe(201);

    const list = await api.request('GET', '/v1/webhooks', { key: DEMO_KEYS.acme });
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    for (const endpoint of list.body) expect(endpoint).not.toHaveProperty('secret');
    expect(list.text).not.toContain(created.body.secret);
  });

  it('generates the secret on the server and shows it once', async () => {
    const first = await createEndpoint('https://receiver.example/a');
    const second = await createEndpoint('https://receiver.example/b');
    expect(first.status).toBe(201);
    expect(first.body.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(second.body.secret).not.toBe(first.body.secret);

    const list = await api.request('GET', '/v1/webhooks', { key: DEMO_KEYS.acme });
    expect(list.body.map((e: { id: string }) => e.id).sort()).toEqual([first.body.id, second.body.id].sort());
    for (const endpoint of list.body) expect(endpoint).not.toHaveProperty('secret');
  });

  it('refuses a client-chosen secret', async () => {
    const res = await api.request('POST', '/v1/webhooks', {
      key: DEMO_KEYS.acme,
      body: { url: 'https://receiver.example/hook', secret: 'x' },
    });
    expect(res.status).toBe(400);
    const { rows } = await db.pool.query<{ n: string }>('SELECT count(*) AS n FROM webhook_endpoints');
    expect(rows[0].n).toBe('0');
  });

  it('stores the secret only encrypted', async () => {
    const created = await createEndpoint('https://receiver.example/hook');
    const secret: string = created.body.secret;

    const dumps = await db.pool.query<{ t: string }>(
      `SELECT row_to_json(t)::text AS t FROM webhook_secrets t
       UNION ALL SELECT row_to_json(e)::text FROM webhook_endpoints e
       UNION ALL SELECT encode(ciphertext, 'escape') FROM webhook_secrets
       UNION ALL SELECT encode(ciphertext, 'hex') FROM webhook_secrets`,
    );
    expect(dumps.rows.length).toBeGreaterThanOrEqual(4);
    for (const row of dumps.rows) expect(row.t).not.toContain(secret);

    const { rows } = await db.pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'webhook_endpoints' AND column_name = 'legacy_secret'`,
    );
    expect(rows).toEqual([]);
  });

  it('the dispatcher signs with the decrypted secret', async () => {
    const { url, received } = await startReceiver();
    const created = await createEndpoint(url);
    await queueMessage();

    const d = await startDispatcher(db);
    try {
      await d.runOnce();
    } finally {
      await d.close();
    }

    expect(received).toHaveLength(1);
    expect(received[0].signature).toBeDefined();
    const header = received[0].signature as string;
    const t = Number(/^t=(\d+)/.exec(header)![1]);
    expect(verifyWebhook(header, received[0].body, [created.body.secret], t)).toEqual({ ok: true });
  });

  it('skips an endpoint whose secret cannot be decrypted and logs only its id', async () => {
    const { url, received } = await startReceiver();
    const created = await createEndpoint(url);
    await db.pool.query(
      `UPDATE webhook_secrets SET ciphertext = set_byte(ciphertext, 0, get_byte(ciphertext, 0) # 1)`,
    );
    await queueMessage();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const d = await startDispatcher(db);
    try {
      await d.runOnce();
    } finally {
      await d.close();
    }

    expect(received).toHaveLength(0);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes(`webhook endpoint ${created.body.id}`))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain(created.body.secret);
      expect(line).not.toContain(TEST_WEBHOOK_KEY.toString('base64'));
      expect(line).not.toContain(TEST_WEBHOOK_KEY.toString('utf8'));
    }
  });

  it('the API refuses to start without a valid webhook secret key', async () => {
    const previous = process.env.WEBHOOK_SECRET_KEY;
    process.env.WEBHOOK_SECRET_KEY = 'short';
    try {
      const builder = Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(Db)
        .useValue(db.app)
        .overrideProvider(WorkerDb)
        .useValue(db.worker);
      const error = await builder.compile().then(
        () => undefined,
        (e: Error) => e,
      );
      expect(error).toBeDefined();
      expect(error!.message).toContain('WEBHOOK_SECRET_KEY');
      expect(error!.message).not.toContain('short');
    } finally {
      if (previous === undefined) delete process.env.WEBHOOK_SECRET_KEY;
      else process.env.WEBHOOK_SECRET_KEY = previous;
    }
  });
});
