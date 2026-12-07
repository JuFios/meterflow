-- API keys get a public id and a stored hash of a random secret, so a leaked database row cannot be used as a key,
-- keys can be listed and revoked by id, and last use can be tracked.
-- Starter keys (a hash of the whole key string) are kept as legacy keys so existing clients keep working.
ALTER TABLE api_keys RENAME TO api_keys_starter;
ALTER TABLE api_keys_starter RENAME CONSTRAINT api_keys_pkey TO api_keys_starter_pkey;

CREATE TABLE api_keys (
  id text PRIMARY KEY CHECK (id ~ '^([0-9a-f]{16}|legacy_[0-9a-f]{16})$'),
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  secret_hash bytea NOT NULL CHECK (octet_length(secret_hash) = 32),
  name text NOT NULL DEFAULT '' CHECK (char_length(name) <= 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX api_keys_tenant_id_idx ON api_keys (tenant_id);

INSERT INTO api_keys (id, tenant_id, secret_hash, name)
SELECT 'legacy_' || left(key_hash, 16), tenant_id, decode(key_hash, 'hex'), 'starter key'
FROM api_keys_starter;

DROP TABLE api_keys_starter;
