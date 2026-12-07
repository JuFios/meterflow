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

  // The JSON of every request line written so far.
  function requestLines(): Record<string, unknown>[] {
    return output
      .join('')
      .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '') // terminal colour codes
      .split('\n')
      .filter((line) => line.includes('[http]'))
      .map((line) => JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>);
  }

  it('logs method, path, status, duration, tenant and request id', async () => {
    const res = await api.request('GET', '/v1/customers?page=2', { key: DEMO_KEYS.acme });
    await settle();

    const [line] = requestLines();
    expect(Object.keys(line).sort()).toEqual(['durationMs', 'method', 'path', 'requestId', 'status', 'tenantId']);
    expect(line).toMatchObject({ method: 'GET', path: '/v1/customers', status: 200, tenantId: DEMO.acme });
    expect(typeof line.durationMs).toBe('number');
    expect(line.requestId).toBe(res.headers.get('x-request-id'));
  });

  it('logs a rejected request without its key', async () => {
    await api.request('GET', '/v1/customers', { key: 'wrong-key-secret-000' });
    await settle();

    const [line] = requestLines();
    expect(line).toMatchObject({ method: 'GET', path: '/v1/customers', status: 401 });
    expect(line).not.toHaveProperty('tenantId');
  });

  it('uses a well-formed incoming request id and replaces a malformed one', async () => {
    const kept = await api.request('GET', '/health', { headers: { 'x-request-id': 'abc-123' } });
    expect(kept.headers.get('x-request-id')).toBe('abc-123');

    for (const bad of ['bad id!', 'x'.repeat(65), '{"status":500}']) {
      const replaced = await api.request('GET', '/health', { headers: { 'x-request-id': bad } });
      expect(replaced.headers.get('x-request-id')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    }
    await settle();

    const ids = requestLines().map((line) => line.requestId);
    expect(ids[0]).toBe('abc-123');
    expect(ids.slice(1)).not.toContain('bad id!');
  });
});
