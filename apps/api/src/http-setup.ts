import type { NestExpressApplication } from '@nestjs/platform-express';
import { json, type NextFunction, type Request, type Response } from 'express';
import { DatabaseBusyFilter } from './database-busy.filter';
import { httpMetrics } from './http-metrics';
import { ApiMetrics } from './metrics';
import { requestLog } from './request-log.middleware';

/** Largest event batch the API reads; bigger bodies get 413. Other routes keep Express's default of 100 kB. */
export const MAX_EVENTS_BODY = '1mb';

/** HTTP settings shared by the server and the test harness; call before the application starts listening. */
export function configureHttp(app: NestExpressApplication): void {
  // The request log goes first, so that it also sees what the body parser below refuses.
  app.use(requestLog());
  // Right after it, so the duration covers the same requests, including the ones the body parser refuses.
  app.use(httpMetrics(app.get(ApiMetrics)));
  // CORS next, so that every response carries its headers, including a refusal of the events body.
  app.enableCors();
  // Registered before Nest's own JSON parser, which then sees the body already read and leaves it alone.
  // The wrapper keeps the name `jsonParser` off this route's middleware, so Nest still installs its default parser.
  const eventsBody = json({ limit: MAX_EVENTS_BODY });
  app.use('/v1/events', (req: Request, res: Response, next: NextFunction) => eventsBody(req, res, next));
  app.useGlobalFilters(new DatabaseBusyFilter(app.getHttpAdapter()));
}
