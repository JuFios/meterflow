import { Module } from '@nestjs/common';
import { ApiController } from './api.controller';
import { ApiKeysService } from './api-keys.service';
import { ApiKeyGuard } from './auth';
import { CustomersService } from './customers.service';
import {
  API_METRICS_CONFIG,
  INGEST_LIMITER,
  MetricsServerConfig,
  TENANT_LIMITER,
  WEBHOOK_SECRET_KEY,
  loadApiMetricsConfig,
  loadDestinationPolicy,
  loadIngestLimits,
  loadTenantLimits,
  loadWebhookSecretKey,
} from './config';
import { Db } from './db';
import { EventsService } from './events.service';
import { InvoiceService } from './invoice.service';
import { ApiMetrics, Metrics } from './metrics';
import { MetricsServer } from './metrics-server';
import { OpsController } from './ops.controller';
import { TokenBucketLimiter } from './rate-limit';
import { ReconciliationService } from './reconciliation.service';
import { SubscriptionsService } from './subscriptions.service';
import { TenantRateLimitGuard } from './tenant-rate-limit.guard';
import { WEBHOOK_DESTINATION_POLICY } from './webhook-destination';
import { WebhookDeliveriesService } from './webhook-deliveries.service';
import { WebhooksService } from './webhooks.service';

@Module({
  controllers: [ApiController, OpsController],
  providers: [
    { provide: Db, useFactory: () => Db.connect() },
    { provide: WEBHOOK_SECRET_KEY, useFactory: () => loadWebhookSecretKey() },
    { provide: WEBHOOK_DESTINATION_POLICY, useFactory: () => loadDestinationPolicy() },
    { provide: INGEST_LIMITER, useFactory: () => new TokenBucketLimiter(loadIngestLimits()) },
    { provide: TENANT_LIMITER, useFactory: () => new TokenBucketLimiter(loadTenantLimits()) },
    ApiMetrics,
    { provide: API_METRICS_CONFIG, useFactory: () => loadApiMetricsConfig() },
    {
      provide: MetricsServer,
      useFactory: (m: ApiMetrics, c: MetricsServerConfig) => new MetricsServer(m.registry, c, 'API_METRICS_PORT'),
      inject: [ApiMetrics, API_METRICS_CONFIG],
    },
    { provide: Metrics, useExisting: ApiMetrics },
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
export class AppModule {}
