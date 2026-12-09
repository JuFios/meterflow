-- Deterministic webhook data for the bench database, on top of bench/seed-starter.sql.
-- Usage: psql -v messages=250000 -f bench/seed-webhooks.sql (as the schema owner)
-- Two endpoints per demo tenant and `messages` outbox messages per tenant; the outbox trigger gives every message one
-- delivery per endpoint. Then 95% of the deliveries are marked succeeded, 4% dead after 15 attempts and 1% stay
-- pending with the next attempt 30 days ahead, so running workers do not send them. The endpoints point at a reserved
-- name (.invalid) and their secrets are bytes that decrypt under no key: nothing here can ever be delivered.
\set ON_ERROR_STOP on
\if :{?messages} \else \set messages 250000 \endif

BEGIN;

DO $$
BEGIN
  -- The demo data has outbox messages of its own (written before any endpoint existed, so without deliveries).
  IF EXISTS (SELECT 1 FROM webhook_endpoints) OR EXISTS (SELECT 1 FROM outbox WHERE payload ? 'bench') THEN
    RAISE EXCEPTION 'webhook data already exists: run this once, on the bench database';
  END IF;
END $$;

INSERT INTO webhook_endpoints (tenant_id, url)
SELECT t, 'https://bench-' || n || '.invalid/hook'
FROM unnest(ARRAY['00000000-0000-4000-8000-00000000a000', '00000000-0000-4000-8000-00000000b000']::uuid[]) AS t,
     generate_series(1, 2) AS n;

INSERT INTO webhook_secrets (tenant_id, endpoint_id, ciphertext, nonce, auth_tag)
SELECT tenant_id, id, decode(md5('c' || id) || md5('d' || id), 'hex'), substring(decode(md5('n' || id), 'hex') FROM 1 FOR 12),
       decode(md5('t' || id), 'hex')
FROM webhook_endpoints;

INSERT INTO outbox (tenant_id, type, payload, created_at)
SELECT t, 'invoice.issued', jsonb_build_object('bench', n),
       timestamptz '2026-06-01T00:00:00Z' + n * interval '30 seconds'
FROM unnest(ARRAY['00000000-0000-4000-8000-00000000a000', '00000000-0000-4000-8000-00000000b000']::uuid[]) AS t,
     generate_series(1, :messages) AS n;

-- A hash of the id spreads each fate over every endpoint (consecutive ids alternate between a tenant's endpoints).
UPDATE webhook_deliveries d
   SET status = CASE WHEN f.n < 95 THEN 'succeeded' WHEN f.n < 99 THEN 'dead' ELSE 'pending' END,
       attempts = CASE WHEN f.n < 95 THEN 1 WHEN f.n < 99 THEN 15 ELSE 3 END,
       delivered_at = CASE WHEN f.n < 95 THEN d.created_at + interval '1 second' END,
       http_status = CASE WHEN f.n < 95 THEN 200 WHEN f.n < 99 THEN 500 END,
       last_error = CASE WHEN f.n >= 95 AND f.n < 99 THEN 'http_status' END,
       next_attempt_at = CASE WHEN f.n >= 99 THEN now() + interval '30 days' ELSE d.next_attempt_at END
  FROM (SELECT id, (hashint8(id) & 2147483647) % 100 AS n FROM webhook_deliveries) AS f
 WHERE f.id = d.id;

COMMIT;

VACUUM (PARALLEL 0, ANALYZE) outbox, webhook_deliveries;

SELECT status, count(*) FROM webhook_deliveries GROUP BY status ORDER BY status;
