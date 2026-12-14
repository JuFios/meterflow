import {
  BadRequestException,
  Body,
  ConflictException,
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
import { IngestResult } from './event-validation';
import { EventsService } from './events.service';
import { instantMicros, isInstant } from './instant';
import { InvoiceService } from './invoice.service';
import { ApiMetrics } from './metrics';
import type { TokenBucketLimiter } from './rate-limit';
import { ReconciliationService } from './reconciliation.service';
import { SubscriptionsService } from './subscriptions.service';
import { TenantRateLimitGuard } from './tenant-rate-limit.guard';
import { isPrintableText } from './text';
import { DeliveryStatus, WebhookDeliveriesService } from './webhook-deliveries.service';
import { WebhooksService } from './webhooks.service';

/** The most events one request may carry. */
export const MAX_BATCH_EVENTS = 1000;

// A generated bigint row id in a path (invoice, webhook endpoint, delivery): positive, at most 18 digits.
const ROW_ID = /^[1-9]\d{0,17}$/;
const KEYSET_ID = /^\d{1,18}$/;
const DELIVERY_STATUSES: readonly string[] = ['pending', 'succeeded', 'dead', 'cancelled'];
// The list has always answered the newest 200 documents; that stays the default page.
const INVOICES_MAX_LIMIT = 200;
const DELIVERIES_DEFAULT_LIMIT = 50;
const DELIVERIES_MAX_LIMIT = 100;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
// The period of a month must start and end within the years 0001-9999, which instants are limited to.
const FIRST_MONTH = '0001-01';
const LAST_MONTH = '9999-11';

function isBillableMonth(month: string): boolean {
  return MONTH.test(month) && month >= FIRST_MONTH && month <= LAST_MONTH;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAILY_RANGE_DAYS = 366;
const MS_PER_DAY = 86_400_000;

/** The time of the UTC midnight that starts the calendar date `text`, or null if `text` is no real date. */
function dayStart(text: unknown): number | null {
  if (typeof text !== 'string' || !DAY.test(text)) return null;
  const [year, month, day] = text.split('-').map(Number);
  const ms = Date.UTC(year, month - 1, day);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
  return ms;
}

function isDayRange(from: unknown, to: unknown): boolean {
  const start = dayStart(from);
  const end = dayStart(to);
  if (start === null || end === null || start >= end) return false;
  return (end - start) / MS_PER_DAY <= MAX_DAILY_RANGE_DAYS;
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
    private readonly deliveries: WebhookDeliveriesService,
    private readonly apiKeys: ApiKeysService,
    @Inject(INGEST_LIMITER) private readonly ingestLimiter: TokenBucketLimiter,
    private readonly metrics: ApiMetrics,
  ) {}

  @Post('events')
  @HttpCode(200)
  async ingest(
    @Req() req: TenantRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() body: { events?: unknown[] },
  ) {
    if (!Array.isArray(body?.events)) throw new BadRequestException('events must be an array');
    if (body.events.length > MAX_BATCH_EVENTS) {
      throw new BadRequestException(`events must contain at most ${MAX_BATCH_EVENTS} items`);
    }
    const allowed = this.ingestLimiter.take(req.tenantId, body.events.length);
    if (!allowed.allowed) {
      res.setHeader('Retry-After', String(allowed.retryAfterSeconds));
      throw new HttpException({ statusCode: 429, message: 'too many events' }, 429);
    }
    const stop = this.metrics.ingestDuration.startTimer();
    let result: IngestResult;
    try {
      result = await this.events.ingest(req.tenantId, body.events);
    } finally {
      stop();
    }
    for (const r of result.results) {
      this.metrics.events.inc({ result: r.status });
      if (r.status === 'rejected') this.metrics.eventsRejected.inc({ reason: r.reason ?? 'other' });
    }
    return result;
  }

  @Get('customers')
  async customers(@Req() req: TenantRequest) {
    return this.customersService.list(req.tenantId);
  }

  @Post('customers')
  async createCustomer(@Req() req: TenantRequest, @Body() body: { name?: string }) {
    const name = body?.name;
    if (!isPrintableText(name, 1, 200)) {
      throw new BadRequestException('name must be 1 to 200 characters without control characters');
    }
    return this.customersService.create(req.tenantId, name);
  }

  @Get('customers/:id')
  customer(@Req() req: TenantRequest, @Param('id') id: string) {
    return this.customersService.get(req.tenantId, id);
  }

  @Get('customers/:id/usage')
  async usage(@Req() req: TenantRequest, @Param('id') id: string, @Query('from') from: string, @Query('to') to: string) {
    // The customer is checked first, in the same transaction: an unknown customer is not found whatever the range.
    return this.customersService.withCustomer(req.tenantId, id, async (q) => {
      if (!isInstant(from) || !isInstant(to) || instantMicros(from) >= instantMicros(to)) {
        throw new BadRequestException('from and to must be RFC 3339 instants with an offset, from < to');
      }
      return this.events.usageIn(q, req.tenantId, id, from, to);
    });
  }

  @Get('customers/:id/usage/daily')
  async dailyUsage(
    @Req() req: TenantRequest,
    @Param('id') id: string,
    @Query('from') from: unknown,
    @Query('to') to: unknown,
  ) {
    return this.customersService.withCustomer(req.tenantId, id, async (q) => {
      if (!isDayRange(from, to)) {
        throw new BadRequestException('from and to must be dates YYYY-MM-DD, from < to, at most 366 days apart');
      }
      return { days: await this.events.dailyUsageIn(q, req.tenantId, id, from as string, to as string) };
    });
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
  listInvoices(@Req() req: TenantRequest, @Query('before') before: unknown, @Query('limit') limit: unknown) {
    if (before !== undefined && (typeof before !== 'string' || !KEYSET_ID.test(before))) {
      throw new BadRequestException('before must be an invoice id');
    }
    let count = INVOICES_MAX_LIMIT;
    if (limit !== undefined) {
      count = typeof limit === 'string' && /^\d{1,3}$/.test(limit) ? Number(limit) : 0;
      if (count < 1 || count > INVOICES_MAX_LIMIT) throw new BadRequestException('limit must be 1 to 200');
    }
    return this.invoices.list(req.tenantId, { before: before as string | undefined, limit: count });
  }

  @Get('invoices/:id')
  getInvoice(@Req() req: TenantRequest, @Param('id') id: string) {
    if (!ROW_ID.test(id)) throw new NotFoundException();
    return this.invoices.get(req.tenantId, id);
  }

  @Post('invoices/:id/void')
  @HttpCode(200)
  voidInvoice(@Req() req: TenantRequest, @Param('id') id: string) {
    if (!ROW_ID.test(id)) throw new NotFoundException();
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
    return this.webhooks.createEndpoint(req.tenantId, body?.url);
  }

  @Post('webhooks/:id/rotate-secret')
  @HttpCode(200)
  async rotateWebhookSecret(@Req() req: TenantRequest, @Param('id') id: string) {
    if (!ROW_ID.test(id)) throw new NotFoundException();
    const result = await this.webhooks.rotateSecret(req.tenantId, id);
    if (result === null) throw new NotFoundException();
    if (result === 'disabled') throw new ConflictException('endpoint is disabled');
    return result;
  }

  @Post('webhooks/:id/disable')
  @HttpCode(200)
  async disableWebhook(@Req() req: TenantRequest, @Param('id') id: string) {
    if (!ROW_ID.test(id)) throw new NotFoundException();
    const result = await this.webhooks.disableEndpoint(req.tenantId, id);
    if (result === null) throw new NotFoundException();
    return result;
  }

  @Get('webhooks')
  listWebhooks(@Req() req: TenantRequest) {
    return this.webhooks.listEndpoints(req.tenantId);
  }

  @Get('webhooks/deliveries')
  listDeliveries(
    @Req() req: TenantRequest,
    @Query('status') status: unknown,
    @Query('endpointId') endpointId: unknown,
    @Query('before') before: unknown,
    @Query('limit') limit: unknown,
  ) {
    if (status !== undefined && (typeof status !== 'string' || !DELIVERY_STATUSES.includes(status))) {
      throw new BadRequestException('status must be pending, succeeded, dead or cancelled');
    }
    if (endpointId !== undefined && (typeof endpointId !== 'string' || !KEYSET_ID.test(endpointId))) {
      throw new BadRequestException('endpointId must be an id');
    }
    if (before !== undefined && (typeof before !== 'string' || !KEYSET_ID.test(before))) {
      throw new BadRequestException('before must be a delivery id');
    }
    let count = DELIVERIES_DEFAULT_LIMIT;
    if (limit !== undefined) {
      if (typeof limit !== 'string' || !/^\d{1,3}$/.test(limit)) throw new BadRequestException('limit must be 1 to 100');
      count = Number(limit);
      if (count < 1 || count > DELIVERIES_MAX_LIMIT) throw new BadRequestException('limit must be 1 to 100');
    }
    return this.deliveries.list(req.tenantId, {
      status: status as DeliveryStatus | undefined,
      endpointId: endpointId as string | undefined,
      before: before as string | undefined,
      limit: count,
    });
  }

  @Get('webhooks/deliveries/:id/attempts')
  async deliveryAttempts(@Req() req: TenantRequest, @Param('id') id: string) {
    if (!ROW_ID.test(id)) throw new NotFoundException();
    const attempts = await this.deliveries.attempts(req.tenantId, id);
    if (attempts === null) throw new NotFoundException();
    return attempts;
  }

  @Post('webhooks/deliveries/:id/retry')
  @HttpCode(200)
  async retryDelivery(@Req() req: TenantRequest, @Param('id') id: string) {
    if (!ROW_ID.test(id)) throw new NotFoundException();
    const result = await this.deliveries.retry(req.tenantId, id);
    if (result === 'not_found') throw new NotFoundException();
    if (result === 'not_dead') throw new ConflictException('only a dead delivery can be retried');
    if (result === 'endpoint_disabled') throw new ConflictException('endpoint is disabled');
    return result;
  }

  @Post('api-keys')
  createApiKey(@Req() req: TenantRequest, @Body() body: { name?: unknown }) {
    const name = body?.name;
    if (name !== undefined && !isPrintableText(name, 0, 100)) {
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
