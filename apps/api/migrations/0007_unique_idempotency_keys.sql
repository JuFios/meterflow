-- Makes an idempotency key unique per tenant, so the database itself refuses to store the same event twice,
-- whatever the code does and however many requests race.
-- Events already stored twice are not deleted or merged: some of them may already be billed, so the migration
-- refuses to run instead. List them with:
--   SELECT tenant_id, idempotency_key, count(*) FROM usage_events GROUP BY 1, 2 HAVING count(*) > 1;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM usage_events GROUP BY tenant_id, idempotency_key HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'usage_events has events that share an idempotency key; resolve them before migrating';
  END IF;
END
$$;

-- The unique constraint's index serves the same lookups as the old non-unique one.
DROP INDEX usage_events_idem_idx;
ALTER TABLE usage_events
  ADD CONSTRAINT usage_events_tenant_idempotency_key UNIQUE (tenant_id, idempotency_key);
