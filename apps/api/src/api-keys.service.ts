import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { API_KEY_ID_PATTERN, generateApiKey, parseApiKey } from './api-key';
import { Db } from './db';

export interface ApiKeyView {
  id: string;
  prefix: string;
  name: string;
  legacy: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface ApiKeyRow {
  id: string;
  name: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

const VIEW_COLUMNS = 'id, name, created_at, last_used_at, revoked_at';

function toView(row: ApiKeyRow): ApiKeyView {
  const legacy = row.id.startsWith('legacy_');
  return {
    id: row.id,
    prefix: legacy ? row.id : `mf_${row.id}`,
    name: row.name,
    legacy,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at ? row.last_used_at.toISOString() : null,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
  };
}

@Injectable()
export class ApiKeysService {
  constructor(private readonly db: Db) {}

  async create(tenantId: string, name = ''): Promise<ApiKeyView & { key: string }> {
    const { id, key, secretHash } = generateApiKey();
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<ApiKeyRow>(
        `INSERT INTO api_keys (id, tenant_id, secret_hash, name) VALUES ($1, $2, $3, $4) RETURNING ${VIEW_COLUMNS}`,
        [id, tenantId, secretHash, name],
      ),
    );
    return { ...toView(rows[0]), key };
  }

  async list(tenantId: string): Promise<ApiKeyView[]> {
    const { rows } = await this.db.withTenant(tenantId, (q) =>
      q.query<ApiKeyRow>(
        `SELECT ${VIEW_COLUMNS} FROM api_keys WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC`,
        [tenantId],
      ),
    );
    return rows.map(toView);
  }

  async revoke(tenantId: string, id: string): Promise<ApiKeyView> {
    if (!API_KEY_ID_PATTERN.test(id)) throw new NotFoundException();
    return this.db.withTenant(tenantId, async (client) => {
      // Locking all active keys of the tenant serialises concurrent revokes, so the last active key
      // can never be revoked by two requests that each saw another one still active.
      const active = await client.query(
        `SELECT id FROM api_keys WHERE tenant_id = $1 AND revoked_at IS NULL ORDER BY id FOR UPDATE`,
        [tenantId],
      );
      const target = await client.query<ApiKeyRow>(
        `SELECT ${VIEW_COLUMNS} FROM api_keys WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      if (target.rows.length === 0) throw new NotFoundException();
      if (target.rows[0].revoked_at) return toView(target.rows[0]);
      if (active.rows.length <= 1) throw new ConflictException('cannot revoke the last active API key');
      const { rows } = await client.query<ApiKeyRow>(
        `UPDATE api_keys SET revoked_at = now() WHERE tenant_id = $1 AND id = $2 RETURNING ${VIEW_COLUMNS}`,
        [tenantId, id],
      );
      return toView(rows[0]);
    });
  }

  async authenticate(raw: unknown): Promise<string | null> {
    const parsed = parseApiKey(raw);
    if (!parsed) return null;
    const found = await this.db.lookupApiKey(parsed.id);
    if (!found) return null;
    const stored = found.secretHash;
    if (stored.length !== parsed.secretHash.length || !timingSafeEqual(stored, parsed.secretHash)) return null;
    // Last use is kept to the minute; a key used within it needs no write, which saves a transaction per request.
    if (found.usedRecently) return found.tenantId;
    await this.db.withTenant(found.tenantId, (q) =>
      q.query(
        `UPDATE api_keys SET last_used_at = now()
         WHERE tenant_id = $1 AND id = $2 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
        [found.tenantId, parsed.id],
      ),
    );
    return found.tenantId;
  }
}
