import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Request, RequestHandler, Response } from 'express';
import { requestContext } from './request-context';

// A client-supplied request id is kept only if it cannot break or forge a log line.
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Writes one line per request with an allow-list of fields. Headers, query strings and bodies are never
 * logged: they carry API keys, tokens and tenant data. Installed ahead of every other middleware, so requests
 * refused by a body parser or the API key guard are logged too, and the rest of the chain runs inside the
 * request's log context. A successful `GET /health` or `GET /ready` is not logged, so probes do not bury tenant
 * traffic; a failed or aborted probe is.
 */
export function requestLog(logger: Logger = new Logger('http')): RequestHandler {
  return (req: Request & { tenantId?: string; requestId?: string }, res: Response, next) => {
    const started = process.hrtime.bigint();
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
    req.requestId = requestId;
    res.setHeader('x-request-id', requestId);

    let logged = false;
    const log = () => {
      if (logged) return;
      logged = true;
      const aborted = !res.writableFinished;
      const routePath = req.route?.path;
      const route = typeof routePath === 'string' ? `${req.baseUrl ?? ''}${routePath}` : null;
      if (!aborted && (route === '/health' || route === '/ready') && res.statusCode >= 200 && res.statusCode < 300) return;
      logger.log({
        msg: 'request',
        method: req.method,
        path: req.originalUrl.split('?')[0],
        route,
        status: aborted ? null : res.statusCode,
        durationMs: Number(process.hrtime.bigint() - started) / 1e6,
        aborted,
        requestId,
        tenantId: req.tenantId ?? null,
      });
    };
    // `close` also covers a client that disconnects before the response is finished.
    res.once('finish', log);
    res.once('close', log);
    requestContext.run({ requestId }, () => next());
  };
}
