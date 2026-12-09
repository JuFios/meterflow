import { Module } from '@nestjs/common';
import {
  MONTH_CLOSE_CONFIG,
  WEBHOOK_DELIVERY_CONFIG,
  WEBHOOK_SECRET_KEY,
  WebhookDeliveryConfig,
  loadDestinationPolicy,
  loadMonthCloseConfig,
  loadWebhookDeliveryConfig,
  loadWebhookSecretKey,
} from './config';
import { Db } from './db';
import { EventsService } from './events.service';
import { InvoiceService } from './invoice.service';
import { Metrics } from './metrics';
import { MonthCloser } from './month-close';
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
      // Attempts hold a connection only while reading an endpoint or recording a result; one more for the claim and
      // one the month close holds for its lock.
      useFactory: (config: WebhookDeliveryConfig) => WorkerDb.connect(config.batchSize + 3),
      inject: [WEBHOOK_DELIVERY_CONFIG],
    },
    { provide: Db, useFactory: () => Db.connect() },
    { provide: MONTH_CLOSE_CONFIG, useFactory: () => loadMonthCloseConfig() },
    { provide: WEBHOOK_SECRET_KEY, useFactory: () => loadWebhookSecretKey() },
    { provide: WEBHOOK_DELIVERY_CONFIG, useFactory: () => loadWebhookDeliveryConfig() },
    { provide: WEBHOOK_DESTINATION_POLICY, useFactory: () => loadDestinationPolicy() },
    { provide: Metrics, useValue: new Metrics() },
    WebhookDispatcher,
    EventsService,
    InvoiceService,
    MonthCloser,
  ],
})
export class WorkerModule {}
