# MeterFlow

A multi-tenant usage-based billing platform. Tenants send usage events through an API; MeterFlow
rates them against plans, generates monthly invoices and notifies tenants through signed webhooks.

## Layout

- `packages/billing-core` – money/rating, billing periods, proration, webhook signing (pure TypeScript)
- `apps/api` – NestJS API (`pg`, raw SQL): event ingestion, usage, invoices, webhooks
- `apps/web` – Next.js (App Router) dashboard

## Run

    docker compose up --build        # web :3000, api :3001, postgres :5432

or locally:

    npm install && npm run build:core
    DATABASE_URL=postgres://… SEED_DEMO=true npm run build -w @meterflow/api && npm start -w @meterflow/api
    npm run dev -w @meterflow/web

Demo API keys with `SEED_DEMO=true`: `mk_acme_demo` and `mk_globex_demo` (header `x-api-key`).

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

## Your task

See `ЗАВДАННЯ.md`.
