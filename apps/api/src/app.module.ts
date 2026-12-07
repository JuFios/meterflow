import { Controller, Get, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ApiController } from './api.controller';
import { ApiKeysService } from './api-keys.service';
import { ApiKeyGuard } from './auth';
import { Db } from './db';
import { EventsService } from './events.service';
import { InvoiceService } from './invoice.service';
import { RequestLogMiddleware } from './request-log.middleware';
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
  providers: [Db, ApiKeysService, ApiKeyGuard, EventsService, InvoiceService, WebhooksService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestLogMiddleware).forRoutes('*');
  }
}
