import { request as httpRequest } from 'node:http';
import { gzipSync } from 'node:zlib';
import { CustomersService } from '../../src/customers.service';
import { Db } from '../../src/db';
import { DEMO, seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { DEMO_KEYS } from './support/keys';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('request log', () => {
  let db: TestDatabase;
  let api: TestApi;
  let output: string[];

  beforeAll(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
    api = await startTestApi(db, { logs: true });
  });

  afterAll(async () => {
    await api?.close();
    await db?.drop();
  });

  beforeEach(() => {
    output = [];
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      jest.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: never[]) => {
        output.push(String(chunk));
        return write(chunk as string, ...rest);
      }) as typeof stream.write);
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Lines are written when the response finishes, which may be just after the client has read it.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  it('never writes credentials to the request log', async () => {
    const secrets = [DEMO_KEYS.acme, 'query-secret-789', 'bearer-secret-123', 'cookie-secret-456', 'wrong-key-secret-000'];

    const ok = await api.request('GET', '/v1/customers?apiKey=query-secret-789', {
      key: DEMO_KEYS.acme,
      headers: { authorization: 'Bearer bearer-secret-123', cookie: 'session=cookie-secret-456' },
    });
    expect(ok.status).toBe(200);
    const denied = await api.request('GET', '/v1/customers', { key: 'wrong-key-secret-000' });
    expect(denied.status).toBe(401);
    await settle();

    const logged = output.join('');
    expect(logged).toContain('/v1/customers');
    for (const secret of secrets) expect(logged).not.toContain(secret);
  });

  // The JSON of every line written so far.
  function logLines(): Record<string, unknown>[] {
    return output
      .join('')
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  // The JSON of every request line written so far.
  function requestLines(): Record<string, unknown>[] {
    return logLines().filter((line) => line.msg === 'request');
  }

  function errorLines(): Record<string, unknown>[] {
    return logLines().filter((line) => line.level === 'error');
  }

  /** Posts raw bytes with the given headers and resolves with the status and the exact body text. */
  function postRaw(path: string, payload: Buffer, headers: Record<string, string>): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        `${api.baseUrl}${path}`,
        { method: 'POST', agent: false, headers: { ...headers, 'content-length': String(payload.length) } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  it('logs method, path, status, duration, tenant and request id', async () => {
    const res = await api.request('GET', '/v1/customers?page=2', { key: DEMO_KEYS.acme });
    await settle();

    const [line] = requestLines();
    expect(Object.keys(line).sort()).toEqual([
      'aborted',
      'context',
      'durationMs',
      'method',
      'msg',
      'path',
      'requestId',
      'route',
      'status',
      'tenantId',
      'time',
      'level',
    ].sort());
    expect(line).toMatchObject({ method: 'GET', path: '/v1/customers', status: 200, tenantId: DEMO.acme });
    expect(typeof line.durationMs).toBe('number');
    expect(line.requestId).toBe(res.headers.get('x-request-id'));
  });

  it('logs a rejected request without its key', async () => {
    await api.request('GET', '/v1/customers', { key: 'wrong-key-secret-000' });
    await settle();

    const [line] = requestLines();
    expect(line).toMatchObject({ method: 'GET', path: '/v1/customers', status: 401 });
    expect(line.tenantId).toBeNull();
  });

  it('uses a well-formed incoming request id and replaces a malformed one', async () => {
    const kept = await api.request('GET', '/v1/customers', { headers: { 'x-request-id': 'abc-123' } });
    expect(kept.headers.get('x-request-id')).toBe('abc-123');

    for (const bad of ['bad id!', 'x'.repeat(65), '{"status":500}']) {
      const replaced = await api.request('GET', '/v1/customers', { headers: { 'x-request-id': bad } });
      expect(replaced.headers.get('x-request-id')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    }
    await settle();

    const ids = requestLines().map((line) => line.requestId);
    expect(ids[0]).toBe('abc-123');
    expect(ids.slice(1)).not.toContain('bad id!');
  });

  it('logs the route pattern, never the raw id', async () => {
    await api.request('GET', '/v1/invoices/123', { key: DEMO_KEYS.acme });
    await settle();

    const [line] = requestLines();
    expect(line).toMatchObject({ route: '/v1/invoices/:id', path: '/v1/invoices/123' });
  });

  it('logs a request the body parser refuses', async () => {
    const body = { events: [{ pad: 'x'.repeat(1_100_000) }] };
    const res = await api.request('POST', '/v1/events', {
      key: DEMO_KEYS.acme,
      body,
      headers: { 'x-request-id': 'too-big-1' },
    });
    expect(res.status).toBe(413);
    await settle();

    expect(requestLines().find((line) => line.requestId === 'too-big-1')).toMatchObject({ status: 413 });
  });

  // A body the parser refuses is the client's error: the request line records it, and no error line with a stack
  // trace makes it look like a fault of the server. The answers stay what Express's parser and Nest send.
  it.each([
    ['/v1/events', 1_100_000],
    ['/v1/customers', 110_000],
  ])('logs a body over the limit on %s only as a request line', async (path, size) => {
    const payload = Buffer.from(JSON.stringify({ pad: 'x'.repeat(size) }));
    const res = await postRaw(path, payload, {
      'content-type': 'application/json',
      'x-api-key': DEMO_KEYS.acme,
      'x-request-id': 'too-big-2',
    });
    expect(res.status).toBe(413);
    expect(res.text).toBe('{"statusCode":413,"message":"request entity too large"}');
    await settle();

    expect(requestLines().find((line) => line.requestId === 'too-big-2')).toMatchObject({ path, status: 413 });
    expect(errorLines()).toEqual([]);
  });

  it('logs a body that does not inflate only as a request line', async () => {
    const res = await postRaw('/v1/customers', Buffer.from('not gzip at all'), {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'x-api-key': DEMO_KEYS.acme,
      'x-request-id': 'bad-gzip-1',
    });
    expect(res.status).toBe(400);
    // The server answers with the inflater's message, "incorrect header check". Under Jest that error comes from
    // another realm, so `http-errors` inside the parser does not recognise it as an Error and uses its default message.
    expect(res.text).toMatch(/^\{"statusCode":400,"message":"(incorrect header check|Bad Request)"\}$/);
    await settle();

    expect(requestLines().find((line) => line.requestId === 'bad-gzip-1')).toMatchObject({ status: 400 });
    expect(errorLines()).toEqual([]);
  });

  it('logs malformed JSON only as a request line', async () => {
    const res = await postRaw('/v1/events', Buffer.from('{"events":'), {
      'content-type': 'application/json',
      'x-api-key': DEMO_KEYS.acme,
      'x-request-id': 'bad-json-1',
    });
    expect(res.status).toBe(400);
    const answer = JSON.parse(res.text) as Record<string, unknown>;
    expect(Object.keys(answer)).toEqual(['message', 'error', 'statusCode']);
    expect(answer).toMatchObject({ statusCode: 400, error: 'Bad Request' });
    await settle();

    expect(requestLines().find((line) => line.requestId === 'bad-json-1')).toMatchObject({ status: 400 });
    expect(errorLines()).toEqual([]);
  });

  it('logs a body with an unsupported encoding only as a request line', async () => {
    const res = await postRaw('/v1/customers', gzipSync('{}'), {
      'content-type': 'application/json',
      'content-encoding': 'br',
      'x-api-key': DEMO_KEYS.acme,
      'x-request-id': 'bad-encoding-1',
    });
    expect(res.status).toBe(415);
    expect(res.text).toBe('{"statusCode":415,"message":"unsupported content encoding \\"br\\""}');
    await settle();

    expect(requestLines().find((line) => line.requestId === 'bad-encoding-1')).toMatchObject({ status: 415 });
    expect(errorLines()).toEqual([]);
  });

  it('logs a request the client abandoned', async () => {
    const url = new URL(api.baseUrl);
    await new Promise<void>((resolve) => {
      const req = httpRequest(
        {
          host: url.hostname,
          port: url.port,
          method: 'POST',
          path: '/v1/events',
          headers: {
            'content-type': 'application/json',
            'content-length': '1000',
            'x-api-key': DEMO_KEYS.acme,
            'x-request-id': 'abandoned-1',
          },
        },
        () => undefined,
      );
      req.on('error', () => undefined);
      req.write('{"events":[');
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 50);
    });
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(requestLines().find((line) => line.requestId === 'abandoned-1')).toMatchObject({
      aborted: true,
      status: null,
    });
    expect(errorLines()).toEqual([]);
  });

  it('lines written while handling a request carry its request id', async () => {
    jest.spyOn(CustomersService.prototype, 'list').mockRejectedValue(new Error('boom'));

    const res = await api.request('GET', '/v1/customers', {
      key: DEMO_KEYS.acme,
      headers: { 'x-request-id': 'boom-1' },
    });
    expect(res.status).toBe(500);
    await settle();

    expect(res.text).toBe('{"statusCode":500,"message":"Internal server error"}');
    expect(errorLines()).toEqual([
      expect.objectContaining({ msg: 'boom', stack: expect.stringContaining('Error: boom'), requestId: 'boom-1', tenantId: DEMO.acme }),
    ]);
  });

  it('leaves successful probes out of the request log', async () => {
    expect((await api.request('GET', '/health')).status).toBe(200);
    expect((await api.request('GET', '/ready')).status).toBe(200);
    expect((await api.request('GET', '/health?x=1')).status).toBe(200);
    expect((await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme })).status).toBe(200);
    await settle();

    const lines = requestLines();
    expect(lines.filter((line) => line.path === '/health' || line.path === '/ready')).toEqual([]);
    expect(lines.find((line) => line.path === '/v1/customers')).toMatchObject({ status: 200 });
  });

  it('logs a probe that failed', async () => {
    jest.spyOn(api.get(Db), 'ping').mockRejectedValue(new Error('down'));

    expect((await api.request('GET', '/ready')).status).toBe(503);
    await settle();

    const lines = requestLines().filter((line) => line.path === '/ready');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ path: '/ready', status: 503 });
  });

  it('writes only valid JSON lines', async () => {
    await api.request('GET', '/v1/customers', { key: DEMO_KEYS.acme });
    await api.request('GET', '/v1/customers', { key: 'wrong-key-secret-000' });
    await settle();

    const lines = output.join('').split('\n').filter((line) => line !== '');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(typeof JSON.parse(line)).toBe('object');
  });
});
