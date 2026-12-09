import { Module } from '@nestjs/common';
import {
  MONTH_CLOSE_CONFIG,
  WEBHOOK_DELIVERY_CONFIG,
  WEBHOOK_SECRET_KEY,
  MetricsServerConfig,
  WORKER_METRICS_CONFIG,
  WebhookDeliveryConfig,
  loadDestinationPolicy,
  loadMonthCloseConfig,
  loadWebhookDeliveryConfig,
  loadWebhookSecretKey,
  loadWorkerMetricsConfig,
} from './config';
import { Db } from './db';
import { EventsService } from './events.service';
import { InvoiceService } from './invoice.service';
import { DeliveryMetrics, Metrics, WorkerMetrics } from './metrics';
import { MetricsServer } from './metrics-server';
import { MonthCloser } from './month-close';
import { readOutboxStats } from './outbox-stats';
import { WEBHOOK_DESTINATION_POLICY } from './webhook-destination';
import { WebhookDispatcher } from './webhook-dispatcher';
import { WorkerDb } from './worker-db';

/**
 * The worker process, without HTTP: the webhook dispatcher, and the month closer that bills each month once it ended.
 * It connects as the worker role and, to bill a tenant, as the application role. Several workers may run at once;
 * they share the deliveries through leases, and closing a month twice issues nothing twice.
 */
@Module({
  providers: [
    {
      provide: WorkerDb,
      // Attempts hold a connection only while reading an endpoint or recording a result; one more for the claim, one
      // the month close holds for its lock and one for the outbox gauges read on a scrape.
      useFactory: (config: WebhookDeliveryConfig) => WorkerDb.connect(config.batchSize + 4),
      inject: [WEBHOOK_DELIVERY_CONFIG],
    },
    { provide: Db, useFactory: () => Db.connect() },
    { provide: MONTH_CLOSE_CONFIG, useFactory: () => loadMonthCloseConfig() },
    { provide: WEBHOOK_SECRET_KEY, useFactory: () => loadWebhookSecretKey() },
    { provide: WEBHOOK_DELIVERY_CONFIG, useFactory: () => loadWebhookDeliveryConfig() },
    { provide: WEBHOOK_DESTINATION_POLICY, useFactory: () => loadDestinationPolicy() },
    { provide: WORKER_METRICS_CONFIG, useFactory: () => loadWorkerMetricsConfig() },
    {
      provide: WorkerMetrics,
      useFactory: (workerDb: WorkerDb) => {
        const metrics = new WorkerMetrics();
        metrics.trackOutbox(() => readOutboxStats(workerDb));
        return metrics;
      },
      inject: [WorkerDb],
    },
    { provide: Metrics, useExisting: WorkerMetrics },
    { provide: DeliveryMetrics, useExisting: WorkerMetrics },
    {
      provide: MetricsServer,
      useFactory: (m: WorkerMetrics, c: MetricsServerConfig) => new MetricsServer(m.registry, c, 'WORKER_METRICS_PORT'),
      inject: [WorkerMetrics, WORKER_METRICS_CONFIG],
    },
    WebhookDispatcher,
    EventsService,
    InvoiceService,
    MonthCloser,
  ],
})
export class WorkerModule {}
