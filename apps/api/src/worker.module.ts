import { Module } from '@nestjs/common';
import {
  WEBHOOK_DELIVERY_CONFIG,
  WEBHOOK_SECRET_KEY,
  WebhookDeliveryConfig,
  loadDestinationPolicy,
  loadWebhookDeliveryConfig,
  loadWebhookSecretKey,
} from './config';
import { WEBHOOK_DESTINATION_POLICY } from './webhook-destination';
import { WebhookDispatcher } from './webhook-dispatcher';
import { WorkerDb } from './worker-db';

/**
 * The worker process: the webhook dispatcher and its connection as the worker role, without HTTP. Several workers
 * may run at once; they share the deliveries through leases.
 */
@Module({
  providers: [
    {
      provide: WorkerDb,
      useFactory: (config: WebhookDeliveryConfig) => WorkerDb.connect(config.batchSize + 2),
      inject: [WEBHOOK_DELIVERY_CONFIG],
    },
    { provide: WEBHOOK_SECRET_KEY, useFactory: () => loadWebhookSecretKey() },
    { provide: WEBHOOK_DELIVERY_CONFIG, useFactory: () => loadWebhookDeliveryConfig() },
    { provide: WEBHOOK_DESTINATION_POLICY, useFactory: () => loadDestinationPolicy() },
    WebhookDispatcher,
  ],
})
export class WorkerModule {}
