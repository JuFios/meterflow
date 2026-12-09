import { INestApplication, Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'net';
import { API_METRICS_CONFIG, WEBHOOK_SECRET_KEY } from '../../../src/config';
import { WEBHOOK_DESTINATION_POLICY } from '../../../src/webhook-destination';
import { AppModule } from '../../../src/app.module';
import { Pool } from 'pg';
import { Db } from '../../../src/db';
import { configureHttp } from '../../../src/http-setup';
import { JsonLogger } from '../../../src/json-logger';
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
  /** Address the API listens on, for tests that need a raw socket. */
  baseUrl: string;
  request(method: string, path: string, opts?: RequestOptions): Promise<HttpResult>;
  /** Resolves a provider of the running application. */
  get<T>(token: Type<T> | symbol): T;
  close(): Promise<void>;
}

/**
 * Starts the whole API on a random local port against a test database.
 * `logs: true` replaces Nest's testing logger, which drops log and warn lines, with the JSON logger.
 * `webhookDestinations` is the webhook destination policy the API runs under; tests run local receivers, so it allows
 * plain http and local addresses unless a test says otherwise. `metricsPort` is where the metrics server listens;
 * by default none runs.
 */
export async function startTestApi(
  db: TestDatabase,
  opts: { logs?: boolean; connectAs?: 'roles' | 'owner'; webhookDestinations?: DestinationOptions; metricsPort?: number } = {},
): Promise<TestApi> {
  // Each API instance gets its own pool, as the application role; the API closes it on shutdown.
  const options = `-c TimeZone=${processTimeZone()}`;
  // `connectAs: 'owner'` connects as the database owner, a superuser, so row-level security does not
  // apply. It lets a test prove that the checks in the code hold without the database's second line of defence.
  const owner = opts.connectAs === 'owner';
  const appDb = () => new Db(new Pool({ connectionString: owner ? db.url : roleUrl(db.name, 'app'), options }));

  let app: INestApplication | undefined;
  try {
    const builder = Test.createTestingModule({ imports: [AppModule] }).overrideProvider(Db)
      .useFactory({ factory: appDb })
      .overrideProvider(API_METRICS_CONFIG)
      .useValue({ port: opts.metricsPort ?? 0 })
      .overrideProvider(WEBHOOK_SECRET_KEY)
      .useValue(TEST_WEBHOOK_KEY)
      .overrideProvider(WEBHOOK_DESTINATION_POLICY)
      .useValue({
        allowHttp: opts.webhookDestinations?.allowHttp ?? true,
        allowPrivateAddresses: opts.webhookDestinations?.allowPrivateAddresses ?? true,
      });
    if (opts.logs) builder.setLogger(new JsonLogger());
    const moduleRef = await builder.compile();
    const express = moduleRef.createNestApplication<NestExpressApplication>();
    configureHttp(express);
    app = express;
    await app.listen(0, '127.0.0.1');
  } catch (err) {
    await app?.close();
    throw err;
  }

  const started = app;
  const { port } = started.getHttpServer().address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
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

/** The text of a logged message, whether it was passed as a string or as an object with a `msg`. */
export function logText(message: unknown): string {
  if (typeof message === 'object' && message !== null && 'msg' in message) {
    return String((message as { msg: unknown }).msg);
  }
  return String(message);
}
