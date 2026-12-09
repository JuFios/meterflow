-- Secret rotation: an endpoint gets a new secret, and the previous one stays valid for a day so receivers can
-- switch without missing a delivery. A secret is valid while `expires_at` is NULL (the current one) or in the future.
ALTER TABLE webhook_secrets
  ADD CONSTRAINT webhook_secrets_expiry_check CHECK (expires_at IS NULL OR expires_at > created_at);

-- The API rotates secrets: it sees when each secret was created and expires, and sets the expiry, but still never
-- reads a secret back.
GRANT SELECT (id, tenant_id, endpoint_id, created_at, expires_at) ON webhook_secrets TO meterflow_app;
GRANT UPDATE (expires_at) ON webhook_secrets TO meterflow_app;
