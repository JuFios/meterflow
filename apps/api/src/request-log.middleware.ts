import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

// A client-supplied request id is kept only if it cannot break or forge a log line.
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Writes one line per request with an allow-list of fields. Headers, query strings and bodies are never
 * logged: they carry API keys, tokens and tenant data. Runs as middleware, before the API key guard, so
 * rejected requests are logged too.
 */
@Injectable()
export class RequestLogMiddleware implements NestMiddleware {
  private readonly logger = new Logger('http');

  use(req: Request & { tenantId?: string; requestId?: string }, res: Response, next: NextFunction): void {
    const started = process.hrtime.bigint();
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
    req.requestId = requestId;
    res.setHeader('x-request-id', requestId);

    let logged = false;
    const log = () => {
      if (logged) return;
      logged = true;
      this.logger.log(
        JSON.stringify({
          method: req.method,
          path: req.originalUrl.split('?')[0],
          status: res.statusCode,
          durationMs: Number(process.hrtime.bigint() - started) / 1e6,
          tenantId: req.tenantId,
          requestId,
        }),
      );
    };
    // `close` also covers a client that disconnects before the response is finished.
    res.once('finish', log);
    res.once('close', log);
    next();
  }
}
