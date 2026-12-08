import { ConsoleLogger, INestApplication, Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'net';
import { WEBHOOK_SECRET_KEY } from '../../../src/config';
import { WEBHOOK_DESTINATION_POLICY } from '../../../src/webhook-destination';
import { AppModule } from '../../../src/app.module';
import { Pool } from 'pg';
import { Db } from '../../../src/db';
import { configureHttp } from '../../../src/http-setup';
import { WorkerDb } from '../../../src/worker-db';
import type { DestinationOptions } from './dispatcher';
import { TEST_WEBHOOK_KEY } from './keys';
import { TestDatabase, processTimeZone, roleUrl } from './test-db';

export interface HttpResult {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  text: string;
  headers: Headers;
}

export interface RequestOptions {
  key?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface TestApi {
  request(method: string, path: string, opts?: RequestOptions): Promise<HttpResult>;
  /** Resolves a provider of the running application, e.g. to call the dispatcher directly. */
  get<T>(token: Type<T> | symbol): T;
  close(): Promise<void>;
}

/**
 * Starts the whole API on a random local port against a test database.
 * `logs: true` replaces Nest's testing logger, which drops log and warn lines, with the console logger.
 * `webhookDestinations` is the webhook destination policy the API runs under; tests run local receivers, so it allows
 * plain http and local addresses unless a test says otherwise.
 */
export async function startTestApi(
  db: TestDatabase,
  opts: { logs?: boolean; connectAs?: 'roles' | 'owner'; webhookDestinations?: DestinationOptions } = {},
): Promise<TestApi> {
  // Each API instance gets its own pools, as the application and worker roles; the API closes them on shutdown.
  const options = `-c TimeZone=${processTimeZone()}`;
  // `connectAs: 'owner'` connects both pools as the database owner, a superuser, so row-level security does not
  // apply. It lets a test prove that the checks in the code hold without the database's second line of defence.
  const owner = opts.connectAs === 'owner';
  const appDb = () => new Db(new Pool({ connectionString: owner ? db.url : roleUrl(db.name, 'app'), options }));
  const workerDb = () =>
    new WorkerDb(new Pool({ connectionString: owner ? db.url : roleUrl(db.name, 'worker'), options }));

  // The dispatcher polls on a timer; keep it from firing while a test runs.
  const previousInterval = process.env.DISPATCH_INTERVAL_MS;
  process.env.DISPATCH_INTERVAL_MS = '3600000';

  let app: INestApplication | undefined;
  try {
    const builder = Test.createTestingModule({ imports: [AppModule] }).overrideProvider(Db)
      .useFactory({ factory: appDb })
      .overrideProvider(WorkerDb)
      .useFactory({ factory: workerDb })
      .overrideProvider(WEBHOOK_SECRET_KEY)
      .useValue(TEST_WEBHOOK_KEY)
      .overrideProvider(WEBHOOK_DESTINATION_POLICY)
      .useValue({
        allowHttp: opts.webhookDestinations?.allowHttp ?? true,
        allowPrivateAddresses: opts.webhookDestinations?.allowPrivateAddresses ?? true,
      });
    if (opts.logs) builder.setLogger(new ConsoleLogger());
    const moduleRef = await builder.compile();
    const express = moduleRef.createNestApplication<NestExpressApplication>();
    configureHttp(express);
    app = express;
    await app.listen(0, '127.0.0.1');
  } catch (err) {
    await app?.close();
    throw err;
  } finally {
    if (previousInterval === undefined) delete process.env.DISPATCH_INTERVAL_MS;
    else process.env.DISPATCH_INTERVAL_MS = previousInterval;
  }

  const started = app;
  const { port } = started.getHttpServer().address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    async request(method, path, { key, body, headers = {} } = {}) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(key === undefined ? {} : { 'x-api-key': key }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: unknown = undefined;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      return { status: res.status, body: parsed, text, headers: res.headers };
    },
    get: <T>(token: Type<T> | symbol) => started.get<T>(token),
    async close() {
      await started.close();
    },
  };
}
