-- Database roles, grants and row-level security: the database-side second line of tenant isolation.
--
-- Service roles are created without LOGIN and without BYPASSRLS; `npm run migrate` gives them logins.
-- Every tenant table forces row-level security with a policy on the transaction-local setting `app.tenant_id`
-- (set with set_config('app.tenant_id', <uuid>, true)); without it a role sees and writes nothing.
-- The owner that runs migrations must be a superuser or have BYPASSRLS, because FORCE applies to table owners too.

-- Roles are cluster-wide. Creation must be idempotent and survive many databases migrating in parallel:
-- an existing role raises duplicate_object, a racing CREATE ROLE raises unique_violation.
DO $$ BEGIN CREATE ROLE meterflow_app NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE meterflow_worker NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE meterflow_auth NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;

-- Row-level security.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON plans
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON subscriptions
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON usage_events
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invoices
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE invoice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invoice_lines
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_endpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_endpoints
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON outbox
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_keys
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Application role: exactly what the API needs. No privileges on tenants or schema_migrations, and no UPDATE or
-- DELETE on usage events, invoices and invoice lines.
GRANT SELECT ON customers, plans, subscriptions, invoices, invoice_lines, usage_events TO meterflow_app;
GRANT SELECT (id, tenant_id, url) ON webhook_endpoints TO meterflow_app;
GRANT INSERT ON customers, usage_events, invoices, invoice_lines, outbox, webhook_endpoints TO meterflow_app;
GRANT SELECT (id, tenant_id, name, created_at, last_used_at, revoked_at) ON api_keys TO meterflow_app;
GRANT INSERT (id, tenant_id, secret_hash, name) ON api_keys TO meterflow_app;
GRANT UPDATE (last_used_at, revoked_at) ON api_keys TO meterflow_app;
GRANT USAGE ON SEQUENCE usage_events_id_seq, invoices_id_seq, invoice_lines_id_seq, outbox_id_seq,
  webhook_endpoints_id_seq TO meterflow_app;

-- Webhook dispatcher: reads and marks the queue of every tenant, but reads endpoints (with their secrets) only
-- inside a transaction that set the tenant.
GRANT SELECT, UPDATE (delivered_at) ON outbox TO meterflow_worker;
CREATE POLICY worker_queue_read ON outbox FOR SELECT TO meterflow_worker USING (true);
CREATE POLICY worker_queue_update ON outbox FOR UPDATE TO meterflow_worker USING (true) WITH CHECK (true);
GRANT SELECT ON webhook_endpoints TO meterflow_worker;

-- Key lookup. Authentication happens before the tenant is known, and the application role must not be able to read
-- hashes, so the lookup is a SECURITY DEFINER function owned by a role that can read exactly the columns it needs.
GRANT SELECT (id, tenant_id, secret_hash, revoked_at) ON api_keys TO meterflow_auth;
CREATE POLICY auth_key_lookup ON api_keys FOR SELECT TO meterflow_auth USING (true);
CREATE FUNCTION api_key_lookup(p_id text) RETURNS TABLE (tenant_id uuid, secret_hash bytea)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $$ SELECT k.tenant_id, k.secret_hash FROM public.api_keys k WHERE k.id = p_id AND k.revoked_at IS NULL $$;
ALTER FUNCTION api_key_lookup(text) OWNER TO meterflow_auth;
REVOKE EXECUTE ON FUNCTION api_key_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api_key_lookup(text) TO meterflow_app;
