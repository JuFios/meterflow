import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Server, createServer } from 'http';
import type { Registry } from 'prom-client';
import type { MetricsServerConfig } from './config';

/**
 * Serves a process's metrics: `GET /metrics` in the Prometheus text format, nothing else. It is a small server of its
 * own, on a port apart from any public one, and is meant to be scraped from the internal network only; never put it
 * on a port exposed to the internet. Port 0 runs no server. A port that cannot be bound fails the start, so the
 * process does not run unobserved by accident. `portVariable` names the setting in that error.
 */
export class MetricsServer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MetricsServer.name);
  private server?: Server;

  constructor(
    private readonly registry: Registry,
    private readonly config: MetricsServerConfig,
    private readonly portVariable: string,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.port === 0) return;
    const registry = this.registry;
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
        reject(new Error(`${this.portVariable} ${this.config.port}: cannot listen: ${e.message}`));
      });
      server.listen(this.config.port, '0.0.0.0', resolve);
    });
    // After listening, an error on the server must not crash the process.
    server.on('error', (e: Error) => this.logger.error(`metrics server: ${e.message}`));
    this.server = server;
    this.logger.log(`metrics on port ${this.config.port}`);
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
