-- The endpoint limit and the limit of valid secrets, enforced by the database for every writer, not only by the API.
--
-- Each check takes a transaction-scoped advisory lock (per tenant for endpoints; per endpoint for secrets, the lock
-- `rotateSecret` takes) and then counts, so writers are counted one after another and cannot pass a limit together.
-- That needs each count to see what the writers before it committed, which holds only under READ COMMITTED (every
-- statement takes a new snapshot; READ UNCOMMITTED is the same level). A REPEATABLE READ or SERIALIZABLE snapshot
-- can predate the wait for the lock, and SERIALIZABLE detects that only among SERIALIZABLE transactions, not against
-- the API's READ COMMITTED ones, so writers at those levels are refused. An endpoint stays with its tenant and a
-- secret with its endpoint (its encryption is bound to both), so the counted keys cannot be changed afterwards.
--
-- The functions run with the privileges of the writing role; row-level security scopes the API's count to its
-- tenant, which is the tenant of the new row. Rows that already exceed a limit stay; only new writes are checked.

CREATE FUNCTION webhook_limits_isolation_check() RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'webhook endpoints and secrets are written only under READ COMMITTED isolation'
      USING ERRCODE = 'feature_not_supported';
  END IF;
END
$$;

CREATE FUNCTION webhook_endpoints_limit() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'a webhook endpoint cannot move to another tenant'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'webhook_endpoints_fixed_tenant';
  END IF;
  PERFORM public.webhook_limits_isolation_check();
  PERFORM pg_advisory_xact_lock(hashtextextended('webhook_endpoints/' || NEW.tenant_id, 0));
  IF (SELECT count(*) FROM public.webhook_endpoints WHERE tenant_id = NEW.tenant_id) >= 20 THEN
    RAISE EXCEPTION 'a tenant may have at most 20 webhook endpoints'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'webhook_endpoints_limit';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER webhook_endpoints_limit BEFORE INSERT ON webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION webhook_endpoints_limit();
CREATE TRIGGER webhook_endpoints_fixed_tenant BEFORE UPDATE OF tenant_id ON webhook_endpoints
  FOR EACH ROW WHEN (OLD.tenant_id IS DISTINCT FROM NEW.tenant_id) EXECUTE FUNCTION webhook_endpoints_limit();

-- A secret is valid while `expires_at` is NULL or later than the statement's time; an endpoint has at most two (the
-- current one and the previous one during a rotation). The statement's time, not the transaction's: a rotation that
-- ends an older secret "now" and then inserts the new one in the same transaction must not count the ended one.
CREATE FUNCTION webhook_secrets_valid_limit() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.tenant_id, OLD.endpoint_id) IS DISTINCT FROM (NEW.tenant_id, NEW.endpoint_id) THEN
    RAISE EXCEPTION 'a webhook secret cannot move to another endpoint'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'webhook_secrets_fixed_owner';
  END IF;
  IF NEW.expires_at IS NOT NULL AND NEW.expires_at <= statement_timestamp() THEN
    RETURN NEW;
  END IF;
  PERFORM public.webhook_limits_isolation_check();
  PERFORM pg_advisory_xact_lock(
    hashtextextended('webhook_endpoints/' || NEW.tenant_id || '/' || NEW.endpoint_id, 0)
  );
  IF (SELECT count(*) FROM public.webhook_secrets s
       WHERE s.tenant_id = NEW.tenant_id AND s.endpoint_id = NEW.endpoint_id
         AND s.id IS DISTINCT FROM NEW.id
         AND (s.expires_at IS NULL OR s.expires_at > statement_timestamp())) >= 2 THEN
    RAISE EXCEPTION 'an endpoint may have at most two valid secrets'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'webhook_secrets_valid_limit';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER webhook_secrets_valid_limit
  BEFORE INSERT OR UPDATE OF expires_at, tenant_id, endpoint_id ON webhook_secrets
  FOR EACH ROW EXECUTE FUNCTION webhook_secrets_valid_limit();
