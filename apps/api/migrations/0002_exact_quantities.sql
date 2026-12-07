-- Stores quantities as exact decimals and rewrites numeric prices and bounds in plan definitions as decimal strings.
-- Refuse to round stored usage: a quantity that does not fit numeric(20, 6) must be fixed by hand first.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM usage_events
     WHERE quantity::numeric <> round(quantity::numeric, 6) OR abs(quantity) >= 1e14
  ) THEN
    RAISE EXCEPTION 'usage_events has quantities with more than 14 integer or 6 fractional digits';
  END IF;
END
$$;

ALTER TABLE usage_events
  ALTER COLUMN quantity TYPE numeric(20, 6) USING quantity::numeric;
ALTER TABLE invoice_lines
  ALTER COLUMN quantity TYPE numeric USING quantity::numeric;

-- Turns a JSON number into a JSON string with the same decimal text; other values are returned as is.
CREATE FUNCTION pg_temp.num_to_text(v jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(v) = 'number' THEN to_jsonb(v #>> '{}') ELSE v END
$$;

CREATE FUNCTION pg_temp.fix_rule(rule jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(rule) <> 'object' THEN rule ELSE
    (SELECT COALESCE(jsonb_object_agg(
        kv.key,
        CASE
          WHEN kv.key IN ('unitPrice', 'packagePrice', 'packageSize') THEN pg_temp.num_to_text(kv.value)
          WHEN kv.key = 'tiers' AND jsonb_typeof(kv.value) = 'array' THEN
            (SELECT COALESCE(jsonb_agg(
                CASE WHEN jsonb_typeof(t.tier) = 'object' THEN
                  (SELECT COALESCE(jsonb_object_agg(
                      tk.key,
                      CASE WHEN tk.key IN ('upTo', 'unitPrice') THEN pg_temp.num_to_text(tk.value) ELSE tk.value END
                    ), '{}'::jsonb)
                   FROM jsonb_each(t.tier) AS tk)
                ELSE t.tier END
                ORDER BY t.ord), '[]'::jsonb)
             FROM jsonb_array_elements(kv.value) WITH ORDINALITY AS t(tier, ord))
          ELSE kv.value
        END), '{}'::jsonb)
     FROM jsonb_each(rule) AS kv)
  END
$$;

UPDATE plans
SET definition = jsonb_set(
  definition,
  '{meters}',
  (SELECT COALESCE(jsonb_object_agg(m.key, pg_temp.fix_rule(m.value)), '{}'::jsonb)
   FROM jsonb_each(definition -> 'meters') AS m)
)
WHERE jsonb_typeof(definition -> 'meters') = 'object';

-- pg_temp objects live until the session ends, not until the transaction commits.
DROP FUNCTION pg_temp.fix_rule(jsonb);
DROP FUNCTION pg_temp.num_to_text(jsonb);
