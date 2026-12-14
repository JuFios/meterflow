-- Read-only EXPLAIN (ANALYZE, BUFFERS) of the current schema's hot statements on the bench data
-- (npm run bench:seed, then npm run bench:seed:webhooks). Statements that write run inside a transaction that is
-- rolled back. The statements mirror the code: usage – EventsService.usageIn (apps/api/src/events.service.ts);
-- ingestion – EventsService.ingest; claim – CLAIM_SQL (apps/api/src/webhook-dispatcher.ts); deliveries –
-- WebhookDeliveriesService.list; reconciliation – ReconciliationService, its two scans of the month's events (raw usage
-- per subscription, and the check of the daily aggregates), in its REPEATABLE READ READ ONLY transaction. Prepared
-- statements are planned with their parameter values, as the API's statements are. Each statement runs as the role
-- the code runs it as (meterflow_app with the tenant set, as Db.withTenant does; meterflow_worker for the claim):
-- row-level security applies to those roles and not to the owner, and it changes plans. The environment counts and
-- Q6b's setup (moving deliveries due, ANALYZE) run as the owner.
\set ON_ERROR_STOP on
\pset pager off

\echo '== Environment'
SELECT version();
SHOW shared_buffers;
SHOW work_mem;
SELECT max(version) AS schema_version FROM schema_migrations;
SELECT count(*) AS usage_events FROM usage_events;
SELECT count(*) AS usage_daily FROM usage_daily;
SELECT count(*) AS webhook_deliveries FROM webhook_deliveries;
SELECT relname AS object, pg_size_pretty(pg_relation_size(oid)) AS size FROM pg_class
 WHERE relname IN ('usage_events', 'usage_daily', 'webhook_deliveries')
    OR oid IN (SELECT indexrelid FROM pg_index WHERE indrelid IN ('usage_events'::regclass, 'webhook_deliveries'::regclass))
 ORDER BY relname;

SET ROLE meterflow_app;
SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-00000000a000', false);
-- Service sessions plan without JIT (SERVICE_PLANNER, apps/api/src/db.ts), so these statements do too, except where a
-- statement says otherwise.
SET jit = off;

PREPARE usage_q(uuid,uuid,timestamptz,timestamptz) AS SELECT meter, trim_scale(sum(quantity))::text AS quantity FROM (
         SELECT d.meter, d.quantity FROM usage_daily d
          WHERE d.tenant_id = $1 AND d.customer_id = $2 AND d.day >= ((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date) AND d.day < (($4::timestamptz AT TIME ZONE 'UTC')::date)
         UNION ALL
         SELECT e.meter, e.quantity FROM usage_events e
          WHERE e.tenant_id = $1 AND e.customer_id = $2 AND e.occurred_at >= $3 AND e.occurred_at < (CASE WHEN ((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date) < (($4::timestamptz AT TIME ZONE 'UTC')::date) THEN (((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date)::timestamp AT TIME ZONE 'UTC') ELSE $4::timestamptz END)
         UNION ALL
         SELECT e.meter, e.quantity FROM usage_events e
          WHERE e.tenant_id = $1 AND e.customer_id = $2 AND e.occurred_at >= (CASE WHEN ((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date) < (($4::timestamptz AT TIME ZONE 'UTC')::date) THEN ((($4::timestamptz AT TIME ZONE 'UTC')::date)::timestamp AT TIME ZONE 'UTC') ELSE $4::timestamptz END) AND e.occurred_at < $4
       ) u
       GROUP BY meter;

\echo '== Q1 usage of one customer for a month (GET usage, and per segment in the billing run)'
EXPLAIN (ANALYZE, BUFFERS)
EXECUTE usage_q('00000000-0000-4000-8000-00000000a000', md5('bench-acme-1')::uuid,
                '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z');

-- The same usage statement as it was before its edges became index ranges: edges as conditions that fold to false
-- for a whole month. Kept to show what the API's role got from it; the owner, which row-level security does not
-- apply to, gets a plan without the table scan. Q1 and Q1a keep costs on: Postgres prints a plan's JIT compilation
-- only then, and the estimate is what starts the parallel workers and the compilation.
PREPARE usage_q_folded(uuid,uuid,timestamptz,timestamptz) AS SELECT meter, trim_scale(sum(quantity))::text AS quantity FROM (
         SELECT d.meter, d.quantity FROM usage_daily d
          WHERE d.tenant_id = $1 AND d.customer_id = $2 AND d.day >= ((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date) AND d.day < (($4::timestamptz AT TIME ZONE 'UTC')::date)
         UNION ALL
         SELECT e.meter, e.quantity FROM usage_events e
          WHERE e.tenant_id = $1 AND e.customer_id = $2
            AND ((((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date) >= (($4::timestamptz AT TIME ZONE 'UTC')::date) AND e.occurred_at >= $3 AND e.occurred_at < $4)
              OR (((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date) < (($4::timestamptz AT TIME ZONE 'UTC')::date) AND $3 < (((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date)::timestamp AT TIME ZONE 'UTC')
                  AND e.occurred_at >= $3 AND e.occurred_at < (((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date)::timestamp AT TIME ZONE 'UTC'))
              OR (((($3::timestamptz AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date) < (($4::timestamptz AT TIME ZONE 'UTC')::date) AND ((($4::timestamptz AT TIME ZONE 'UTC')::date)::timestamp AT TIME ZONE 'UTC') < $4
                  AND e.occurred_at >= ((($4::timestamptz AT TIME ZONE 'UTC')::date)::timestamp AT TIME ZONE 'UTC') AND e.occurred_at < $4))
       ) u GROUP BY meter;

\echo '== Q1a the earlier usage statement, edges as conditions that fold to false, for the same month'
-- With JIT, as service sessions ran it then.
SET jit = on;
EXPLAIN (ANALYZE, BUFFERS)
EXECUTE usage_q_folded('00000000-0000-4000-8000-00000000a000', md5('bench-acme-1')::uuid,
                       '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z');
SET jit = off;

\echo '== Q2 usage of one customer for a range with partial days'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
EXECUTE usage_q('00000000-0000-4000-8000-00000000a000', md5('bench-acme-1')::uuid,
                '2026-11-03T12:00:00Z', '2026-11-20T06:00:00Z');

\echo '== Q3 ingestion of a batch of 100 new events: insert, unique key, aggregate trigger (rolled back)'
BEGIN;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
INSERT INTO usage_events (tenant_id, idempotency_key, customer_id, meter, quantity, occurred_at)
SELECT '00000000-0000-4000-8000-00000000a000', i.k, i.c, i.m, i.q::numeric, i.t::timestamptz
  FROM (SELECT 'explain-' || n AS k, md5('bench-acme-' || (1 + n % 500))::uuid AS c, 'api_calls' AS m, '1.5' AS q,
               (timestamptz '2026-11-15T00:00:00Z' + n * interval '1 minute')::text AS t
          FROM generate_series(1, 100) AS n) AS i
 ORDER BY i.k
ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
RETURNING idempotency_key;
ROLLBACK;

\echo '== Q4 idempotency check of an existing key (classification and duplicate answers)'
SELECT idempotency_key AS existing_key FROM usage_events
 WHERE tenant_id = '00000000-0000-4000-8000-00000000a000' ORDER BY id LIMIT 1 \gset
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT 1 FROM usage_events WHERE tenant_id = '00000000-0000-4000-8000-00000000a000' AND idempotency_key = :'existing_key';

\echo '== Q5 reconciliation, first scan: raw usage of one tenant for a month, per subscription'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT e.customer_id, s.id AS subscription_id, e.meter, trim_scale(sum(e.quantity))::text AS quantity
  FROM usage_events e
  LEFT JOIN subscriptions s ON s.tenant_id = e.tenant_id AND s.customer_id = e.customer_id
                           AND e.occurred_at >= s.started_at AND (s.ended_at IS NULL OR e.occurred_at < s.ended_at)
 WHERE e.tenant_id = '00000000-0000-4000-8000-00000000a000'
   AND e.occurred_at >= '2026-11-01T00:00:00Z' AND e.occurred_at < '2026-12-01T00:00:00Z'
 GROUP BY 1, 2, 3;

\echo '== Q5b reconciliation, second scan: daily aggregates against the raw events of the month'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT customer_id, meter, to_char(day, 'YYYY-MM-DD') AS day,
       trim_scale(coalesce(d.quantity, 0))::text AS aggregate, trim_scale(coalesce(r.quantity, 0))::text AS raw
  FROM (SELECT customer_id, meter, day, quantity, event_count FROM usage_daily
         WHERE tenant_id = '00000000-0000-4000-8000-00000000a000'
           AND day >= ('2026-11-01T00:00:00Z'::timestamptz AT TIME ZONE 'UTC')::date
           AND day < ('2026-12-01T00:00:00Z'::timestamptz AT TIME ZONE 'UTC')::date) d
  FULL OUTER JOIN
       (SELECT customer_id, meter, (occurred_at AT TIME ZONE 'UTC')::date AS day, sum(quantity) AS quantity,
               count(*) AS event_count
          FROM usage_events
         WHERE tenant_id = '00000000-0000-4000-8000-00000000a000'
           AND occurred_at >= '2026-11-01T00:00:00Z' AND occurred_at < '2026-12-01T00:00:00Z'
         GROUP BY 1, 2, 3) r USING (customer_id, meter, day)
 WHERE coalesce(d.quantity, 0) <> coalesce(r.quantity, 0)
    OR coalesce(d.event_count, 0) <> coalesce(r.event_count, 0)
 ORDER BY customer_id, meter, day;
COMMIT;

\echo '== Q5j the two reconciliation scans again with JIT, as service sessions ran them before jit = off'
-- Costs on: Postgres prints the JIT compilation only then.
SET jit = on;
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
EXPLAIN (ANALYZE, BUFFERS)
SELECT e.customer_id, s.id AS subscription_id, e.meter, trim_scale(sum(e.quantity))::text AS quantity
  FROM usage_events e
  LEFT JOIN subscriptions s ON s.tenant_id = e.tenant_id AND s.customer_id = e.customer_id
                           AND e.occurred_at >= s.started_at AND (s.ended_at IS NULL OR e.occurred_at < s.ended_at)
 WHERE e.tenant_id = '00000000-0000-4000-8000-00000000a000'
   AND e.occurred_at >= '2026-11-01T00:00:00Z' AND e.occurred_at < '2026-12-01T00:00:00Z'
 GROUP BY 1, 2, 3;

EXPLAIN (ANALYZE, BUFFERS)
SELECT customer_id, meter, to_char(day, 'YYYY-MM-DD') AS day,
       trim_scale(coalesce(d.quantity, 0))::text AS aggregate, trim_scale(coalesce(r.quantity, 0))::text AS raw
  FROM (SELECT customer_id, meter, day, quantity, event_count FROM usage_daily
         WHERE tenant_id = '00000000-0000-4000-8000-00000000a000'
           AND day >= ('2026-11-01T00:00:00Z'::timestamptz AT TIME ZONE 'UTC')::date
           AND day < ('2026-12-01T00:00:00Z'::timestamptz AT TIME ZONE 'UTC')::date) d
  FULL OUTER JOIN
       (SELECT customer_id, meter, (occurred_at AT TIME ZONE 'UTC')::date AS day, sum(quantity) AS quantity,
               count(*) AS event_count
          FROM usage_events
         WHERE tenant_id = '00000000-0000-4000-8000-00000000a000'
           AND occurred_at >= '2026-11-01T00:00:00Z' AND occurred_at < '2026-12-01T00:00:00Z'
         GROUP BY 1, 2, 3) r USING (customer_id, meter, day)
 WHERE coalesce(d.quantity, 0) <> coalesce(r.quantity, 0)
    OR coalesce(d.event_count, 0) <> coalesce(r.event_count, 0)
 ORDER BY customer_id, meter, day;
COMMIT;
SET jit = off;

\echo '== Q6 webhook claim of 20 deliveries, cap 5 per endpoint (rolled back)'
-- The worker claims across tenants, with no tenant set.
SELECT set_config('app.tenant_id', '', false);
SET ROLE meterflow_worker;
PREPARE claim_q(int, int, int, int) AS
WITH RECURSIVE endpoints AS (
    (SELECT endpoint_id FROM webhook_deliveries WHERE status = 'pending' ORDER BY endpoint_id LIMIT 1)
    UNION ALL
    SELECT (SELECT d.endpoint_id FROM webhook_deliveries d
             WHERE d.status = 'pending' AND d.endpoint_id > e.endpoint_id
             ORDER BY d.endpoint_id LIMIT 1)
      FROM endpoints e
     WHERE e.endpoint_id IS NOT NULL
  ), busy AS (
    SELECT endpoint_id, count(*)::int AS n FROM webhook_deliveries
     WHERE status = 'pending' AND lease_token IS NOT NULL AND lease_expires_at > now()
     GROUP BY endpoint_id
  ), tenant_busy AS (
    SELECT tenant_id, count(*)::int AS n FROM webhook_deliveries
     WHERE status = 'pending' AND lease_token IS NOT NULL AND lease_expires_at > now()
     GROUP BY tenant_id
  ), candidates AS (
    SELECT c.id, c.tenant_id, c.next_attempt_at, coalesce(b.n, 0) + c.place AS endpoint_load
      FROM endpoints e
      LEFT JOIN busy b ON b.endpoint_id = e.endpoint_id
      CROSS JOIN LATERAL (
        SELECT d.id, d.tenant_id, d.next_attempt_at, row_number() OVER (ORDER BY d.next_attempt_at, d.id) AS place
          FROM webhook_deliveries d
         WHERE d.endpoint_id = e.endpoint_id AND d.status = 'pending' AND d.next_attempt_at <= now()
           AND d.attempts < $3 AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= now())
         ORDER BY d.next_attempt_at, d.id
         LIMIT least(greatest($4 - coalesce(b.n, 0), 0), $1)
      ) c
     WHERE e.endpoint_id IS NOT NULL
  ), ranked AS (
    SELECT c.id, c.next_attempt_at, c.endpoint_load,
           coalesce(t.n, 0)
             + row_number() OVER (PARTITION BY c.tenant_id ORDER BY c.endpoint_load, c.next_attempt_at, c.id)
             AS tenant_load
      FROM candidates c
      LEFT JOIN tenant_busy t ON t.tenant_id = c.tenant_id
  ), due AS (
    SELECT d.id FROM webhook_deliveries d
      JOIN (SELECT id FROM ranked ORDER BY tenant_load, endpoint_load, next_attempt_at, id LIMIT $1) pick
        ON pick.id = d.id
     WHERE d.status = 'pending' AND d.next_attempt_at <= now() AND d.attempts < $3
       AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= now())
     FOR UPDATE OF d SKIP LOCKED
  ), leased AS (
    UPDATE webhook_deliveries d
       SET lease_token = gen_random_uuid(),
           lease_expires_at = now() + make_interval(secs => $2),
           attempts = d.attempts + 1
      FROM due
     WHERE d.id = due.id
    RETURNING d.id, d.tenant_id, d.endpoint_id, d.attempts, d.lease_token, d.outbox_id
  )
  SELECT l.id, l.tenant_id, l.endpoint_id, l.attempts, l.lease_token, l.outbox_id, o.webhook_id, o.type,
         o.payload, o.created_at AS message_created_at, floor(extract(epoch FROM now()))::bigint AS now_seconds
    FROM leased l
    JOIN outbox o ON o.tenant_id = l.tenant_id AND o.id = l.outbox_id;
-- The claim's transaction turns JIT off (CLAIM_LOCK_SQL).
BEGIN;
SET LOCAL jit = off;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) EXECUTE claim_q(20, 60, 15, 5);
ROLLBACK;

\echo '== Q6b the same claim with every pending delivery due (about 10,000 across 4 endpoints; rolled back)'
BEGIN;
SET LOCAL ROLE NONE;
UPDATE webhook_deliveries SET next_attempt_at = now() - interval '1 minute' WHERE status = 'pending';
ANALYZE webhook_deliveries;
SET LOCAL ROLE meterflow_worker;
SET LOCAL jit = off;
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) EXECUTE claim_q(20, 60, 15, 5);
ROLLBACK;

\echo '== Q7 delivery log of a tenant: dead deliveries, newest first, first page'
SET ROLE meterflow_app;
SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-00000000a000', false);
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT d.id, d.endpoint_id, o.webhook_id, o.type, d.status, d.attempts, d.next_attempt_at, d.last_error,
       d.http_status, d.created_at, d.delivered_at
  FROM webhook_deliveries d
  JOIN outbox o ON o.tenant_id = d.tenant_id AND o.id = d.outbox_id
 WHERE d.tenant_id = '00000000-0000-4000-8000-00000000a000' AND d.status = 'dead'
 ORDER BY d.id DESC
 LIMIT 50;

\echo '== Q8 daily usage of one customer for a month (GET usage/daily, the dashboard chart)'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT to_char(day, 'YYYY-MM-DD') AS day, meter, trim_scale(quantity)::text AS quantity
  FROM usage_daily
 WHERE tenant_id = '00000000-0000-4000-8000-00000000a000' AND customer_id = md5('bench-acme-1')::uuid
   AND day >= '2026-11-01'::date AND day < '2026-12-01'::date
 ORDER BY day, meter;
