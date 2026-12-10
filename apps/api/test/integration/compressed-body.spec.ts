import { request as httpRequest } from 'node:http';
import { gzipSync } from 'node:zlib';
import { seedDemo } from '../../src/seed';
import { TestApi, startTestApi } from './support/http';
import { TestDatabase, createTestDatabase } from './support/test-db';

/**
 * A valid gzip member with a body, followed by a zero byte and `junk` bytes the inflater cannot read. The junk must be
 * longer than one read of the request stream (64 KiB) to reach the inflater after the body has been parsed.
 */
function gzipWithTrailingJunk(body: string, junk: number): Buffer {
  return Buffer.concat([gzipSync(body), Buffer.from([0x00]), Buffer.alloc(junk, 0x58)]);
}

/** Posts raw bytes as gzip-encoded JSON, without an API key, and resolves with the status. */
function postGzip(api: TestApi, path: string, payload: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      `${api.baseUrl}${path}`,
      {
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': payload.length },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

// A gzip body with junk after its first member must not take the process down. The body is read before any route,
// guard or API key check, so one anonymous request is enough to reach this code on every route. The API runs inside
// the test process, where Jest turns an uncaught exception into a failure of the running test: a crash shows up as a
// failed test with the inflater's error ("incorrect header check") instead of ending the run.
describe('compressed request bodies', () => {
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

  // The inflater fails only after the response is sent, so give it time to reach the junk while the test still runs.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

  it.each([
    ['/v1/events', gzipWithTrailingJunk('{"events":[]}', 100_000)],
    ['/v1/customers', gzipWithTrailingJunk('{"name":"x"}', 90_000)],
  ])('answers %s and stays up', async (path, payload) => {
    expect(await postGzip(api, path, payload)).toBe(401);
    await settle();

    const health = await api.request('GET', '/health');
    expect(health.status).toBe(200);
  });
});
