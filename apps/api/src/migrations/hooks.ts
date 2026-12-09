import { Pool } from 'pg';
import { encryptLegacyWebhookSecrets } from './legacy-webhook-secrets';
import { MigrationHooks } from './runner';

/**
 * The hooks `npm run migrate` runs. Before 0019 drops `webhook_endpoints.legacy_secret`, the plaintext secrets the
 * starter stored there are encrypted with `key`; without a key the run stops before 0019 and keeps them.
 */
export function migrationHooks(key: Buffer | null, log?: (message: string) => void): MigrationHooks {
  return {
    19: async (pool: Pool) => {
      const moved = await encryptLegacyWebhookSecrets(pool, key);
      if (moved > 0) log?.(`encrypted ${moved} stored webhook secrets`);
    },
  };
}
