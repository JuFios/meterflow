import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { Db } from './db';
import { hashKey } from './seed';

export type TenantRequest = Request & { tenantId: string; requestId: string };

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly db: Db) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<TenantRequest>();
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || key.length === 0) throw new UnauthorizedException();
    const { rows } = await this.db.pool.query<{ tenant_id: string }>(`SELECT tenant_id FROM api_keys WHERE key_hash = $1`, [
      hashKey(key),
    ]);
    if (rows.length === 0) throw new UnauthorizedException();
    req.tenantId = rows[0].tenant_id;
    return true;
  }
}
