-- Disabling a webhook endpoint: it stops receiving messages and no longer counts toward the endpoint limit.
--
-- Endpoints could not be removed, so a tenant at the limit of 20 could never replace a wrong one. An endpoint is
-- disabled rather than deleted: its deliveries and their attempts stay as the record of what was sent. Disabling is
-- final (a disabled endpoint is not re-enabled; the tenant adds a new one), so the limit only ever has to count
-- enabled endpoints going up through inserts, which the limit trigger of 0021 already serialises.
--
-- The API disables an endpoint, cancels its pending deliveries and expires its secrets in one transaction. A message
-- written by a transaction that read the endpoints before the disable committed can still get a delivery for it;
-- the dispatcher reads `disabled_at` in the delivery's tenant transaction before sending and cancels such a
-- delivery instead.
ALTER TABLE webhook_endpoints ADD COLUMN disabled_at timestamptz;

CREATE FUNCTION webhook_endpoints_disable_final() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  RAISE EXCEPTION 'a disabled webhook endpoint stays disabled'
    USING ERRCODE = 'check_violation', CONSTRAINT = 'webhook_endpoints_disable_final';
END
$$;
CREATE TRIGGER webhook_endpoints_disable_final BEFORE UPDATE OF disabled_at ON webhook_endpoints
  FOR EACH ROW WHEN (OLD.disabled_at IS NOT NULL AND NEW.disabled_at IS DISTINCT FROM OLD.disabled_at)
  EXECUTE FUNCTION webhook_endpoints_disable_final();

-- A cancelled delivery is final, like a succeeded one, and holds no lease (webhook_deliveries_lease_pending_check).
ALTER TABLE webhook_deliveries DROP CONSTRAINT webhook_deliveries_status_check;
ALTER TABLE webhook_deliveries
  ADD CONSTRAINT webhook_deliveries_status_check CHECK (status IN ('pending', 'succeeded', 'dead', 'cancelled'));

CREATE OR REPLACE FUNCTION outbox_fan_out() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  INSERT INTO public.webhook_deliveries (tenant_id, outbox_id, endpoint_id)
  SELECT NEW.tenant_id, NEW.id, e.id FROM public.webhook_endpoints e
   WHERE e.tenant_id = NEW.tenant_id AND e.disabled_at IS NULL;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION webhook_endpoints_limit() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'a webhook endpoint cannot move to another tenant'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'webhook_endpoints_fixed_tenant';
  END IF;
  PERFORM public.webhook_limits_isolation_check();
  PERFORM pg_advisory_xact_lock(hashtextextended('webhook_endpoints/' || NEW.tenant_id, 0));
  IF (SELECT count(*) FROM public.webhook_endpoints
       WHERE tenant_id = NEW.tenant_id AND disabled_at IS NULL) >= 20 THEN
    RAISE EXCEPTION 'a tenant may have at most 20 enabled webhook endpoints'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'webhook_endpoints_limit';
  END IF;
  RETURN NEW;
END
$$;

-- The API reads and sets `disabled_at`; cancelling a delivery clears its lease, which the API still cannot read.
GRANT SELECT (disabled_at), UPDATE (disabled_at) ON webhook_endpoints TO meterflow_app;
GRANT UPDATE (lease_token, lease_expires_at) ON webhook_deliveries TO meterflow_app;
-- The dispatcher checks it before every attempt.
GRANT SELECT (disabled_at) ON webhook_endpoints TO meterflow_worker;
