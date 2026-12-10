import type { Request, RequestHandler, Response } from 'express';
import type { ApiMetrics } from './metrics';

const REFUSALS: Record<number, string> = { 400: 'invalid_request', 413: 'body_too_large', 429: 'rate_limited' };

/**
 * Records the duration of every request that finishes, under the matched route pattern (`/v1/invoices/:id`, never
 * the path, which carries ids), and counts event batches refused as a whole. Installed ahead of the body parsers, so
 * it also sees a batch refused for its size.
 */
export function httpMetrics(metrics: ApiMetrics): RequestHandler {
  return (req: Request, res: Response, next) => {
    const started = process.hrtime.bigint();
    res.once('finish', () => {
      const route = req.route?.path;
      metrics.httpDuration.observe(
        {
          method: req.method,
          route: typeof route === 'string' ? `${req.baseUrl ?? ''}${route}` : 'unmatched',
          status_class: `${Math.floor(res.statusCode / 100)}xx`,
        },
        Number(process.hrtime.bigint() - started) / 1e9,
      );
      // The matched route when routing got that far (it also serves `/v1/events/`); a body refused for its size never
      // reaches routing, so then the path, without a trailing slash.
      const refusal = REFUSALS[res.statusCode];
      const target = typeof route === 'string' ? `${req.baseUrl ?? ''}${route}` : req.path.replace(/\/+$/, '');
      if (refusal && req.method === 'POST' && target === '/v1/events') {
        metrics.batchesRefused.inc({ reason: refusal });
      }
    });
    next();
  };
}
