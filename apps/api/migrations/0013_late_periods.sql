-- Marks the months of a customer in which an event arrived after that month's invoice was issued.
-- A row means: usage was recorded for (customer, month) after the invoice for that month was issued, so the
-- issued invoice does not cover it; the next billing run turns the mark into an adjustment and removes it.
-- No backfill is done: events that arrived late before this migration are not marked; the reconciliation reports
-- earlier gaps.

CREATE TABLE late_periods (
  tenant_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  period_start timestamptz NOT NULL,
  marked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, customer_id, period_start),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  -- A period is a UTC calendar month; computed on the UTC wall clock so the session TimeZone cannot change it.
  CONSTRAINT late_periods_period_is_utc_month CHECK (
    period_start = date_trunc('month', period_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
  )
);

ALTER TABLE late_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE late_periods FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON late_periods
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, DELETE ON late_periods TO meterflow_app;
