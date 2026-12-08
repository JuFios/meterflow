-- The plaintext secrets of the starter schema are gone: `npm run migrate` encrypts them into webhook_secrets right
-- before this migration. A database migrated some other way may still hold some; dropping the column then would
-- destroy secrets that were never encrypted, so the migration refuses and names the fix, never a secret.
DO $$
DECLARE
  remaining bigint;
BEGIN
  SELECT count(*) INTO remaining FROM webhook_endpoints WHERE legacy_secret IS NOT NULL;
  IF remaining > 0 THEN
    RAISE EXCEPTION '% webhook endpoints still hold a plaintext secret; run npm run migrate with WEBHOOK_SECRET_KEY set to encrypt them first (list them with: SELECT id, tenant_id FROM webhook_endpoints WHERE legacy_secret IS NOT NULL)', remaining;
  END IF;
END
$$;

ALTER TABLE webhook_endpoints DROP COLUMN legacy_secret;
