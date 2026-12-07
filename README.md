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
| GET | `/v1/customers/:id/usage?from&to` | usage totals per meter |
| POST | `/v1/invoices/run` | `{ month: "2026-11" }` – bill every subscribed customer |
| GET | `/v1/invoices`, `/v1/invoices/:id` | invoices |
| POST/GET | `/v1/webhooks` | webhook endpoints |

Webhook deliveries carry `x-meterflow-signature`: hex HMAC-SHA256 of the raw body.

## Checks

    npm run lint && npm run typecheck && npm test

This needs Postgres (`docker compose up -d postgres`).

- `npm run test:unit` runs without a database.
- `npm run test:integration` runs only the database-backed tests.
- `npm run test:tz` runs the whole suite under UTC, America/Los_Angeles, Asia/Kathmandu and Pacific/Kiritimati; CI runs the same command.

Integration tests run against throw-away databases (one per test or per test file), cloned from a migrated template, and the Postgres session time zone follows the process `TZ`.

## Your task

See `ЗАВДАННЯ.md`.
