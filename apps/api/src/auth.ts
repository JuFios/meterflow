import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { ApiKeysService } from './api-keys.service';
import { currentContext } from './request-context';

export type TenantRequest = Request & { tenantId: string; requestId: string };

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeysService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<TenantRequest>();
    const tenantId = await this.apiKeys.authenticate(req.headers['x-api-key']);
    if (tenantId === null) throw new UnauthorizedException();
    req.tenantId = tenantId;
    const logCtx = currentContext();
    if (logCtx) logCtx.tenantId = tenantId;
    return true;
  }
}
