-- Daily usage aggregates, kept in the same transaction as the events they count.
--
-- usage_daily holds, per tenant, customer, meter and UTC day, the sum of the quantities and the number of the stored
-- events. A statement-level trigger on usage_events adds every inserted event, so an aggregate is never ahead of or
-- behind the events: both commit or roll back together. Events are never updated or deleted (the application role
-- has no such privilege), so inserts are the only change to follow.
--
-- The trigger function runs as meterflow_aggregates, a role without login that may write only this table. The
-- application role can read the aggregates but not write them, so a row cannot drift from the events it sums.

-- Inserts of an API still running the old code wait here and fire the new trigger once it exists, so no event is
-- missed between the backfill and the trigger.
LOCK TABLE usage_events IN SHARE MODE;

-- Roles are cluster-wide; creation is idempotent and race-safe as in 0005.
DO $$ BEGIN CREATE ROLE meterflow_aggregates NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;

-- The quantity has no sign check: it mirrors the events, and events stored by the starter were not checked.
CREATE TABLE usage_daily (
  tenant_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  meter text NOT NULL,
  day date NOT NULL,
  quantity numeric NOT NULL,
  event_count bigint NOT NULL CHECK (event_count > 0),
  PRIMARY KEY (tenant_id, customer_id, meter, day),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id)
);

INSERT INTO usage_daily (tenant_id, customer_id, meter, day, quantity, event_count)
SELECT tenant_id, customer_id, meter, (occurred_at AT TIME ZONE 'UTC')::date, sum(quantity), count(*)
  FROM usage_events
 GROUP BY 1, 2, 3, 4;

-- Rows are upserted in primary key order, so concurrent batches lock shared aggregates in the same order.
CREATE FUNCTION usage_daily_add() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.usage_daily AS d (tenant_id, customer_id, meter, day, quantity, event_count)
  SELECT tenant_id, customer_id, meter, (occurred_at AT TIME ZONE 'UTC')::date, sum(quantity), count(*)
    FROM inserted
   GROUP BY 1, 2, 3, 4
   ORDER BY 1, 2, 3, 4
  ON CONFLICT (tenant_id, customer_id, meter, day) DO UPDATE
     SET quantity = d.quantity + EXCLUDED.quantity,
         event_count = d.event_count + EXCLUDED.event_count;
  RETURN NULL;
END
$$;

ALTER FUNCTION usage_daily_add() OWNER TO meterflow_aggregates;
REVOKE EXECUTE ON FUNCTION usage_daily_add() FROM PUBLIC;

CREATE TRIGGER usage_events_daily AFTER INSERT ON usage_events
  REFERENCING NEW TABLE AS inserted
  FOR EACH STATEMENT EXECUTE FUNCTION usage_daily_add();

-- The trigger adds the rows the inserting statement was allowed to store, whatever tenant the session is scoped to
-- (the demo and benchmark seeds insert as the owner, for several tenants at once). Readers see only their tenant.
ALTER TABLE usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_daily FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON usage_daily
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY aggregates_write ON usage_daily TO meterflow_aggregates USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE (quantity, event_count) ON usage_daily TO meterflow_aggregates;
GRANT SELECT ON usage_daily TO meterflow_app;
