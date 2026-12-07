import { Controller, Get, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ApiController } from './api.controller';
import { ApiKeysService } from './api-keys.service';
import { ApiKeyGuard } from './auth';
import { CustomersService } from './customers.service';
import { WEBHOOK_SECRET_KEY, loadWebhookSecretKey } from './config';
import { Db } from './db';
import { EventsService } from './events.service';
import { InvoiceService } from './invoice.service';
import { RequestLogMiddleware } from './request-log.middleware';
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
    { provide: WorkerDb, useFactory: () => WorkerDb.connect() },
    { provide: WEBHOOK_SECRET_KEY, useFactory: () => loadWebhookSecretKey() },
    ApiKeysService,
    ApiKeyGuard,
    CustomersService,
    EventsService,
    InvoiceService,
    WebhooksService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestLogMiddleware).forRoutes('*');
  }
}
