import { Controller, Get, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ApiController } from './api.controller';
import { ApiKeysService } from './api-keys.service';
import { ApiKeyGuard } from './auth';
import { CustomersService } from './customers.service';
import {
  INGEST_LIMITER,
  TENANT_LIMITER,
  WEBHOOK_DELIVERY_CONFIG,
  WEBHOOK_SECRET_KEY,
  WebhookDeliveryConfig,
  loadDestinationPolicy,
  loadIngestLimits,
  loadTenantLimits,
  loadWebhookDeliveryConfig,
  loadWebhookSecretKey,
} from './config';
import { Db } from './db';
import { EventsService } from './events.service';
import { InvoiceService } from './invoice.service';
import { TokenBucketLimiter } from './rate-limit';
import { ReconciliationService } from './reconciliation.service';
import { RequestLogMiddleware } from './request-log.middleware';
import { SubscriptionsService } from './subscriptions.service';
import { TenantRateLimitGuard } from './tenant-rate-limit.guard';
import { WEBHOOK_DESTINATION_POLICY } from './webhook-destination';
import { WebhookDeliveriesService } from './webhook-deliveries.service';
import { WebhookDispatcher } from './webhook-dispatcher';
import { WebhooksService } from './webhooks.service';
import { WorkerDb } from './worker-db';

@Controller('health')
class HealthController {
  @Get()
  check() {
    return { status: 'ok' };
  }
}

@Module({
  controllers: [ApiController, HealthController],
  providers: [
    { provide: Db, useFactory: () => Db.connect() },
    {
      provide: WorkerDb,
      useFactory: (config: WebhookDeliveryConfig) => WorkerDb.connect(config.batchSize + 2),
      inject: [WEBHOOK_DELIVERY_CONFIG],
    },
    { provide: WEBHOOK_SECRET_KEY, useFactory: () => loadWebhookSecretKey() },
    { provide: WEBHOOK_DELIVERY_CONFIG, useFactory: () => loadWebhookDeliveryConfig() },
    { provide: WEBHOOK_DESTINATION_POLICY, useFactory: () => loadDestinationPolicy() },
    { provide: INGEST_LIMITER, useFactory: () => new TokenBucketLimiter(loadIngestLimits()) },
    { provide: TENANT_LIMITER, useFactory: () => new TokenBucketLimiter(loadTenantLimits()) },
    ApiKeysService,
    ApiKeyGuard,
    TenantRateLimitGuard,
    CustomersService,
    EventsService,
    InvoiceService,
    ReconciliationService,
    SubscriptionsService,
    WebhookDeliveriesService,
    WebhookDispatcher,
    WebhooksService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestLogMiddleware).forRoutes('*');
  }
}
