import { Controller, Get, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ApiController } from './api.controller';
import { ApiKeyGuard } from './auth';
import { Db } from './db';
import { EventsService } from './events.service';
import { InvoiceService } from './invoice.service';
import { LoggingInterceptor } from './logging.interceptor';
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
    Db,
    ApiKeyGuard,
    EventsService,
    InvoiceService,
    WebhooksService,
    { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
  ],
})
export class AppModule {}
