-- The months the worker has closed: a row means the billing run for that tenant and month completed. The worker
-- closes the last ended month of every tenant without a row; a manual run (POST /v1/invoices/run) writes none.
CREATE TABLE billing_closes (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  period_start timestamptz NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, period_start),
  -- A period is a UTC calendar month; computed on the UTC wall clock so the session TimeZone cannot change it.
  CONSTRAINT billing_closes_period_is_utc_month CHECK (
    period_start = date_trunc('month', period_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
  )
);

ALTER TABLE billing_closes ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_closes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing_closes
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- The worker bills each tenant through the application role, scoped to that tenant. To find the tenants whose month
-- is still open it reads, across tenants, only their ids and their close rows.
GRANT SELECT, INSERT ON billing_closes TO meterflow_app;
GRANT SELECT ON billing_closes TO meterflow_worker;
CREATE POLICY worker_close_read ON billing_closes FOR SELECT TO meterflow_worker USING (true);
GRANT SELECT (id) ON tenants TO meterflow_worker;
CREATE POLICY worker_tenant_list ON tenants FOR SELECT TO meterflow_worker USING (true);
