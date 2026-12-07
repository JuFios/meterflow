-- Read-only EXPLAIN capture of the starter's hot queries.
\set ON_ERROR_STOP on
\pset pager off

\echo '== Environment'
SELECT version();
SHOW shared_buffers;
SHOW work_mem;
SHOW effective_cache_size;
SELECT count(*) AS usage_events FROM usage_events;
SELECT 'table' AS object, pg_size_pretty(pg_relation_size('usage_events')) AS size
UNION ALL
SELECT indexrelid::regclass::text, pg_size_pretty(pg_relation_size(indexrelid))
FROM pg_index WHERE indrelid = 'usage_events'::regclass
UNION ALL
SELECT 'total (table + indexes)', pg_size_pretty(pg_total_relation_size('usage_events'));

\echo '== Q1 usage for one customer-month (events.service.ts usage)'
\o /dev/null
SELECT meter, quantity FROM usage_events
WHERE tenant_id = '00000000-0000-4000-8000-00000000a000'
  AND customer_id = '00000000-0000-4000-8000-00000000a001'
  AND occurred_at >= '2026-11-01T00:00:00Z' AND occurred_at <= '2026-12-01T00:00:00Z';
\o
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT meter, quantity FROM usage_events
WHERE tenant_id = '00000000-0000-4000-8000-00000000a000'
  AND customer_id = '00000000-0000-4000-8000-00000000a001'
  AND occurred_at >= '2026-11-01T00:00:00Z' AND occurred_at <= '2026-12-01T00:00:00Z';

SELECT idempotency_key AS existing_key FROM usage_events
WHERE tenant_id = '00000000-0000-4000-8000-00000000a000' ORDER BY id LIMIT 1 \gset

\echo '== Q2 idempotency lookup, existing key (events.service.ts ingest)'
\o /dev/null
SELECT 1 FROM usage_events WHERE tenant_id = '00000000-0000-4000-8000-00000000a000' AND idempotency_key = :'existing_key';
\o
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT 1 FROM usage_events WHERE tenant_id = '00000000-0000-4000-8000-00000000a000' AND idempotency_key = :'existing_key';

\echo '== Q3 idempotency lookup, missing key (events.service.ts ingest)'
\o /dev/null
SELECT 1 FROM usage_events WHERE tenant_id = '00000000-0000-4000-8000-00000000a000' AND idempotency_key = 'bench-missing';
\o
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT 1 FROM usage_events WHERE tenant_id = '00000000-0000-4000-8000-00000000a000' AND idempotency_key = 'bench-missing';
