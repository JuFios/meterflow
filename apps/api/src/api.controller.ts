import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiKeysService } from './api-keys.service';
import { ApiKeyGuard, type TenantRequest } from './auth';
import { CustomersService } from './customers.service';
import { EventsService } from './events.service';
import { InvoiceService } from './invoice.service';
import { WebhooksService } from './webhooks.service';

@Controller('v1')
@UseGuards(ApiKeyGuard)
export class ApiController {
  constructor(
    private readonly customersService: CustomersService,
    private readonly events: EventsService,
    private readonly invoices: InvoiceService,
    private readonly webhooks: WebhooksService,
    private readonly apiKeys: ApiKeysService,
  ) {}

  @Post('events')
  ingest(@Req() req: TenantRequest, @Body() body: { events?: unknown[] }) {
    if (!Array.isArray(body?.events)) throw new BadRequestException('events must be an array');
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

  @Get('customers/:id/usage')
  usage(@Req() req: TenantRequest, @Param('id') id: string, @Query('from') from: string, @Query('to') to: string) {
    return this.events.usage(req.tenantId, id, new Date(from), new Date(to));
  }

  @Post('invoices/run')
  run(@Req() req: TenantRequest, @Body() body: { month?: string }) {
    if (typeof body?.month !== 'string' || !/^\d{4}-\d{2}$/.test(body.month)) throw new BadRequestException('month must be YYYY-MM');
    return this.invoices.run(req.tenantId, body.month);
  }

  @Get('invoices')
  listInvoices(@Req() req: TenantRequest) {
    return this.invoices.list(req.tenantId);
  }

  @Get('invoices/:id')
  getInvoice(@Req() req: TenantRequest, @Param('id', ParseIntPipe) id: number) {
    return this.invoices.get(req.tenantId, id);
  }

  @Post('webhooks')
  createWebhook(@Req() req: TenantRequest, @Body() body: { url?: string; secret?: string }) {
    if (typeof body?.url !== 'string' || typeof body?.secret !== 'string') throw new BadRequestException('url and secret required');
    return this.webhooks.createEndpoint(req.tenantId, body.url, body.secret);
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
