import { ArgumentsHost, Catch, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Response } from 'express';

// SQLSTATE of a statement cancelled by its time limit (statement_timeout) or by an operator.
const QUERY_CANCELED = '57014';

function isQueryCanceled(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === QUERY_CANCELED;
}

/**
 * Answers a request whose statement the database cancelled with 503 and `Retry-After: 1`: the statement waited or ran
 * past the service's time limit, typically for a lock a billing run holds, and its transaction rolled back. Every
 * endpoint is safe to send again: most run in one transaction and changed nothing; a billing run commits each customer
 * on its own, so the customers before the cancelled one are billed and a second run goes on from there. The cause
 * stays in the log, not in the answer. Everything else goes to Nest's default handling.
 */
@Catch()
export class DatabaseBusyFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(DatabaseBusyFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() === 'http' && isQueryCanceled(exception)) {
      this.logger.warn('a statement was cancelled by its time limit; answered 503');
      const res = host.switchToHttp().getResponse<Response>();
      res.setHeader('Retry-After', '1');
      res.status(503).json({ statusCode: 503, message: 'the database is busy; retry' });
      return;
    }
    super.catch(exception, host);
  }
}
