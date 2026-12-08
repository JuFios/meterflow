-- Meter catalog: the meters a tenant can record usage for.
--
-- Plans come only from the seed and from migrations, never from the API. The trigger below catalogs the meters of
-- every inserted or changed plan, which makes "every plan meter is catalogued" a database invariant. Usage events
-- reference the catalog, so an event for a meter that does not exist cannot be stored.
-- Meter keys are 1 to 64 characters, as for events and in parsePlan; a plan with another key stops this migration.
CREATE TABLE meters (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
  PRIMARY KEY (tenant_id, key)
);

-- The starter accepted any meter: events already stored are catalogued, never rejected or rewritten.
INSERT INTO meters (tenant_id, key)
SELECT DISTINCT p.tenant_id, m.key
  FROM plans p, jsonb_object_keys(p.definition -> 'meters') AS m (key)
 WHERE jsonb_typeof(p.definition -> 'meters') = 'object'
ON CONFLICT DO NOTHING;

INSERT INTO meters (tenant_id, key)
SELECT DISTINCT tenant_id, meter FROM usage_events
ON CONFLICT DO NOTHING;

CREATE FUNCTION catalog_plan_meters() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF jsonb_typeof(NEW.definition -> 'meters') = 'object' THEN
    INSERT INTO public.meters (tenant_id, key)
    SELECT NEW.tenant_id, m.key FROM jsonb_object_keys(NEW.definition -> 'meters') AS m (key)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER plans_catalog_meters AFTER INSERT OR UPDATE OF definition ON plans
  FOR EACH ROW EXECUTE FUNCTION catalog_plan_meters();

ALTER TABLE usage_events ADD CONSTRAINT usage_events_tenant_meter_fkey
  FOREIGN KEY (tenant_id, meter) REFERENCES meters (tenant_id, key);

ALTER TABLE meters ENABLE ROW LEVEL SECURITY;
ALTER TABLE meters FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON meters
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT ON meters TO meterflow_app;
