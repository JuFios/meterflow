import { seedDemo } from '../../src/seed';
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
});
