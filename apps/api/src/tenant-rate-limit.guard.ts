import { CanActivate, ExecutionContext, HttpException, Inject, Injectable } from '@nestjs/common';
import type { Response } from 'express';
import type { TenantRequest } from './auth';
import { TENANT_LIMITER } from './config';
import type { TokenBucketLimiter } from './rate-limit';

/** Takes one token per request from the tenant's bucket; runs after the API key guard. */
@Injectable()
export class TenantRateLimitGuard implements CanActivate {
  constructor(@Inject(TENANT_LIMITER) private readonly limiter: TokenBucketLimiter) {}

  canActivate(ctx: ExecutionContext): boolean {
    const http = ctx.switchToHttp();
    const req = http.getRequest<TenantRequest>();
    const result = this.limiter.take(req.tenantId, 1);
    if (result.allowed) return true;
    http.getResponse<Response>().setHeader('Retry-After', String(result.retryAfterSeconds));
    throw new HttpException({ statusCode: 429, message: 'too many requests' }, 429);
  }
}
