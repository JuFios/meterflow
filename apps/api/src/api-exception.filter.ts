import { ArgumentsHost, Catch, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Response } from 'express';

// SQLSTATE of a statement cancelled by its time limit (statement_timeout) or by an operator.
const QUERY_CANCELED = '57014';

function isQueryCanceled(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === QUERY_CANCELED;
}

interface ClientHttpError {
  statusCode: number;
  message: string;
}

/**
 * A 4xx error of the `http-errors` shape (`http-errors` sets `expose` for every status below 500). Express's body
 * parser and the stream reader under it refuse a body this way: over the limit (413), an unknown content encoding
 * (415), a body that does not inflate (400) or a request the client abandoned (400). Nothing else in the API throws
 * such errors; a server-side failure of the parser (a body read twice) is a 500 and is not matched.
 */
function isClientHttpError(err: unknown): err is ClientHttpError {
  if (typeof err !== 'object' || err === null) return false;
  const { expose, status, statusCode, message } = err as Record<string, unknown>;
  return (
    expose === true &&
    typeof statusCode === 'number' &&
    status === statusCode &&
    statusCode >= 400 &&
    statusCode < 500 &&
    typeof message === 'string'
  );
}

/**
 * The API's global exception filter, in front of Nest's default handling.
 *
 * A request whose statement the database cancelled gets 503 and `Retry-After: 1`: the statement waited or ran past the
 * service's time limit, typically for a lock a billing run holds, and its transaction rolled back. Every endpoint is
 * safe to send again: most run in one transaction and changed nothing; a billing run commits each customer on its own,
 * so the customers before the cancelled one are billed and a second run goes on from there. The cause stays in the
 * log, not in the answer.
 *
 * A request the body parser refused (see `isClientHttpError`) gets the answer Nest would send, its status with
 * `{ statusCode, message }`, but no error line: Nest logs such errors at `error` level with a stack trace as if the
 * server had failed. The request line still records the request with its id and status, which is also what the
 * metrics count.
 *
 * Everything else goes to Nest's default handling.
 */
@Catch()
export class ApiExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() === 'http' && isQueryCanceled(exception)) {
      this.logger.warn('a statement was cancelled by its time limit; answered 503');
      const res = host.switchToHttp().getResponse<Response>();
      res.setHeader('Retry-After', '1');
      res.status(503).json({ statusCode: 503, message: 'the database is busy; retry' });
      return;
    }
    if (host.getType() === 'http' && isClientHttpError(exception)) {
      const res = host.switchToHttp().getResponse<Response>();
      if (res.headersSent) res.end();
      else res.status(exception.statusCode).json({ statusCode: exception.statusCode, message: exception.message });
      return;
    }
    super.catch(exception, host);
  }
}
