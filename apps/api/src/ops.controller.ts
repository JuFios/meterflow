import { Controller, Get, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { Db } from './db';

/** How long the readiness check waits for the database. */
const READY_TIMEOUT_MS = 1000;

/**
 * Routes for the platform around the API, outside the API key guard and the tenant rate limit: liveness and readiness.
 * Metrics are served on `API_METRICS_PORT`.
 */
@Controller()
export class OpsController implements OnModuleDestroy {
  private shuttingDown = false;

  constructor(private readonly db: Db) {}

  /**
   * Readiness is refused from the moment shutdown starts. Nest closes the HTTP server right after the destroy hooks,
   * with no drain period.
   */
  onModuleDestroy(): void {
    this.shuttingDown = true;
  }

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    if (!this.shuttingDown) {
      try {
        await this.db.ping(READY_TIMEOUT_MS);
        return { status: 'ready' };
      } catch {
        // Falls through to the refusal; the reason is not part of the answer.
      }
    }
    throw new ServiceUnavailableException({ status: 'not_ready' });
  }
}
