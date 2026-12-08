import { WebhooksService } from '../../../src/webhooks.service';
import { startTestApi } from './http';
import type { TestDatabase } from './test-db';

export interface TestDispatcher {
  /** One pass of the dispatcher over the deliveries that are due. */
  runOnce(): Promise<void>;
  /** Makes every scheduled retry due now, as if its backoff had passed. */
  makeRetriesDue(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts a webhook dispatcher against a test database. Delivery tests reach the dispatcher only through this
 * helper. This version drives the dispatcher that runs inside the API; it keeps no retry schedule, so
 * `makeRetriesDue` has nothing to move.
 */
export async function startDispatcher(db: TestDatabase): Promise<TestDispatcher> {
  const api = await startTestApi(db);
  return {
    async runOnce() {
      await api.get(WebhooksService).dispatch();
    },
    async makeRetriesDue() {
      // No retry schedule to move.
    },
    close: () => api.close(),
  };
}
