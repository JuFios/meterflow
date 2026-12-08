-- Attempt limit, dead letter and attempt log.
--
-- A delivery that failed its last allowed attempt becomes 'dead': it is no longer tried until the tenant retries it
-- by hand, which makes it pending again with a fresh budget. Every attempt is logged in `webhook_attempts`, also
-- one whose result arrived after its lease expired (the request was sent), so the history survives a manual retry.
ALTER TABLE webhook_deliveries DROP CONSTRAINT webhook_deliveries_status_check;
ALTER TABLE webhook_deliveries
  ADD CONSTRAINT webhook_deliveries_status_check CHECK (status IN ('pending', 'succeeded', 'dead'));

CREATE TABLE webhook_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  delivery_id bigint NOT NULL,
  started_at timestamptz NOT NULL,
  duration_ms integer NOT NULL,
  http_status integer,
  error text,
  CONSTRAINT webhook_attempts_duration_check CHECK (duration_ms >= 0),
  CONSTRAINT webhook_attempts_http_status_check CHECK (http_status BETWEEN 100 AND 599),
  CONSTRAINT webhook_attempts_error_check CHECK (
    error IN (
      'http_status', 'timeout', 'connection_failed', 'dns_failed', 'forbidden_destination', 'invalid_response',
      'secret_unavailable'
    )
  ),
  -- A successful attempt has a status and no error; a failed one has an error, and a status only for 'http_status'.
  CONSTRAINT webhook_attempts_outcome_check CHECK (
    (error IS NULL AND http_status IS NOT NULL) OR (error = 'http_status' AND http_status IS NOT NULL)
    OR (error IS NOT NULL AND error <> 'http_status' AND http_status IS NULL)
  ),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES webhook_deliveries (tenant_id, id)
);
CREATE INDEX webhook_attempts_delivery_idx ON webhook_attempts (tenant_id, delivery_id, id);

-- The deliveries API lists a tenant's deliveries newest first, optionally by status or endpoint.
CREATE INDEX webhook_deliveries_tenant_idx ON webhook_deliveries (tenant_id, id DESC);
CREATE INDEX webhook_deliveries_endpoint_idx ON webhook_deliveries (tenant_id, endpoint_id, id DESC);
CREATE INDEX webhook_deliveries_status_idx ON webhook_deliveries (tenant_id, status, id DESC);
-- Deliveries under a lease: the few in flight and those whose dispatcher died. The sweep for dead deliveries runs on
-- every pass and reads only these, however many deliveries are pending.
CREATE INDEX webhook_deliveries_leased_idx ON webhook_deliveries (lease_expires_at)
  WHERE status = 'pending' AND lease_token IS NOT NULL;

-- The last error of a delivery is one of the same codes: error details may name internal hosts and are never stored.
ALTER TABLE webhook_deliveries ADD CONSTRAINT webhook_deliveries_last_error_check CHECK (
  last_error IN (
    'http_status', 'timeout', 'connection_failed', 'dns_failed', 'forbidden_destination', 'invalid_response',
    'secret_unavailable'
  )
);

ALTER TABLE webhook_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_attempts
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- The dispatcher logs attempts inside the delivery's tenant transaction; it has no cross-tenant policy here.
GRANT INSERT (tenant_id, delivery_id, started_at, duration_ms, http_status, error) ON webhook_attempts
  TO meterflow_worker;

-- The API reads its tenant's deliveries, their messages and attempts, and retries a dead delivery. Leases are the
-- dispatchers' business and stay unreadable to it.
GRANT SELECT (id, tenant_id, endpoint_id, outbox_id, status, attempts, next_attempt_at, last_error, http_status,
              created_at, delivered_at)
  ON webhook_deliveries TO meterflow_app;
GRANT SELECT ON webhook_attempts TO meterflow_app;
GRANT SELECT (id, tenant_id, type, webhook_id, created_at) ON outbox TO meterflow_app;
GRANT UPDATE (status, attempts, next_attempt_at, last_error, http_status) ON webhook_deliveries TO meterflow_app;
