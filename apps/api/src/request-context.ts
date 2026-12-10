import { AsyncLocalStorage } from 'async_hooks';

/** What every log line written while handling an HTTP request carries. */
export interface RequestContext {
  requestId: string;
  tenantId?: string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function currentContext(): RequestContext | undefined {
  return requestContext.getStore();
}
