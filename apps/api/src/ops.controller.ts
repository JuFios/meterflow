import { Controller, Get, Header, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { Db } from './db';
import { ApiMetrics } from './metrics';

/** How long the readiness check waits for the database. */
const READY_TIMEOUT_MS = 1000;

/**
 * Routes for the platform around the API, outside the API key guard and the tenant rate limit: liveness, readiness
 * and metrics.
 */
@Controller()
export class OpsController implements OnModuleDestroy {
  private shuttingDown = false;

  constructor(
    private readonly db: Db,
    private readonly metrics: ApiMetrics,
  ) {}

  /** Nest runs destroy hooks before it closes the HTTP server, so a load balancer stops sending requests first. */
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

  @Get('metrics')
  @Header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
  metricsText(): Promise<string> {
    return this.metrics.registry.metrics();
  }
}
