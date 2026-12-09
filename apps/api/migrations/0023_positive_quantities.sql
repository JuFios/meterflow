-- Makes the database refuse an event, or a daily aggregate, whose quantity is not positive. The API never accepted
-- one, but a row written some other way made the billing run and the reconciliation fail instead of being reported.
-- Rows that already break the rule are not changed or deleted: they may already be billed, so the migration refuses
-- to run instead, and its error names the query that lists them.
-- Adding the checks scans both tables while holding an exclusive lock on them: about 1.6 s for the 5-million-event
-- bench data. A much larger table would add them NOT VALID and validate in a later migration, under a weaker lock.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM usage_events WHERE quantity <= 0) THEN
    RAISE EXCEPTION 'usage_events has events whose quantity is not positive; resolve them before migrating. List them '
      'with: SELECT tenant_id, idempotency_key, quantity FROM usage_events WHERE quantity <= 0';
  END IF;
  IF EXISTS (SELECT 1 FROM usage_daily WHERE quantity <= 0) THEN
    RAISE EXCEPTION 'usage_daily has aggregates whose quantity is not positive; resolve them before migrating. List '
      'them with: SELECT tenant_id, customer_id, meter, day, quantity FROM usage_daily WHERE quantity <= 0';
  END IF;
END
$$;

ALTER TABLE usage_events ADD CONSTRAINT usage_events_quantity_positive CHECK (quantity > 0);
ALTER TABLE usage_daily ADD CONSTRAINT usage_daily_quantity_positive CHECK (quantity > 0);
