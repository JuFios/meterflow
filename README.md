# MeterFlow

A multi-tenant usage-based billing platform. Tenants send usage events through an API; MeterFlow
rates them against plans, generates monthly invoices and notifies tenants through signed webhooks.

## Layout

- `packages/billing-core` – money/rating, billing periods, proration, webhook signing (pure TypeScript)
- `apps/api` – NestJS API (`pg`, raw SQL): event ingestion, usage, invoices, webhooks
- `apps/web` – Next.js (App Router) dashboard

## Run

    docker compose up --build        # web :3000, api :3001, postgres :5432

A one-shot `migrate` service applies the database migrations before the API starts.

or locally:

    cp .env.example .env              # local defaults: Postgres from `docker compose up -d postgres`
    npm ci && npm run build:core
    npm run build -w @meterflow/api
    npm run migrate -w @meterflow/api
    npm start -w @meterflow/api
    npm run dev -w @meterflow/web

Demo API keys with `SEED_DEMO=true`: `mk_acme_demo` and `mk_globex_demo` (header `x-api-key`).

Configuration: copy `.env.example` to `.env`; `npm start`, `npm run migrate` and the tests read it, and variables already set in the environment take precedence. Web: `apps/web/.env.example`.

### Database migrations

Schema changes are numbered SQL files in `apps/api/migrations`, applied in order by a small runner that records the version and checksum of each file in `schema_migrations`. The runner refuses edited, missing or out-of-order files and serialises concurrent runs with an advisory lock. Migrations are forward-only and each file runs in one transaction, so a file must not contain its own `BEGIN`/`COMMIT` or statements that cannot run inside a transaction (such as `CREATE INDEX CONCURRENTLY`). `0001_baseline.sql` is the starter schema. A database created by the old start-up `CREATE TABLE IF NOT EXISTS` code is not adopted; recreate it (`docker compose down -v`, then up again).

## API

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/events` | `{ events: [{ idempotencyKey, customerId, meter, quantity, occurredAt }] }` |
| GET | `/v1/customers`, POST `/v1/customers` | customers |
| GET | `/v1/customers/:id/usage?from&to` | usage totals per meter, as decimal strings (`{ "api_calls": "1500" }`) |
| POST | `/v1/invoices/run` | `{ month: "2026-11" }` – bill every subscribed customer |
| GET | `/v1/invoices`, `/v1/invoices/:id` | invoices |
| POST/GET | `/v1/webhooks` | webhook endpoints |

Webhook deliveries carry `x-meterflow-signature`: hex HMAC-SHA256 of the raw body.

## Performance baseline (starter schema)

Captured before any schema change, so later changes can be compared against it. Raw output:
[`bench/results/explain-before.txt`](bench/results/explain-before.txt).

    docker compose up -d --build   # migrations + demo seed
    npm run bench:seed             # 5M events, deterministic; refuses to run twice
    npm run bench:explain          # EXPLAIN (ANALYZE, BUFFERS) of the hot queries

Data: 5,000,000 events for 2 tenants × 501 customers spread uniformly over June–November 2026
(about 830 events per customer-month). `usage_events` is 571 MB, its indexes 514 MB. PostgreSQL 16
with the default configuration (`shared_buffers` 128 MB) in Docker Desktop on macOS, 8 CPUs.
Times are from one machine and are meant for before/after comparison, not as absolute numbers.

| Query (starter code) | Plan | Rows returned | Buffers (shared hit + read) | Execution time |
|---|---|---|---|---|
| Usage of one customer for a month (`EventsService.usage`, also used per customer by the billing run) | Parallel Seq Scan, 2 workers; 4,999,188 rows removed by the filter | 811 | 8,720 + 64,390 (the whole table) | 144.7 ms |
| Idempotency check, existing key (`EventsService.ingest`) | Index Only Scan on `usage_events_idem_idx` | 1 | 5 + 0 | 0.011 ms |
| Idempotency check, missing key | Index Only Scan on `usage_events_idem_idx` | 0 | 4 + 0 | 0.006 ms |

The usage query reads every page of `usage_events` to return 811 rows: no index matches its
`(tenant_id, customer_id, occurred_at)` filter, and the only secondary index starts with `tenant_id` and
continues with `idempotency_key`. The cost grows with the total number of events of all tenants, not
with the customer's own usage, and the billing run repeats it for every customer. The idempotency lookup
is already an index-only scan; its problem is correctness (the index is not unique), not speed.

## Changed tests

Existing tests changed in this repository, and why:

- `packages/billing-core/test/rating.spec.ts` – prices and quantities are now written as decimal strings and amounts as `bigint` cents, because the billing-core interface changed to those types. Test names and asserted values are unchanged.
- `apps/api/test/integration/baseline.spec.ts` – usage totals are now decimal strings (`'5'` instead of `5`), for the same interface change.

## Checks

    npm run lint && npm run typecheck && npm test

This needs Postgres (`docker compose up -d postgres`).

- `npm run test:unit` runs without a database.
- `npm run test:integration` runs only the database-backed tests.
- `npm run test:tz` runs the whole suite under UTC, America/Los_Angeles, Asia/Kathmandu and Pacific/Kiritimati; CI runs the same command.

Integration tests run against throw-away databases (one per test or per test file), cloned from a migrated template, and the Postgres session time zone follows the process `TZ`.

## Your task

See `ЗАВДАННЯ.md`.
