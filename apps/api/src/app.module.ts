import { Controller, Get, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ApiController } from './api.controller';
import { ApiKeysService } from './api-keys.service';
import { ApiKeyGuard } from './auth';
import { CustomersService } from './customers.service';
import {
  INGEST_LIMITER,
  TENANT_LIMITER,
  WEBHOOK_SECRET_KEY,
  loadDestinationPolicy,
  loadIngestLimits,
  loadTenantLimits,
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
import { WebhooksService } from './webhooks.service';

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
    { provide: WEBHOOK_SECRET_KEY, useFactory: () => loadWebhookSecretKey() },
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
    WebhooksService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestLogMiddleware).forRoutes('*');
  }
}
