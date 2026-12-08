import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiKeysService } from './api-keys.service';
import { ApiKeyGuard, type TenantRequest } from './auth';
import { INGEST_LIMITER } from './config';
import { CustomersService } from './customers.service';
import { EventsService } from './events.service';
import { instantMicros, isInstant } from './instant';
import { InvoiceService } from './invoice.service';
import type { TokenBucketLimiter } from './rate-limit';
import { ReconciliationService } from './reconciliation.service';
import { SubscriptionsService } from './subscriptions.service';
import { TenantRateLimitGuard } from './tenant-rate-limit.guard';
import { WebhooksService } from './webhooks.service';

/** The most events one request may carry. */
export const MAX_BATCH_EVENTS = 1000;

const INVOICE_ID = /^[1-9]\d{0,17}$/;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
// The period of a month must start and end within the years 0001-9999, which instants are limited to.
const FIRST_MONTH = '0001-01';
const LAST_MONTH = '9999-11';

function isBillableMonth(month: string): boolean {
  return MONTH.test(month) && month >= FIRST_MONTH && month <= LAST_MONTH;
}

@Controller('v1')
@UseGuards(ApiKeyGuard, TenantRateLimitGuard)
export class ApiController {
  constructor(
    private readonly customersService: CustomersService,
    private readonly events: EventsService,
    private readonly invoices: InvoiceService,
    private readonly reconciliation: ReconciliationService,
    private readonly subscriptions: SubscriptionsService,
    private readonly webhooks: WebhooksService,
    private readonly apiKeys: ApiKeysService,
    @Inject(INGEST_LIMITER) private readonly ingestLimiter: TokenBucketLimiter,
  ) {}

  @Post('events')
  @HttpCode(200)
  ingest(@Req() req: TenantRequest, @Res({ passthrough: true }) res: Response, @Body() body: { events?: unknown[] }) {
    if (!Array.isArray(body?.events)) throw new BadRequestException('events must be an array');
    if (body.events.length > MAX_BATCH_EVENTS) {
      throw new BadRequestException(`events must contain at most ${MAX_BATCH_EVENTS} items`);
    }
    const allowed = this.ingestLimiter.take(req.tenantId, body.events.length);
    if (!allowed.allowed) {
      res.setHeader('Retry-After', String(allowed.retryAfterSeconds));
      throw new HttpException({ statusCode: 429, message: 'too many events' }, 429);
    }
    return this.events.ingest(req.tenantId, body.events);
  }

  @Get('customers')
  async customers(@Req() req: TenantRequest) {
    return this.customersService.list(req.tenantId);
  }

  @Post('customers')
  async createCustomer(@Req() req: TenantRequest, @Body() body: { name?: string }) {
    if (typeof body?.name !== 'string' || !body.name) throw new BadRequestException('name required');
    return this.customersService.create(req.tenantId, body.name);
  }

  @Get('customers/:id')
  customer(@Req() req: TenantRequest, @Param('id') id: string) {
    return this.customersService.get(req.tenantId, id);
  }

  @Get('customers/:id/usage')
  async usage(@Req() req: TenantRequest, @Param('id') id: string, @Query('from') from: string, @Query('to') to: string) {
    await this.customersService.get(req.tenantId, id);
    if (!isInstant(from) || !isInstant(to) || instantMicros(from) >= instantMicros(to)) {
      throw new BadRequestException('from and to must be RFC 3339 instants with an offset, from < to');
    }
    return this.events.usage(req.tenantId, id, from, to);
  }

  @Get('plans')
  plans(@Req() req: TenantRequest) {
    return this.subscriptions.listPlans(req.tenantId);
  }

  @Get('customers/:id/subscriptions')
  async listSubscriptions(@Req() req: TenantRequest, @Param('id') id: string) {
    return this.subscriptions.list(req.tenantId, id);
  }

  @Post('customers/:id/subscription')
  @HttpCode(200)
  async changeSubscription(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Body() body: { planId?: unknown; effectiveAt?: unknown },
  ) {
    return this.subscriptions.change(req.tenantId, id, body?.planId, body?.effectiveAt);
  }

  @Post('customers/:id/subscription/cancel')
  @HttpCode(200)
  async cancelSubscription(@Req() req: TenantRequest, @Param('id') id: string, @Body() body: { effectiveAt?: unknown }) {
    return this.subscriptions.cancel(req.tenantId, id, body?.effectiveAt);
  }

  @Post('invoices/run')
  run(@Req() req: TenantRequest, @Body() body: { month?: string }) {
    if (typeof body?.month !== 'string' || !isBillableMonth(body.month)) {
      throw new BadRequestException(`month must be YYYY-MM, from ${FIRST_MONTH} to ${LAST_MONTH}`);
    }
    return this.invoices.run(req.tenantId, body.month);
  }

  @Get('invoices')
  listInvoices(@Req() req: TenantRequest) {
    return this.invoices.list(req.tenantId);
  }

  @Get('invoices/:id')
  getInvoice(@Req() req: TenantRequest, @Param('id') id: string) {
    if (!INVOICE_ID.test(id)) throw new NotFoundException();
    return this.invoices.get(req.tenantId, id);
  }

  @Post('invoices/:id/void')
  @HttpCode(200)
  voidInvoice(@Req() req: TenantRequest, @Param('id') id: string) {
    if (!INVOICE_ID.test(id)) throw new NotFoundException();
    return this.invoices.void(req.tenantId, id);
  }

  @Get('reconciliation')
  reconcile(@Req() req: TenantRequest, @Query('month') month: unknown) {
    if (typeof month !== 'string' || !isBillableMonth(month)) {
      throw new BadRequestException(`month must be YYYY-MM, from ${FIRST_MONTH} to ${LAST_MONTH}`);
    }
    return this.reconciliation.reconcile(req.tenantId, month);
  }

  @Post('webhooks')
  createWebhook(@Req() req: TenantRequest, @Body() body: { url?: unknown; secret?: unknown }) {
    if (body?.secret !== undefined) throw new BadRequestException('secret is generated by the server; do not send one');
    if (typeof body?.url !== 'string' || body.url === '') throw new BadRequestException('url required');
    return this.webhooks.createEndpoint(req.tenantId, body.url);
  }

  @Get('webhooks')
  listWebhooks(@Req() req: TenantRequest) {
    return this.webhooks.listEndpoints(req.tenantId);
  }

  @Post('api-keys')
  createApiKey(@Req() req: TenantRequest, @Body() body: { name?: unknown }) {
    const name = body?.name;
    if (name !== undefined && !isValidKeyName(name)) {
      throw new BadRequestException('name must be a string of at most 100 characters without control characters');
    }
    return this.apiKeys.create(req.tenantId, name ?? '');
  }

  @Get('api-keys')
  listApiKeys(@Req() req: TenantRequest) {
    return this.apiKeys.list(req.tenantId);
  }

  @Post('api-keys/:id/revoke')
  @HttpCode(200)
  revokeApiKey(@Req() req: TenantRequest, @Param('id') id: string) {
    return this.apiKeys.revoke(req.tenantId, id);
  }
}

function isValidKeyName(name: unknown): name is string {
  if (typeof name !== 'string' || name.length > 100) return false;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}
