-- Makes an invoice unique per customer and billing period, so the database itself refuses a second invoice for the
-- same month, whatever the code does and however many billing runs race. A period is always one UTC calendar month,
-- so (tenant, customer, period start) identifies it; the CHECK keeps odd period starts from dodging the uniqueness.
-- Invoices that already exist twice are not deleted or merged: some of them may already be sent, so the migration
-- refuses to run instead. List them with:
--   SELECT tenant_id, customer_id, period_start, count(*) FROM invoices GROUP BY 1, 2, 3 HAVING count(*) > 1;
-- Periods that are not UTC calendar months are not rewritten either; the migration refuses to run.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM invoices GROUP BY tenant_id, customer_id, period_start HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'invoices has more than one invoice for a customer and period; resolve them before migrating';
  END IF;
  IF EXISTS (
    SELECT 1 FROM invoices
     WHERE NOT (
       period_start = date_trunc('month', period_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
       AND period_end = (date_trunc('month', period_start AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'
     )
  ) THEN
    RAISE EXCEPTION 'invoices has periods that are not UTC calendar months; fix them before migrating';
  END IF;
END
$$;

-- The month is computed on the UTC wall clock and converted back, so the session TimeZone cannot change the result.
ALTER TABLE invoices
  ADD CONSTRAINT invoices_period_is_utc_month CHECK (
    period_start = date_trunc('month', period_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    AND period_end = (date_trunc('month', period_start AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'
  );

-- A unique index rather than a constraint: it can later be replaced by a partial one without touching constraints.
CREATE UNIQUE INDEX invoices_one_per_period ON invoices (tenant_id, customer_id, period_start);
