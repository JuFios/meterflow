-- Deterministic bulk seed for the starter schema.
-- Usage: psql -v events=5000000 -v customers_per_tenant=500 -f bench/seed-starter.sql
\set ON_ERROR_STOP on
\if :{?events} \else \set events 5000000 \endif
\if :{?customers_per_tenant} \else \set customers_per_tenant 500 \endif

BEGIN;

DO $$
BEGIN
  IF (SELECT count(*) FROM tenants WHERE id IN
        ('00000000-0000-4000-8000-00000000a000', '00000000-0000-4000-8000-00000000b000')) <> 2
     OR (SELECT count(*) FROM plans WHERE id = 'starter' AND tenant_id IN
        ('00000000-0000-4000-8000-00000000a000', '00000000-0000-4000-8000-00000000b000')) <> 2 THEN
    RAISE EXCEPTION 'run npm run migrate (or the compose migrate service) with SEED_DEMO=true first';
  END IF;
  -- Only a fresh database (demo seed only) gives the documented data shape.
  IF EXISTS (SELECT 1 FROM usage_events) OR (SELECT count(*) FROM customers) <> 2 THEN
    RAISE EXCEPTION 'database is not fresh (already seeded or has other data): recreate it (docker compose down -v)';
  END IF;
END $$;

INSERT INTO customers (id, tenant_id, name)
SELECT md5('bench-' || t.short || '-' || n)::uuid, t.id, 'bench-' || t.short || '-' || n
FROM (VALUES ('acme', '00000000-0000-4000-8000-00000000a000'::uuid),
             ('globex', '00000000-0000-4000-8000-00000000b000'::uuid)) AS t (short, id)
CROSS JOIN generate_series(1, :customers_per_tenant) AS n;

INSERT INTO subscriptions (tenant_id, customer_id, plan_id, started_at)
SELECT tenant_id, id, 'starter', '2026-01-01T00:00:00Z'
FROM customers
WHERE name LIKE 'bench-%';

CREATE TEMP TABLE bench_customers ON COMMIT DROP AS
SELECT (row_number() OVER (ORDER BY tenant_id, id) - 1)::int AS idx, tenant_id, id AS customer_id
FROM customers
WHERE tenant_id IN ('00000000-0000-4000-8000-00000000a000', '00000000-0000-4000-8000-00000000b000');
CREATE UNIQUE INDEX ON bench_customers (idx);
ANALYZE bench_customers;

INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
SELECT c.tenant_id,
       'bench-' || g.i,
       c.customer_id,
       CASE WHEN g.i % 2 = 0 THEN 'api_calls' ELSE 'storage_gb' END,
       1 + (g.i % 50),
       '2026-06-01T00:00:00Z'::timestamptz + ((g.i::bigint * 2654435761) % 15811200) * interval '1 second'
FROM generate_series(1, :events) AS g (i)
JOIN bench_customers c ON c.idx = g.i % (SELECT count(*) FROM bench_customers);

COMMIT;

-- PARALLEL 0: the container's default 64MB /dev/shm is too small for parallel vacuum workers.
VACUUM (ANALYZE, PARALLEL 0) usage_events, usage_daily, customers, subscriptions;

SELECT (SELECT count(*) FROM usage_events) AS events,
       (SELECT count(*) FROM customers WHERE tenant_id = '00000000-0000-4000-8000-00000000a000') AS acme_customers,
       (SELECT count(*) FROM customers WHERE tenant_id = '00000000-0000-4000-8000-00000000b000') AS globex_customers,
       (SELECT min(occurred_at) FROM usage_events) AS min_occurred_at,
       (SELECT max(occurred_at) FROM usage_events) AS max_occurred_at;
