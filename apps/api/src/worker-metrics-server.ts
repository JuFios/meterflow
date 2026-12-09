import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Server, createServer } from 'http';
import { WORKER_METRICS_CONFIG, WorkerMetricsConfig } from './config';
import { WorkerMetrics } from './metrics';

/**
 * Serves the worker's metrics: `GET /metrics` in the Prometheus text format, nothing else. The worker has no other
 * HTTP surface, so this is a small server of its own. It is meant to be scraped from the internal network only. Port
 * 0 runs no server. A port that cannot be bound fails the start, so the worker does not run unobserved by accident.
 */
@Injectable()
export class WorkerMetricsServer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkerMetricsServer.name);
  private server?: Server;

  constructor(
    private readonly metrics: WorkerMetrics,
    @Inject(WORKER_METRICS_CONFIG) private readonly config: WorkerMetricsConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.port === 0) return;
    const registry = this.metrics.registry;
    const server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      if (req.method !== 'GET' || path !== '/metrics') {
        res.writeHead(404).end();
        return;
      }
      registry.metrics().then(
        (body) => res.writeHead(200, { 'content-type': registry.contentType }).end(body),
        () => res.writeHead(500).end(),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', (e: Error) => {
        reject(new Error(`WORKER_METRICS_PORT ${this.config.port}: cannot listen: ${e.message}`));
      });
      server.listen(this.config.port, '0.0.0.0', resolve);
    });
    // After listening, an error on the server must not crash the worker.
    server.on('error', (e: Error) => this.logger.error(`metrics server: ${e.message}`));
    this.server = server;
    this.logger.log(`worker metrics on port ${this.config.port}`);
  }

  async onModuleDestroy(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    await closed;
  }
}
