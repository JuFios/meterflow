-- Subscription history: a customer has at most one subscription at any instant, and subscriptions begin and end at
-- UTC midnight, so a plan change always takes effect at a day boundary. The database enforces both, whatever writes
-- to the table: the API, a script, or a person with a SQL console.
--
-- Rows that already exist are not deleted or repaired. If any of them breaks the rules the migration refuses to run.
-- List them with:
--   SELECT * FROM subscriptions WHERE ended_at <= started_at;
--   SELECT * FROM subscriptions WHERE started_at <> date_trunc('day', started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
--      OR ended_at <> date_trunc('day', ended_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
CREATE EXTENSION IF NOT EXISTS btree_gist;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM subscriptions WHERE ended_at <= started_at) THEN
    RAISE EXCEPTION 'subscriptions has rows that end at or before they start; fix them before migrating';
  END IF;
  IF EXISTS (
    SELECT 1 FROM subscriptions
     WHERE started_at <> date_trunc('day', started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        OR ended_at <> date_trunc('day', ended_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
  ) THEN
    RAISE EXCEPTION 'subscriptions has rows that do not start and end at midnight UTC; fix them before migrating';
  END IF;
  IF EXISTS (
    SELECT 1 FROM subscriptions a JOIN subscriptions b
      ON a.tenant_id = b.tenant_id AND a.customer_id = b.customer_id AND a.id < b.id
     AND tstzrange(a.started_at, a.ended_at, '[)') && tstzrange(b.started_at, b.ended_at, '[)')
  ) THEN
    RAISE EXCEPTION 'subscriptions has overlapping rows for a customer; fix them before migrating';
  END IF;
END
$$;

-- Midnight is computed on the UTC wall clock and converted back, so the session TimeZone cannot change the result.
ALTER TABLE subscriptions
  ADD CONSTRAINT subscriptions_period_order CHECK (ended_at IS NULL OR ended_at > started_at),
  ADD CONSTRAINT subscriptions_starts_at_midnight CHECK (
    started_at = date_trunc('day', started_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
  ),
  ADD CONSTRAINT subscriptions_ends_at_midnight CHECK (
    ended_at IS NULL OR ended_at = date_trunc('day', ended_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
  );

-- Half-open periods: one ending where the next begins do not overlap. An open end reaches to infinity.
ALTER TABLE subscriptions
  ADD CONSTRAINT subscriptions_no_overlap EXCLUDE USING gist (
    tenant_id WITH =, customer_id WITH =, tstzrange(started_at, ended_at, '[)') WITH &&
  );

-- The application role may add a subscription and end one; it cannot move a start or change a plan in place.
GRANT INSERT (tenant_id, customer_id, plan_id, started_at, ended_at) ON subscriptions TO meterflow_app;
GRANT UPDATE (ended_at) ON subscriptions TO meterflow_app;
GRANT USAGE ON SEQUENCE subscriptions_id_seq TO meterflow_app;
