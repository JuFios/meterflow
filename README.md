# MeterFlow

A multi-tenant usage-based billing platform. Tenants send usage events through an API; MeterFlow
rates them against plans, generates monthly invoices and notifies tenants through signed webhooks.

Contents: [At a glance](#at-a-glance) · [Layout](#layout) · [Run](#run) ([Try it](#try-it), [Database migrations](#database-migrations)) · [API](#api) · [Performance](#performance) (EXPLAIN before/after, load test) · [Observability](#observability) · [Decisions](#decisions) (3.3.1–3.3.7, frontend, data access) · [Guarantees](#guarantees) · [Flow](#flow) · [Rounding policy](#rounding-policy) · [Time policy](#time-policy) · [Found issues](#found-issues) · [Minor fixes](#minor-fixes) · [Changed tests](#changed-tests) · [Dependencies](#dependencies) · [Not done / would do differently](#not-done--would-do-differently) · [Checks](#checks)

## At a glance

What was built on top of the starter:

- **Ingestion** (3.3.1): every event counts once per tenant and idempotency key, whatever the retries and the number of API instances (a unique constraint); a batch is answered event by event and its accepted events are stored in one transaction; whole days of usage are read from daily aggregates kept by a trigger.
- **Rating and periods** (3.3.2, 3.3.3): exact decimals on `BigInt`, whole cents per invoice line rounded half away from zero; UTC calendar months, half-open `[start, end)`, prorated by days.
- **Invoices** (3.3.4): at most one invoice per customer and month that is not void, for any number of parallel runs; draft → issued → void enforced by triggers; late usage billed on adjustment documents; a reconciliation re-rates a month from the raw events; from a tenant's first close on, the worker closes each month on its own.
- **Tenants and secrets** (3.3.5): tenant filters in code and row-level security in the database, each enough on its own; API keys stored as hashes; webhook secrets encrypted; no keys in request logs.
- **Webhooks** (3.3.6): messages written in the document's transaction, one delivery per endpoint, deliveries claimed under leases by any number of workers, retries with backoff, timestamped signatures, no internal destinations.
- **Scale and dashboard** (3.3.7, 3.3.9): measured on 5 million events; a Next.js dashboard for customers, usage, invoices, webhooks and API keys under a Content-Security-Policy.

Key numbers:

- **23 starter defects**, each reproduced by a test that failed before its fix ([Found issues](#found-issues)), plus 5 [minor fixes](#minor-fixes).
- **Usage of one customer for a month** on 5,000,000 events: 73,110 buffers and 144.7 ms on the starter schema, 16 buffers and 0.16 ms now, as the API's role ([Performance](#performance)).
- **Ingestion at 10,000 events per second**: the starter accepted 8,814 per second with p95 5,572 ms; now all 10,000 with p95 12.3 ms and p99 32.2 ms ([Load test](#load-test)).
- **30 versioned SQL migrations** ([Database migrations](#database-migrations)).

Where to look: [Found issues](#found-issues) · [Decisions](#decisions) (each opens with a short record) · [Guarantees](#guarantees) · [Flow](#flow) (transaction boundaries) · [Dependencies](#dependencies) · [Try it](#try-it) (the main path with curl).

## Layout

- `packages/billing-core` – money/rating, billing periods, proration, webhook signing (pure TypeScript)
- `apps/api` – NestJS API (`pg`, raw SQL): event ingestion, usage, invoices, webhooks
- `apps/web` – Next.js (App Router) dashboard: customers and usage, invoices, webhooks and deliveries, API keys

## Run

    docker compose up --build        # web :3000, api :3001, postgres :5432, two webhook workers

A one-shot `migrate` service applies the database migrations, gives the service roles their logins and inserts the demo data before the API and the workers start. The API serves HTTP and never sends webhooks; the `worker` service (`node apps/api/dist/worker`, same image, no HTTP) sends them, in two replicas that compete for the same deliveries – a delivery is held by one worker at a time through its lease (found issue 19). On SIGTERM a worker stops claiming and waits for the attempts in flight (at most `WEBHOOK_TIMEOUT_MS`); a delivery cut off anyway is sent again once its lease expires. The API connects as `meterflow_app` and the workers as `meterflow_worker`; neither can bypass row-level security, so every statement on tenant data runs in a transaction scoped to one tenant.

or locally:

    cp .env.example .env              # local defaults: Postgres from `docker compose up -d postgres`
    npm ci && npm run build:core
    npm run build -w @meterflow/api
    npm run migrate -w @meterflow/api
    npm start -w @meterflow/api
    npm run worker -w @meterflow/api   # sends webhooks; any number may run
    npm run dev -w @meterflow/web

Demo API keys with `SEED_DEMO=true` (header `x-api-key`), for local development only:

- Acme: `mf_acacacacacac0001_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`
- Globex: `mf_6b6b6b6b6b6b0002_fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210`

Dashboard: open http://localhost:3000 and paste a key into the bar at the top; it is kept for that browser tab only.

Configuration: copy `.env.example` to `.env`; `npm start`, `npm run worker`, `npm run migrate` and the tests read it, and variables already set in the environment take precedence. Web: `apps/web/.env.example`.

### Try it

On a fresh compose stack (`docker compose down -v` first if it ran before, so June 2026 is not billed yet), Acme's demo key and its demo customer (on the Starter plan since 2026-01-01) take one month through ingestion, usage and billing; ids in the sample output may differ:

```bash
KEY=mf_acacacacacac0001_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
CUSTOMER=00000000-0000-4000-8000-00000000a001

# 1. Send two events for June 2026; quantities are decimal strings
curl -s -X POST localhost:3001/v1/events -H "x-api-key: $KEY" -H 'content-type: application/json' -d '{"events": [
  {"idempotencyKey": "try-1", "customerId": "'$CUSTOMER'", "meter": "api_calls", "quantity": "150000", "occurredAt": "2026-06-15T12:00:00Z"},
  {"idempotencyKey": "try-2", "customerId": "'$CUSTOMER'", "meter": "storage_gb", "quantity": "12.5", "occurredAt": "2026-06-30T23:59:59Z"}]}'
# {"accepted":2,"duplicates":0,"conflicts":0,"rejected":0,"results":[...]}

# 2. Read June's usage, half-open [from, to)
curl -s "localhost:3001/v1/customers/$CUSTOMER/usage?from=2026-06-01T00:00:00Z&to=2026-07-01T00:00:00Z" -H "x-api-key: $KEY"
# {"api_calls":"150000","storage_gb":"12.5"}

# 3. Bill June; the month has ended, so its invoice is issued
curl -s -X POST localhost:3001/v1/invoices/run -H "x-api-key: $KEY" -H 'content-type: application/json' -d '{"month": "2026-06"}'
# {"month":"2026-06","invoiceIds":[3],"adjustmentIds":[],"results":[{...,"invoiceId":3,"status":"issued"}]}

# 4. Read the invoice
INVOICE=3   # the id from invoiceIds above
curl -s localhost:3001/v1/invoices/$INVOICE -H "x-api-key: $KEY"
# "total_cents":"16429": base fee 4900 + api_calls 11500 (100,000 free, then 50,000 × $0.0023)
#                        + storage_gb 29 (12.5 × $0.023 = 28.75 cents, rounded half away from zero)
```

Sending the same commands again answers `duplicate` for both events and `already_issued` for the run: nothing is stored or billed twice.

### Database migrations

Schema changes are numbered SQL files in `apps/api/migrations`, applied in order by a small runner that records the version and checksum of each file in `schema_migrations`. The runner refuses edited, missing or out-of-order files and serialises concurrent runs with an advisory lock. Migrations are forward-only and each file runs in one transaction, so a file must not contain its own `BEGIN`/`COMMIT` or statements that cannot run inside a transaction (such as `CREATE INDEX CONCURRENTLY`).

Times were measured on a laptop on the bench data (5 million events; 1 million webhook deliveries for 0025 and 0027; see [Performance](#performance)); an empty cell means none was measured.

| Migration | What it does | Locks / time on bench data | Compatibility notes |
|---|---|---|---|
| `0001_baseline.sql` | The starter schema. | | |
| `0002_exact_quantities.sql` | Rewrites `usage_events` to change the quantity type. | Postgres holds an exclusive lock on the table meanwhile, so event ingestion waits – about 21 s. | On a live system this would be done in steps (new column, backfill in batches, switch). |
| `0003_tenant_foreign_keys.sql` | Makes every reference stay within one tenant (found issue 10). | Checks the new foreign keys while holding locks that block event ingestion. | Refuses to run if existing rows already cross tenants. Stop the old API first. |
| `0004_api_keys.sql` | Moves API keys to a public id plus a hashed secret. | | Keys issued by the starter keep working as legacy keys (see [API keys](#api-keys)). Stop the old API first. |
| `0005_roles_and_row_level_security.sql` | Creates the service roles `meterflow_app` (API), `meterflow_worker` (webhook dispatcher) and `meterflow_auth` (owns the API key lookup), none of them a superuser or allowed to bypass row-level security, and makes every tenant table enforce row-level security on the transaction's `app.tenant_id` setting. | | |
| `0006_webhook_secrets.sql` | Moves webhook signing secrets into `webhook_secrets`, encrypted. | | Starter plaintext secrets wait in `webhook_endpoints.legacy_secret` until `npm run migrate` encrypts them (SQL cannot see the key). Stop the old API first. |
| `0007_unique_idempotency_keys.sql` | Makes idempotency keys unique per tenant (found issue 14). | Locks `usage_events` while it builds the unique index, about 22 s. | Refuses to run if events already share a key. On a large live table the index would be built `CONCURRENTLY` first and attached with `ADD CONSTRAINT … USING INDEX`. |
| `0008_meters.sql` | Adds a catalog of each tenant's meters, filled from the plans and from the meters of stored events; a trigger on `plans` keeps every plan's meters in it, and an event can only reference a catalogued meter (foreign key). | Locks `usage_events` while it builds the foreign key, about 3 s. | A plan with a meter key outside 1 to 64 characters stops it. |
| `0009_usage_daily.sql` | Adds daily usage aggregates (`usage_daily`, one row per customer, meter and UTC day), fills them from the stored events and keeps them up to date with a trigger on `usage_events` that runs in the inserting transaction. The trigger function runs as `meterflow_aggregates`, a role without login that can write only that table; the API can read the aggregates but not change them. | Locks `usage_events` against writes while it runs, about 5 s. | Inserts of an API still running wait and are then counted by the new trigger. |
| `0010_one_invoice_per_period.sql` | Makes an invoice unique per customer and billing period (found issue 17); a check keeps every period a UTC calendar month. | | Refuses to run if a customer already has two invoices for a period, or a period is not a UTC calendar month. |
| `0011_invoice_lifecycle.sql` | Enforces draft → issued → void in the database: only a draft and its lines change, an issued document can only be voided, nothing is deleted. | | The starter's `final` invoices become issued; it refuses to run if any invoice has another status. |
| `0012_subscription_history.sql` | At most one subscription per customer at any instant, each starting and ending at midnight UTC. | | Refuses to run if existing subscriptions break these rules. |
| `0013_late_periods.sql` | Marks the months of a customer in which an event arrived after that month's invoice was issued (`late_periods`). | | No backfill: late events stored before it are not marked; the reconciliation reports them. |
| `0014_adjustments.sql` | Adjustment documents for late usage (`kind`, `adjusts_invoice_id`, `seq`); existing invoices become regular. | | |
| `0015_webhook_deliveries.sql` | Gives every webhook message one delivery per endpoint of its tenant (found issue 18). | | Messages the starter had not marked delivered get deliveries for the endpoints that exist, and `outbox.delivered_at` is dropped. Stop the old API first. |
| `0016_delivery_leases.sql` | Adds the lease a dispatcher holds on a delivery while sending it (found issue 19). | | |
| `0017_delivery_attempts.sql` | Attempt limit, the `dead` status and the attempt log `webhook_attempts`. | | |
| `0018_webhook_secret_rotation.sql` | Secret rotation: the previous secret stays valid for a day. | | |
| `0019_drop_legacy_webhook_secrets.sql` | Drops `legacy_secret`. | | Right before it, while holding the migration lock, `npm run migrate` encrypts the plaintext secrets still there; without `WEBHOOK_SECRET_KEY` it stops before 0019 and keeps them, so a starter database migrated in one run never loses a secret. The migration itself refuses to run while the column holds a value, naming the query that lists those endpoints, so SQL applied some other way cannot drop secrets that were never encrypted either. |
| `0020_billing_closes.sql` | Records the months the worker has closed; the worker role may list tenant ids and close rows across tenants, nothing else of a tenant. | | |
| `0021_webhook_limits.sql` | The endpoint limit per tenant and the limit of valid secrets per endpoint, enforced by the database for every writer. | | Rows that already exceed a limit stay; only new writes are checked. Writers at `REPEATABLE READ` or `SERIALIZABLE` are refused. |
| `0022_usage_events_by_customer.sql` | Indexes events by customer and time (found issue 21). | Building it locks `usage_events` against writes, about 4 s. | |
| `0023_positive_quantities.sql` | Makes the database refuse an event or a daily aggregate whose quantity is not positive, whoever writes it. | Locks both tables for about 1.6 s. | Refuses to run if such rows exist, naming the query that lists them. |
| `0024_delivery_endpoint_queue.sql` | Orders each endpoint's pending deliveries by when they are due, for the dispatcher's claim. | | |
| `0025_dead_deliveries.sql` | Indexes the dead deliveries for the worker's outbox gauge. | Builds in about 0.1 s on a million deliveries and blocks writes to `webhook_deliveries` meanwhile. | |
| `0026_key_lookup_recent_use.sql` | Replaces the key lookup function so that it also says whether the key was used within the last minute. | | Keeps the old columns, so a running API keeps working. |
| `0027_webhook_endpoint_disable.sql` | Lets an endpoint be disabled for good: `disabled_at`, the `cancelled` delivery status, a fan-out trigger that skips disabled endpoints and a limit that counts only enabled ones. | Replacing the status check reads every delivery once under a lock that holds back dispatching and the fan-out meanwhile (0.33 s for 1,000,000 deliveries). | |
| `0028_customer_name_check.sql` | Holds the customer name rule of the API in the database. | Added `NOT VALID`, so the table is not read. | Names stored before it are kept. |
| `0029_invoice_lines_by_invoice.sql` | Indexes invoice lines by invoice (found issue 23). | Blocks writes to `invoice_lines` while the index is built; the table holds a few lines per invoice. | |
| `0030_drop_duplicate_delivery_index.sql` | Drops `webhook_deliveries_tenant_idx`, a descending copy of the unique `(tenant_id, id)` index. | Takes an exclusive lock on `webhook_deliveries` for the drop, after waiting for open transactions on it; reads no data. | The delivery log keeps its plan: a backward scan of the unique index. |

Stop the old API before `0003`, `0004`, `0006` and `0015`: they change tables the previous code writes.

**Owner and roles.** `npm run migrate` connects with `MIGRATION_DATABASE_URL`, the owner of the schema, which must be a superuser (the docker and CI user `meterflow` is): it creates roles and reads and rewrites every tenant's rows. A non-superuser owner would also need `BYPASSRLS`, `CREATEROLE` and admin rights on the service roles; that setup is not tested. `migrate` refuses to run, and the API and the dispatcher refuse to start, if a service role is a superuser, has `BYPASSRLS` or is a member of a role that does (it could switch to it with `SET ROLE`), because row-level security would silently not apply to it. Roles belong to the whole Postgres cluster, not to one database, so each environment needs its own cluster (the tests share one and set the role passwords from `DATABASE_URL` and `WORKER_DATABASE_URL`). After migrating it gives the roles named in `DATABASE_URL` and `WORKER_DATABASE_URL` their login passwords; it sends Postgres only a SCRAM-SHA-256 verifier, never the password itself, and skips a URL that uses the owner.

**Databases from the starter's start-up code.** A database created by the old start-up `CREATE TABLE IF NOT EXISTS` code is not adopted; recreate it (`docker compose down -v`, then up again).

## API

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/events` | ingest a batch of usage events; one result per event (`accepted`, `duplicate`, `conflict`, `rejected`) – see [Ingesting events](#ingesting-events) |
| GET | `/v1/customers`, POST `/v1/customers` | customers; a new customer's `name` is 1 to 200 characters without control characters, otherwise 400, and a check in the database refuses such a name from any writer (migration 0028). It is stored as written – HTML included – and the dashboard shows it as text (found issue 22) |
| GET | `/v1/customers/:id` | one customer (`id`, `name`) |
| GET | `/v1/customers/:id/usage?from&to` | usage totals per meter in `[from, to)`, as decimal strings (`{ "api_calls": "1500" }`); `from` and `to` are RFC 3339 instants with an offset and `from < to`, otherwise 400. Whole UTC days are read from the daily aggregates, the partial days at either end from the events |
| GET | `/v1/customers/:id/usage/daily?from&to` | usage per UTC day and meter for the dashboard's chart: `{ "days": [{ "day": "2026-11-01", "meter": "api_calls", "quantity": "1500" }] }`, sorted by day and meter, days without usage left out. `from` and `to` are dates `YYYY-MM-DD`, half-open `[from, to)`, at most 366 days apart, otherwise 400. Read from the daily aggregates only (their primary key `(tenant_id, customer_id, meter, day)` finds the customer's rows and checks the day range in each meter, then the rows are sorted) |
| GET | `/v1/plans` | the tenant's plans (`id`, `name`, `definition`) |
| GET | `/v1/customers/:id/subscriptions` | the customer's subscription history, oldest first (`id`, `planId`, `startedAt`, `endedAt`; periods are half-open `[startedAt, endedAt)`, `endedAt: null` is open-ended) |
| POST | `/v1/customers/:id/subscription` | `{ planId, effectiveAt }` – move the customer to `planId` from `effectiveAt` (200). `effectiveAt` is an RFC 3339 instant with an offset at exactly midnight UTC and more than 10 minutes ahead of the database clock, otherwise 400; an unknown plan → 400. The subscription covering `effectiveAt` ends there and the new one starts, keeping a scheduled end; without one a new open-ended subscription starts. The same plan, or a change already scheduled at or after `effectiveAt` → 409. Changes of one customer run one at a time, and the database refuses overlapping subscriptions |
| POST | `/v1/customers/:id/subscription/cancel` | `{ effectiveAt }` – end the subscription covering `effectiveAt` (same rules for `effectiveAt`); none, or a change scheduled at or after it → 409 |
| POST | `/v1/invoices/run` | `{ month: "2026-11" }` – bill every customer with a subscription in the month: a draft while the month runs, an issued invoice once it has ended, adjustments for late usage – see [Billing runs](#billing-runs) |
| POST | `/v1/invoices/:id/void` | void an issued invoice together with its adjustments (200, `{ id, status, voidedAdjustmentIds }`); its month can then be billed again in full by the next run. A draft, a void invoice or an adjustment on its own → 409, another tenant's or a missing one → 404. Writes an `invoice.voided` webhook message listing `voidedAdjustmentIds` in the same transaction |
| GET | `/v1/invoices`, `/v1/invoices/:id` | invoices and adjustments, newest first, pages with `before` (the last id seen) and `limit` (1–200, default 200); each with `kind` (`regular`, `adjustment`), `adjusts_invoice_id`, `seq`, `status` (`draft`, `issued`, `void`), `issued_at`, `voided_at`; a regular invoice also lists its `adjustments`; one invoice also has its lines (`kind` – `base`, `usage`, … –, `meter`, `plan_id`, the span they cover, `quantity`, `amount_cents`); amounts are integer cents and quantities decimal strings |
| GET | `/v1/reconciliation?month=YYYY-MM` | for an ended month (otherwise 400), proves that the issued documents equal the rating of every accepted event: per customer a `fees` row and a `usage` row per plan segment and meter, each with expected (rated from the raw events) and invoiced quantity and cents and a `status` – `matched`, `pending_adjustment` (a usage row with a late event the next run will bill; fees are never adjusted), `not_invoiced` (no issued invoice yet) or `discrepancy`; accepted usage no line can bill is a `discrepancy` row with `planId: null`. `aggregates` compares the daily aggregates with the raw events. `ok` is true only when everything matches. Read in one read-only snapshot |
| POST | `/v1/webhooks` | `{ url }` – add an endpoint: an `https` URL without credentials to a public address (found issue 20); the response carries its signing secret, generated by the server and shown only this once. A tenant may have at most 20 enabled endpoints (409 beyond; enforced by the database) |
| GET | `/v1/webhooks` | the tenant's endpoints, oldest first (`id`, `url`, `disabled_at`), never their secrets |
| POST | `/v1/webhooks/:id/rotate-secret` | a new signing secret for the endpoint, shown only this once; the previous one stays valid for 24 hours; 409 for a disabled endpoint |
| POST | `/v1/webhooks/:id/disable` | disables the endpoint for good (200, `{ id, disabledAt, cancelledDeliveries }`): it gets no new messages, its pending deliveries become `cancelled`, its secrets expire, and it no longer counts toward the limit of 20; it stays listed with its deliveries. Disabling it again answers the same `disabledAt` and 0 |
| GET | `/v1/webhooks/deliveries` | the tenant's webhook deliveries, newest first: `status` (`pending`, `succeeded`, `dead`, `cancelled`), `attempts`, `nextAttemptAt`, `lastError`, `httpStatus`; filters `status`, `endpointId`; pages with `before` (the last id seen) and `limit` (1–100, default 50) |
| GET | `/v1/webhooks/deliveries/:id/attempts` | every attempt of a delivery, oldest first: `startedAt`, `durationMs`, `httpStatus`, `error` |
| POST | `/v1/webhooks/deliveries/:id/retry` | sends a dead delivery again with a fresh budget of 15 attempts; 409 if it is not dead or its endpoint is disabled |
| POST | `/v1/api-keys` | `{ name? }` – issue a new API key; the response is the only time the full key is shown |
| GET | `/v1/api-keys` | the tenant's keys (id, prefix, name, created, last used, revoked), never their secrets |
| POST | `/v1/api-keys/:id/revoke` | revoke a key at once; revoking the tenant's last active key is refused with 409 |

A resource of another tenant is answered exactly like one that does not exist: `404` with the same body, also for malformed ids.

Each tenant has two rate limits, per API instance: events per second on `POST /v1/events` (`INGEST_RATE_PER_SECOND`, burst `INGEST_BURST`, defaults 2000 and 10000) and requests per second on every `/v1` route (`TENANT_RATE_PER_SECOND`, burst `TENANT_BURST`, defaults 50 and 100). Over a limit the request is refused with `429` and a `Retry-After` header, and nothing is processed. With several API instances the effective limits multiply by their number.

### Ingesting events

`POST /v1/events` takes `{ events: [{ idempotencyKey, customerId, meter, quantity, occurredAt }] }`.

- `quantity` is a decimal string with at most 14 integer and 6 fractional digits (`"1.5"`), stored exactly as written. A JSON number is rejected (`invalid_quantity`): it is turned into a double while the request is parsed, before the server sees it, so the digits the client sent cannot be checked (`12345678901234.000001` arrives as `12345678901234`).
- `occurredAt` is an RFC 3339 date-time with an explicit offset (`2026-11-30T23:30:00Z`); without one the event is rejected.
- An event is accepted only if it can be billed: its customer belongs to the tenant, has a subscription active at `occurredAt` and that subscription's plan prices the meter; `occurredAt` may be at most 5 minutes in the future (database clock) and may be any time in the past.
- The batch is applied in one transaction; the answer (200) has one result per event in input order – `accepted`, `duplicate` (the key is already stored with an equal event), `conflict` (the key is already stored with a different event, which is kept), or `rejected` with a `reason` – and the counters `accepted`, `duplicates`, `conflicts`, `rejected`.
- At most 1000 events and 1 MB per request (400 and 413 otherwise, nothing processed); every other route keeps a 100 kB body limit.

Reasons an event is rejected (the result also carries a readable `message`):

| `reason` | The event |
|---|---|
| `invalid_event` | is not a JSON object |
| `invalid_idempotency_key` | has no `idempotencyKey` of 1 to 128 UTF-16 code units of valid Unicode (no NUL, no unpaired surrogate) |
| `invalid_customer_id` | has a `customerId` that is not a UUID |
| `invalid_meter` | has no `meter` of 1 to 64 UTF-16 code units of valid Unicode (no NUL, no unpaired surrogate) |
| `invalid_quantity` | has a `quantity` that is not a decimal string, is not positive or does not fit the limits above |
| `invalid_occurred_at` | has an `occurredAt` that is not an RFC 3339 date-time with an offset |
| `unknown_customer` | names a customer the tenant does not have |
| `occurred_at_in_future` | happened more than 5 minutes after the database clock |
| `no_active_subscription` | happened when the customer had no active subscription |
| `meter_not_in_plan` | records a meter the plan of that subscription does not price |

A key that is already stored is not checked again: the event is compared with the stored one and answered `duplicate` or `conflict`, even if its plan or subscription has changed since. For a new key the checks run in this order and the first that fails decides the reason. A rejected event is not stored, so it can be sent again, corrected, under the same key.

### Billing runs

`POST /v1/invoices/run` takes `{ month: "2026-11" }` (`YYYY-MM`, month 01–12, from `0001-01` to `9999-11`, otherwise 400) and bills every customer with a subscription in the month, at most one invoice per customer and month.

- **Segments:** each subscription segment of the month is billed by its own plan: a segment from the 1st gets the base fee and a credit for the days after it ends, a later one is charged for its own days (`fee × days / days in that month`, rounded half away from zero), and usage is priced by the plan of the segment it falls in.
- **Drafts and issuing:** a month that has not ended (database clock) gets a **draft** that every run rebuilds from the usage so far; once the month has ended the run **issues** it, and an issued invoice is never changed again – a later run reports it as `already_issued`. A month that has not started is refused with 400.
- **Answer:** it lists per customer what happened: `{ month, invoiceIds, adjustmentIds, results: [{ customerId, invoiceId, status: draft | issued | already_issued }] }`.
- **Webhooks:** issuing writes an `invoice.issued` webhook message (`invoiceId`, `kind`, `customerId`, `periodStart`, `totalCents` as integer cents in a decimal string, `"4901"`) in the same transaction; drafts announce nothing.
- **Late usage:** usage that arrives for a month after its invoice was issued marks that month; the next run (of that month or a later one) turns each mark into an **adjustment**: a separate issued document (`kind: adjustment`, `adjusts_invoice_id`, `seq`) whose lines hold, per usage line, the difference between what the month's full usage costs now and what was already billed – it may be 0 cents (late usage inside a free tier) or negative (a volume price falling). Its id is listed in `adjustmentIds`, and it writes an `adjustment.issued` webhook message (`adjustsInvoiceId` added).

### Webhook messages

A webhook is a POST with the body `{"id": "<webhook id>", "type": "invoice.issued", "createdAt": "<ISO time>", "data": {…}}` and the headers `x-meterflow-webhook-id` (the same id, identical on every retry and every endpoint – receivers use it to skip a message they already processed) and `x-meterflow-signature: t=<unix seconds>,v1=<hex>[,v1=<hex>]`. Each `v1` is the HMAC-SHA256 of `<t>.<raw body>` with one of the endpoint's valid secrets; there are two during a rotation. Every attempt is signed afresh with the time of that attempt. A receiver verifies with `verifyWebhook` from `billing-core`: it accepts a signature only within 5 minutes of its own clock, so a captured request cannot be replayed later, and compares in constant time. **This replaces the starter's header, a hex HMAC of the body alone with no timestamp, under the same name: receivers built for the starter must switch to the new check.** `sign` and `verify` stay in `billing-core`, marked deprecated.

A receiver verifies the raw body, as received, before parsing it:

```ts
import { verifyWebhook } from '@meterflow/billing-core';

const check = verifyWebhook(
  req.headers['x-meterflow-signature'],
  rawBody,
  [process.env.METERFLOW_WEBHOOK_SECRET], // during a rotation, the new secret and the previous one
  Math.floor(Date.now() / 1000), // accepted within 300 seconds of the signature's timestamp
);
if (!check.ok) return res.status(400).end(); // check.reason: malformed, outside_tolerance or no_match
if (alreadyProcessed(req.headers['x-meterflow-webhook-id'])) return res.status(200).end();
```

### Webhook secrets

The server generates each endpoint's signing secret (`whsec_` + 32 random bytes, base64url) and returns it once, in the response that creates the endpoint; a client-chosen secret is refused. Secrets are stored encrypted with AES-256-GCM under `WEBHOOK_SECRET_KEY` (base64 of 32 bytes, `openssl rand -base64 32`), with a fresh nonce per secret and the tenant and endpoint id as associated data, so a ciphertext copied to another row does not decrypt. The API refuses to start without a valid key. Only the webhook dispatcher reads secrets, inside a transaction scoped to the message's tenant; the API role can write them but not read them. Secrets created by the starter were exposed by found issue 12: `npm run migrate` encrypts them and then drops their plaintext column, but they should be rotated. `POST /v1/webhooks/:id/rotate-secret` gives an endpoint a new secret, returned once; the previous one stays valid for 24 hours, so a receiver can switch without missing a delivery, and any older secret expires at once – at most two are valid. Rotations of one endpoint wait for each other, so two at once still leave one current secret. An endpoint whose secret does not decrypt or is empty gets no request at all (the attempt is logged as `secret_unavailable`) rather than an unsigned one.

### API keys

A key looks like `mf_<id>_<secret>`: the id is 16 hex characters and public (it names the key in lists and in revoke requests), the secret is 64 hex characters (256 random bits). The database stores the id and the SHA-256 of the secret, never the secret itself, and the server compares hashes in constant time. A revoked key stops working on its next request. To rotate a key, issue a new one, switch clients to it, then revoke the old one. `last_used_at` is updated at most once a minute per key: the lookup says whether the key was used within the last minute, and then authentication opens no transaction at all, so a request costs one read for its key.

Keys issued by the starter (any key not starting with `mf_`) keep working after `0004`: they are listed as `legacy` keys and can be revoked. Such keys are accepted up to 256 characters; a starter key that is longer, or that itself starts with `mf_`, is no longer accepted and must be replaced by a new key. Their length and randomness are unknown, so a hash of them is only as strong as the key itself, and a legacy key's listed id is derived from that hash – rotate them to `mf_` keys. A database first seeded by the starter still accepts its published demo keys `mk_acme_demo` and `mk_globex_demo` as legacy keys; revoke them there.

## Performance

### Baseline (starter schema)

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

### After (schema 28)

The same 5,000,000 events (the same seed, on a fresh database migrated to the current schema), plus 1,000,000 webhook deliveries (two endpoints per demo tenant; 95% succeeded, 4% dead, 1% pending a month ahead). Every statement runs as the role the code runs it as – `meterflow_app` with the tenant set, `meterflow_worker` for the claim – because row-level security applies to those roles and not to the owner, and it changes plans (below). Statements that write run in a transaction that is rolled back. Each statement was run once, in the second of two runs of the file. Raw output: [`bench/results/explain-after.txt`](bench/results/explain-after.txt), captured at migration 0028: migration 0030 has since dropped `webhook_deliveries_tenant_idx` from its list of sizes, a copy no measured statement used.

    npm run migrate                 # or the compose migrate service
    npm run bench:seed:webhooks     # 1M deliveries; refuses to run twice
    npm run bench:explain:current   # EXPLAIN (ANALYZE, BUFFERS) of the current hot statements

| Query | Before (starter) | After | Plan after |
|---|---|---|---|
| Usage of one customer for a month (`GET …/usage`, and each segment of the billing run) | 73,110 buffers, 144.7 ms | 16 buffers, 0.16 ms | Index Scan on `usage_daily_pkey`, 30 daily rows; the two edges are empty ranges of `usage_events_customer_time_idx` |
| The same, with the edges written as conditions that fold to false (the earlier statement, Q1a) | – | 5 buffers, 38.1 ms, of which 17.8 ms JIT compilation | Gather with 2 parallel workers over a Parallel Seq Scan of `usage_events` that never runs (see below) |
| Daily usage of one customer for a month (`GET …/usage/daily`, the dashboard's chart) | – (no such query) | 5 buffers, 0.27 ms | Index Scan on `usage_daily_pkey` for the customer, the day range checked in the index, 30 rows sorted |
| Usage for a range with partial days (from 12:00 on one day to 06:00 on another) | same full scan | 34 buffers, 0.39 ms | `usage_daily` for the whole days, `usage_events_customer_time_idx` for the two partial ones (found issue 21) |
| Idempotency check of an existing key | 5 buffers, 0.011 ms | 5 buffers, 0.07 ms | Index Only Scan on the unique `(tenant_id, idempotency_key)` |
| Insert of a 100-event batch with its aggregate update | – (one statement per event) | 1,703 buffers, 7.2 ms | one `INSERT … SELECT unnest`, one statement-level trigger update per batch |
| Reconciliation, first scan: raw usage of one tenant for a month, per subscription | – (no reconciliation) | 71,593 buffers, 303 ms | Parallel Seq Scan of `usage_events` (see the limits in 3.3.7) |
| Reconciliation, second scan: daily aggregates against the raw events of the month | – | 73,628 buffers, 368 ms | the same scan, joined with 30 days of `usage_daily`; the whole report (`GET /v1/reconciliation`, both scans in one snapshot) answered in 0.63–1.23 s over four requests |
| Webhook claim of 20, nothing due | – | 546 buffers, 1.4 ms (median of 20 runs in one session: 210 buffers, 0.1 ms; below) | loose scan over `webhook_deliveries_endpoint_queue_idx`, one probe per endpoint |
| Webhook claim of 20 with 10,000 due | – (the starter read every undelivered message) | 1,188 buffers, 2.4 ms (median of 20 runs in one session: about 1,300 buffers, 0.9 ms; below) | the same, the candidates (at most 5 per endpoint, and no more than the claim's size) sorted by tenant and endpoint load, 20 rows locked with `SKIP LOCKED` |
| Delivery log of a tenant, dead only, first page | – | 249 buffers, 0.5 ms | Index Scan on `webhook_deliveries_status_idx` |
| Worker outbox gauges (pending, dead, dispatch lag) | – | 250 buffers, 7.5 ms (the whole row, and the 28,000 pages and about 100 ms without migration 0025, measured when that migration was added; not part of the file) | partial indexes of pending and dead deliveries |

The two claim rows were measured again on schema 28 (12.7M events, 1M deliveries) after the claim began to give free slots to the least busy tenant (3.3.6) and to run without JIT: medians of 20 runs in one transaction, each rolled back to a savepoint. The planner's estimates for a table of 1M deliveries pass `jit_above_cost`, so with JIT on Postgres compiled the plan on every claim: 15.1 ms with nothing due and 16.8 ms with 10,000 due for the claim in the order deliveries fell due, 20.8 and 22.6 ms for the claim by tenant load, against 0.1 and 0.9 ms to run either of them, with the same buffers. The claim therefore turns JIT off in its own transaction (`CLAIM_LOCK_SQL`), and a test checks the setting under which deliveries are leased. The plan by tenant load is the earlier one plus a count of the leased index per tenant and a sort and window over the candidates. With 500 endpoints (25 tenants × 20, 20,000 deliveries due, 40 in flight, on a scratch database, below the JIT threshold) it took 3.7 ms in the order deliveries fell due and 6.9 ms by tenant load over 2,460 candidates, and 5.1 and 5.0 ms with nothing due. The Q6 and Q6b rows above come from one run of each statement; the medians come from 20 runs each in one session.

**Plans as the owner are not the API's plans.** Earlier versions of this table ran every statement as the schema owner, a superuser to whom row-level security does not apply, and that hid a cost in the month's usage. Its raw-event edges were written as conditions that Postgres folds to false while planning. For the owner such a branch drops out of the plan; for `meterflow_app` the policy's filter stays behind, so Postgres plans a scan of the whole table under a false filter (Q1a). The scan never runs, but its estimate (119,306 on 5M events, above `jit_above_cost`) starts two parallel workers and a JIT compilation on every call: Q1a executes in 38.1 ms, the current statement (Q1) in 0.16 ms. Timed from a client as `meterflow_app`, round trip included, over the months of 100 customers (median, two rounds): 22.2–22.5 ms before, 0.54–0.61 ms now. The edges are now two time ranges (3.3.1). The billing run reads usage once per subscription segment, so it paid that cost per customer, and so did the worker's month close, which runs the same code. On this database, with the workers stopped:

| Through the API | Before | After |
|---|---|---|
| `POST /v1/invoices/run` issuing a month for 501 customers (September before, November after; both 30 days of the uniform seed) | 13.7 s | 1.45 s (500 issued, 1 already issued) |
| The same run again, every invoice already issued (three runs) | 11.7–11.9 s | 0.54–0.57 s |
| `GET …/usage` of one customer for a month (median of ten requests) | 29.1 ms | 5.0 ms |

### Load test

`npm run bench:load` starts the API with per-tenant limits raised (so the test measures ingestion, not the rate limiter) and runs [k6](bench/load/ingest.js) for 60 s at a fixed arrival rate of 100-event batches, alternating between the two tenants over 500 customers each, with timestamps in the current month; 5% of the batches are sent a second time as client retries. Every event must come back `accepted`, or `duplicate` for a retry, or the run fails. `npm run bench:load:hot` sends every event to one customer, meter and day, so every batch updates the same aggregate row. The starter was run with the same script on its own database with the same 5M events (its API needs numeric quantities and answers 201). All runs on one Apple M1 laptop, Docker Desktop with 8 CPUs and 8 GB, Postgres with the default configuration, k6 on the same machine; the database grew from 5M to about 8M events over the runs. Summaries: [`bench/results/load-ingest-*.json`](bench/results).

| Run | Events/s offered | Accepted events/s | p50 | p95 | p99 | Failed requests |
|---|---|---|---|---|---|---|
| Starter, 50 batches/s | 5,000 | 4,998 | 36.8 ms | 89.1 ms | 382.5 ms | 0 |
| Starter, 100 batches/s | 10,000 | 8,814 (608 batches could not even be sent) | 2,882 ms | 5,572 ms | 6,376 ms | 0 |
| Current, 50 batches/s | 5,000 | 5,000 | 10.1 ms | 19.9 ms | 146.7 ms | 0 |
| Current, 100 batches/s | 10,000 | 10,000 | 8.5 ms | 12.3 ms | 32.2 ms | 0 |
| Current, 200 batches/s | 20,000 | 19,998 | 11.8 ms | 423.2 ms | 694.0 ms | 0 |
| Current, one hot row, 50 batches/s | 5,000 | 5,001 | 9.4 ms | 11.2 ms | 15.0 ms | 0 |
| Current, one hot row, 100 batches/s | 10,000 | 10,000 | 7.7 ms | 10.7 ms | 19.2 ms | 0 |
| Current, one hot row, 200 batches/s | 20,000 | 19,998 | 8.3 ms | 136.1 ms | 447.7 ms | 0 |

The starter saturates between 50 and 100 batches per second: it checks and inserts each event with two statements outside a transaction. The current API keeps p95 between 12 and 20 ms (p99 up to 147 ms) up to 10,000 events per second and starts queueing at 20,000. Where the 200-batch tail comes from was measured on a rerun (10.4M events at the start; `pg_stat_activity` of the API's sessions sampled every 250 ms, Postgres statistics read before and after): p50 9.6 ms, p95 496 ms, p99 894 ms. Of 468 sampled waits, 337 were row locks (313 `Lock:transactionid`, 24 `Lock:tuple`): a batch updates the daily aggregate rows of its 100 customers, which it shares with the other batches in flight (a tenant's 500 customers over at most two days), so it waits for those batches to commit; most of the rest was the commit's WAL flush (`IO:WALSync`, `LWLock:WALWrite`). The run also filled the default 1 GB of WAL twice, forcing two checkpoints, and with 128 MB of shared buffers the backends wrote 97,655 buffers out themselves. The same run with `shared_buffers = 1GB` and `max_wal_size = 4GB` had no checkpoint and no backend write; p50 stayed at 9.7 ms, p95 fell to 287 ms and p99 to 546 ms, and row locks were still the main wait (280 of 357). So the tail is the queue on shared aggregate rows, made longer by checkpoints and buffer pressure of the default configuration. The hot row is faster at 200 batches per second because its batches touch one aggregate row each and wait for at most one commit, while a spread batch locks up to 100 rows in key order and can wait behind several. Options not taken: aggregating outside the ingest transaction (an outbox of deltas folded in by the worker) would remove the wait but make the aggregates trail the events, which the invoice and the reconciliation rely on; a larger Postgres configuration is a deployment setting, so the numbers above are for the default one. After the runs, the daily aggregates of the month matched the sums of the 4.2M events the test stored exactly (2,000 customer–meter–day groups, no difference). The single failed request of a 10-second warm-up right after the API started did not recur in any run and never reached the API; it is not in these numbers.

## Observability

### Logs

The API and the worker write one JSON object per line: `time`, `level`, `context` (the component), `msg`, then fields of the line. Errors and fatal lines go to stderr, the rest to stdout. Every line written while the API handles a request carries its `requestId`, and its `tenantId` once the API key is accepted, also lines written by Nest itself, such as an unhandled error (an `error` line with its stack; the client gets 500); worker lines about a delivery or a month close carry the tenant. The request log is the first middleware, so it also writes a line for requests refused before the API reads them, and a client that disconnects first is logged with `aborted: true` and `status: null`. A body the parser refuses is the client's error and is logged only by its request line, with `requestId` and `status`, never as an error with a stack: a body over the limit (413; 1 MB on `POST /v1/events`, 100 kB elsewhere), an unknown `content-encoding` (415), a body that does not inflate (400), malformed JSON (400) or a body the client stopped sending (`aborted: true`). The answer is Nest's usual error body, such as `{"statusCode":413,"message":"request entity too large"}`; malformed JSON gets `{"message":"<parser message>","error":"Bad Request","statusCode":400}`. Successful `GET /health` and `GET /ready` are not logged, so probes do not bury tenant traffic; a failed probe is. A request line holds `method`, `path` (no query string), `route` (the matched pattern, `/v1/invoices/:id`, so lines group by endpoint; `null` when no route matched), `status`, `durationMs`, `aborted`, `requestId` and `tenantId`. As a second line of defence, the logger replaces anything shaped like an API key or a webhook secret with `[redacted]` wherever it appears in a line.

### Health, readiness and metrics

- `GET /health` says the process is up; it does not touch the database.
- `GET /ready` answers `{"status":"ready"}` when the database answers a `SELECT 1` within 1 s and the API is not shutting down, and 503 `{"status":"not_ready"}` otherwise. The 1 s includes waiting for a free connection of the API's pool, so an instance whose 20 connections stay busy for longer also reports not ready. Shutdown sets the flag first, but the HTTP server closes right after it, without a drain period: a load balancer learns of the shutdown from refused connections, not from this endpoint (a drain delay is not built).
- `GET /metrics` returns the Prometheus text format. The API serves it on `API_METRICS_PORT` (default 9465; 0 turns the server off; any other path answers 404), a server of its own and not the public API port, so exposing the API does not expose platform-wide counts. It needs no API key and is meant to be scraped from the internal network only; compose publishes it on 127.0.0.1 only. A port that cannot be bound stops the API at start. It carries no tenant ids, customer ids, paths with ids or keys: every label has a small fixed set of values, and requests are grouped by the matched route pattern.

`/health` and `/ready` are not behind the API key guard or the tenant rate limit. `/metrics` needs no key because it is not on the public port. `/ready` and the API key lookup both query the database before any key is checked, so a flood of unauthenticated requests competes with tenants for the API's connections; rate limiting such traffic belongs at the ingress (load balancer or proxy), which this repository does not include.

| Metric | Labels | Meaning |
| --- | --- | --- |
| `meterflow_events_total` | `result` (`accepted`, `duplicate`, `conflict`, `rejected`) | Events of ingested batches, by result. |
| `meterflow_events_rejected_total` | `reason` (the reason codes of a rejected event) | Rejected events by reason. |
| `meterflow_event_batches_refused_total` | `reason` (`invalid_request`, `body_too_large`, `rate_limited`) | Whole `POST /v1/events` requests refused with 400, 413 or 429. |
| `meterflow_ingest_duration_seconds` | none | Histogram of the time to ingest a batch that reached the ingestion code. |
| `meterflow_http_request_duration_seconds` | `method`, `route`, `status_class` | Histogram of finished requests; `route` is `unmatched` when no route matched. |
| `meterflow_billing_run_duration_seconds` | `trigger` (`api`, `month_close`), `outcome` (`ok`, `error`) | Histogram of the time of a billing run for one tenant and month. |
| `meterflow_billing_documents_total` | `kind` (`invoice`, `adjustment`) | Documents a run issued; a draft of a month not yet ended, recomputed by every run, and an invoice found already issued are not counted. |
| `meterflow_api_*` | | The default process metrics (CPU, memory, event loop lag, garbage collection). |

### Worker metrics

The worker serves `GET /metrics` with the same server as the API, on `WORKER_METRICS_PORT` (default 9464; 0 turns the server off; any other path answers 404). Compose does not publish the port, because the two replicas would collide on it: a scraper on the compose network reaches each replica. Like the API's, it is meant for the internal network only. A port that cannot be bound stops the worker at start, before it sends a webhook or closes a month: both start only once every part of the worker is up.

| Metric | Labels | Meaning |
| --- | --- | --- |
| `meterflow_webhook_deliveries_total` | `outcome` (`succeeded`, `dead`, `cancelled`) | Deliveries that reached a final state on this worker: a 2xx recorded, the last allowed attempt failing, a delivery whose worker died during its last attempt made dead by the sweep, or a delivery of a disabled endpoint cancelled without sending. |
| `meterflow_webhook_attempts_total` | `result` (`ok`, or a failure code: `http_status`, `timeout`, `connection_failed`, `dns_failed`, `forbidden_destination`, `invalid_response`, `secret_unavailable`) | Attempts made, by result. |
| `meterflow_webhook_attempt_duration_seconds` | none | Histogram of the time of an attempt. |
| `meterflow_outbox_depth` | `status` (`pending`, `dead`) | Deliveries waiting to be sent, and deliveries given up on, across all tenants. Dead deliveries are kept until retried – those of a disabled endpoint for good – so an alert watches the increase of `dead`, not its level. |
| `meterflow_webhook_dispatch_lag_seconds` | none | How long the earliest due delivery that no worker is sending has waited; 0 when there is none. A delivery waiting for its backoff, or one being sent, is not lag. Free slots go to the least busy tenant first (3.3.6), so the lag can grow for one tenant whose deliveries hold many slots while other tenants are served at once. |
| `meterflow_worker_gauge_errors_total` | none | Scrapes where reading the two gauges above failed. |
| `meterflow_worker_*` | | The default process metrics of the worker (CPU, memory, event loop lag, garbage collection). |
| `meterflow_billing_*` | as above | The billing metrics of the month close, with `trigger="month_close"`. |

The two gauges are read from the database on every scrape, in one statement behind a 2 s statement timeout; both counts read partial indexes (pending and dead deliveries only, migration `0025`). If the read fails or times out, the scrape still succeeds, the gauges keep their previous values and `meterflow_worker_gauge_errors_total` goes up.

## Decisions

Each decision opens with a short record – options considered, what was chosen, why, and the limits that remain – followed by the details.

### Event ingestion (task 3.3.1)

> **Options:** check-then-insert (the starter), `SERIALIZABLE` with retries, an advisory lock per key or a unique constraint; for batches all-or-nothing, a transaction per event or partial acceptance; for aggregates raw sums per query, a rollup job, an upsert in code or a trigger.\
> **Chosen:** `UNIQUE (tenant_id, idempotency_key)` with `ON CONFLICT DO NOTHING`; partial acceptance of a batch in one transaction; daily aggregates kept by a statement-level trigger in the inserting transaction.\
> **Why:** the database decides for every writer and any number of API instances; one bad event does not block a producer's stream; events and aggregates commit or roll back together.\
> **Limits:** idempotency keys never expire; rate limits are per API instance; concurrent batches for one customer, meter and day queue on one aggregate row (the ingestion tail).

- **Options considered for "every event counts exactly once":** check-then-insert (the starter; concurrent requests all pass the check, found issue 14); a transaction at `SERIALIZABLE` with retries; an advisory lock per key; a unique constraint with `INSERT … ON CONFLICT DO NOTHING`.
- **Chosen:** `UNIQUE (tenant_id, idempotency_key)` and `ON CONFLICT DO NOTHING`. The database decides, whatever the code or the number of API instances: of any number of racing inserts of one key exactly one stores the row, the others wait for it to commit and store nothing. An advisory lock protects only writers that take it; `SERIALIZABLE` turns races into errors the client has to retry. Whether a repeated key is a retry or a different event is decided in SQL against the stored row (numbers and instants compared as values, not as text): an equal event is a `duplicate`, a different one a `conflict`, and the stored event is kept in both cases. A response lost after the commit is therefore harmless: the retry gets `duplicate`.
- **Batches:** options were all-or-nothing, a transaction per event (the starter, found issue 15) and partial acceptance in one transaction. Chosen: partial acceptance. Every event gets its own result in input order; the accepted ones are inserted by one statement in one transaction, so a failure (a lost connection, a crash) stores none of them and the whole batch can be retried. All-or-nothing would let one bad event block a producer's whole stream, and some reasons (no subscription yet) are not the producer's to fix. Events are inserted in key order, so concurrent batches that share keys lock them in the same order and cannot deadlock.
- **Which events are accepted:** only events that can be billed – a known customer, a subscription active at `occurredAt`, a meter its plan prices, and `occurredAt` at most 5 minutes ahead of the database clock (clock skew of producers). An event that no invoice can ever contain would otherwise sit in the table unnoticed while the producer believes it was counted. The checks are one SQL statement in the insert transaction, against the database clock, and a meter catalog with a foreign key makes an unknown meter impossible to store. They apply only to keys not stored yet: a retry of a stored event is always answered against the stored event, so a later change of plan or subscription cannot make a stored event look rejected.
- **Late and out-of-order events:** any past `occurredAt` is accepted, in any order. The event is counted in the UTC day and month it happened in, not the one it arrived in, and usage queries see it as soon as it commits. An event that arrives after its month was invoiced is accepted the same way, marks that month in the same transaction, and the next billing run bills it on an adjustment of the issued invoice (task 3.3.4).
- **Aggregates – options considered:** summing raw events on every query (the starter; cost grows with the number of events); a background rollup job (lags behind, and must itself be idempotent or a crash counts a batch twice); an upsert in application code (any other writer – the seeds, a migration, a future endpoint – leaves the aggregates stale); a trigger in the database.
- **Chosen:** a statement-level trigger on `usage_events` adds every inserted event to `usage_daily` (one row per tenant, customer, meter and UTC day) in the inserting transaction, so events and aggregates commit or roll back together and no code path can skip it. The trigger reads the statement's transition table – only the rows actually inserted, so duplicates are not counted – and upserts one row per day in primary key order (without that order the concurrent test deadlocks). It runs as `meterflow_aggregates`, the only role that can write the aggregates. A usage query reads whole UTC days from the aggregates and only the partial days at either end from raw events; a property test checks it against raw sums for random events and ranges, including midnights, microseconds next to them and offsets. The partial days are two time ranges of the customer's events, read through the index by customer and time (found issue 21). Their bounds depend only on the query parameters, so Postgres computes them while planning; the edges of a month, midnight to midnight, are empty ranges the index answers without reading an event. They are ranges and not conditions that fold to false on purpose: under row-level security such a condition leaves the policy's filter behind, and Postgres plans (without running) a scan of the whole table, whose estimate alone starts parallel workers and JIT compilation on every call (see Performance). On the 5-million-event bench data a customer's month takes under 1 ms instead of about 165 ms for the raw sum (warm cache). The trigger's cost on writes: the bench seed, 5 million events in one statement, takes about 84 s with it and 76 s without it.
- **Limits:** idempotency keys never expire, so the table of keys grows with the events; a retention window would make a retry after it count again. Rate limits are kept per API instance; a shared limit needs a shared store. Events for one customer, meter and day update one aggregate row, so concurrent batches for it queue on that row's lock for the rest of their transactions; under load this is the main cause of the ingestion tail (see Load test). Partitioning `usage_events` by time would put the partition key into the unique key and so change what "the same key" means; it is not done (see task 3.3.7). Migrations `0007`–`0009` lock `usage_events` while they build the unique index, the foreign key and the aggregates; on the 5-million-event bench data they took about 22 s, 3 s and 5 s. On a large live table the index would be built `CONCURRENTLY` first and attached with `ADD CONSTRAINT … USING INDEX`.

### Exact rating (task 3.3.2)

> **Options:** JavaScript numbers, a decimal library, integers scaled to a fixed number of decimals, or arbitrary-scale decimals on `BigInt`; rounding per unit, per line or per invoice.\
> **Chosen:** `BigInt` decimals with decimal strings at every boundary and `numeric` in Postgres; rounding once per invoice line, half away from zero.\
> **Why:** floats cannot represent most decimal prices; a fixed scale would cap sub-cent prices; per-line rounding keeps every line in whole cents and makes the total the sum of the lines.\
> **Limits:** 30 integer and 18 fractional digits; event quantities fit `numeric(20,6)` and are accepted only as decimal strings.

- **Options considered for arithmetic:** JavaScript numbers with careful rounding; a decimal library (`decimal.js`, `big.js`); integers scaled to a fixed number of decimals; arbitrary-scale decimals on `BigInt`.
- **Chosen:** arbitrary-scale decimals on `BigInt` in `billing-core` (`decimal.ts`), with decimal strings at every boundary (plans, API, `pg`) and `numeric` in Postgres. Floats cannot represent most decimal prices, so no rounding step can repair them. A library would work but adds a dependency for four operations. A fixed scale (e.g. micro-dollars) would cap prices like `$0.0000023` per unit.
- **Rounding level:** per invoice line. Per unit cannot express sub-cent unit prices (`$0.0023` per API call would round to 0). Per invoice leaves lines with fractions of a cent, so "the sum of the lines equals the total" either fails or needs a balancing line. Per line keeps every line in whole cents, makes the total the sum of the lines by construction, and is what a customer can check by hand.
- **Rounding rule:** half away from zero (half-up for charges). It is the rule accountants and customers expect and it makes credits mirror charges. Banker's rounding has less bias over many lines but is harder to explain on a single invoice.
- **All four models** (per-unit, graduated, volume, package) are rated by the same exact arithmetic and checked by property tests; plan definitions are validated before rating.
- **Limits:** decimals are limited to 30 integer and 18 fractional digits; an event quantity is limited to the `numeric(20,6)` column (14 integer and 6 fractional digits). Event quantities are accepted only as decimal strings: a JSON number is parsed as a double before validation, so a number with more digits than a double holds (`12345678901234.000001`) would already have been changed and could not be detected. Refusing every JSON number breaks clients that send numbers – each such event is rejected with a message that names the string form; a running service would phase this in through an API version. Reading the raw number text while parsing (a `JSON.parse` reviver with source access) was built and dropped: it changed body parsing for every route, made it far slower before authentication and added failure modes of its own. Volume pricing is exempt from the monotonicity and continuity properties by definition (see the rounding policy).

### Periods and time (task 3.3.3)

> **Options:** server local time (the starter), UTC, or a time zone per tenant; proration by a 30-day month, by seconds or by days.\
> **Chosen:** UTC calendar months, half-open `[start, end)`; proration by whole days of the month, with plan changes at midnight UTC.\
> **Why:** UTC is the only zone every instance, the database and every tenant agree on; usage and base fee are split at the same instant.\
> **Limits:** no time zone per tenant (optional in the task, not done).

- **Options considered:** server local time (the starter); UTC; a time zone per tenant.
- **Chosen:** UTC calendar months, half-open `[start, end)`, computed with UTC functions only and tested under four process time zones. Server time zones must not matter; UTC is the only zone every instance, the database and every tenant agree on.
- **Not done – time zone per tenant** (optional in the task). It would store an IANA zone per tenant, fixed after the first invoice, and compute each tenant's months in that zone (DST months have 743 or 745 hours; proration would still count calendar days). It changes what a period means for every query, aggregate and report, so it was left out in favour of making UTC periods correct everywhere first.
- **Proration:** by whole days of the specific month, with plan changes at midnight UTC, so the usage split and the base-fee split use the same instant and there is no partial day. A plan change gives a credit for the unused days of the old plan and a charge for the remaining days of the new one, each rounded once, half away from zero. Rejected: a fixed 30-day month (wrong for 8 of 12 months), prorating by seconds (fractions of a day nobody expects on an invoice). The invoice run bills every subscription segment of the month this way: a segment from the 1st gets its plan's base fee and a credit for the days after it ends, a segment starting later is charged for its own days, and usage is split at the same midnight and priced by the plan of the segment it falls in (examples in the time policy).

### Invoice lifecycle (task 3.3.4)

> **Options:** check-then-insert (the starter), a lock around the run, `SERIALIZABLE` or a unique index; for late events reopening the invoice, adding them to the next month, or a separate adjustment.\
> **Chosen:** a partial unique index per customer and month; one transaction per customer's document; draft → issued → void enforced by triggers; late usage billed on adjustment documents; an advisory lock per tenant and month against the race between issuing and ingestion.\
> **Why:** any number of parallel runs leave one invoice; an issued document never changes, whoever writes; after the next run, every accepted event of an issued month is on exactly one issued document of that month.\
> **Limits:** months before a tenant's first close and billing a voided month again stay manual; the triggers do not run under `session_replication_role = replica`; plan changes only at a future midnight UTC.

- **One invoice per customer and month – options considered:** check-then-insert in code (the starter, found issue 17); a lock around the run; `SERIALIZABLE` with retries; a unique index. **Chosen:** the partial unique index `(tenant_id, customer_id, period_start) WHERE kind = 'regular' AND status <> 'void'`, `INSERT … ON CONFLICT DO NOTHING` and `SELECT … FOR UPDATE` of the row that won. Any number of parallel runs on any number of instances leave one regular invoice; voiding it frees the month. A check keeps every period a UTC calendar month, so a period cannot be written differently to slip past the index. A lock alone protects only the writers that take it.
- **Atomic unit:** one customer's document. Reading its usage, the draft, its lines, the total, issuing and the webhook message commit together, one transaction per customer (and one per adjustment). Rejected: one transaction for the whole run (one broken customer rolls back the tenant, and locks are held for the length of the run); statement by statement (the starter: a crash left invoices without lines or messages). A run that fails leaves the customers before the failure billed and the rest untouched; running it again completes the month, because finished customers are answered `already_issued`. All plans are parsed before the first write, so a broken plan bills nobody.
- **States and immutability:** draft → issued → void. A month that has not ended (database clock) gets a draft that every run rebuilds from the usage so far; the first run after the month ends issues it. Triggers enforce the lifecycle for every writer, the owner included: a document is inserted only as a draft; an issued document can only become void, compared as a whole row so columns added later are covered too; a void document never changes; nothing is deleted; issuing requires the total to equal the sum of the lines; lines change only while their document is a draft. Rejected: checks in application code only (a script, a migration or a future endpoint could rewrite an issued invoice).
- **Late events – options considered:** reopening the issued invoice (breaks immutability and invoices already sent); adding lines to the next month's invoice (mixes periods, prices the late usage together with the next month's, and a customer who left has no next invoice); a separate adjustment document (chosen). An adjustment is an invoice row of kind `adjustment` for the same customer and period that refers to the regular invoice and is numbered by `seq`; it is issued like any document and announced with `adjustment.issued`.
- **Adjustment amount – options considered:** rating the late events alone, or re-rating the whole month and subtracting what was billed (chosen). Rating the late events alone is wrong under tiers: 50,000 late calls on top of 100,000 free ones cost $115.00, not $0. Per usage line – plan, segment, meter – the adjustment carries the difference in quantity and in amount between the month's full current usage and the regular invoice plus its earlier adjustments. It is issued when any quantity or amount differs, so late usage inside a free tier gives a 0-cent adjustment and every accepted event is on a document; under volume pricing more usage can cost less, and the adjustment is a credit. Base fees and proration never need adjusting, because the subscriptions of a closed month cannot change (below).
- **Not losing a late event – the race:** an event for November that commits while November's invoice is being issued could miss both the invoice (its usage was read before the commit) and the late check (no issued invoice was visible yet). Options considered: `SERIALIZABLE` for ingestion and runs (retries on the hot ingestion path); a lock per customer and month (a batch of 1,000 events could take 1,000 locks and exhaust the shared lock table); an advisory lock per tenant and month (chosen). Ingestion takes it shared for the months of its batch, in month order; every transaction that issues, adjusts or voids a document of a month that has ended takes it exclusively as its first statement; a draft of the month still running takes no period lock, as the next run recomputes it. The event either commits before the document reads usage and is billed, or waits, then sees the issued invoice and marks the month in `late_periods` in its own transaction. The next run – of that month or a later one – turns each mark into an adjustment under the same lock and deletes the mark in that transaction, so parallel runs create one adjustment. Cost: a tenant's ingestion for an ended month waits while one of its documents for that month is written (milliseconds); the open month never waits for the previous one to close, nor for a draft run of itself. A test holds the issuing transaction open and sends an event into it: without the shared lock the event is neither billed nor marked.
- **Void:** only an issued regular invoice can be voided, together with its adjustments and its month's mark, in one transaction, announced with `invoice.voided`; the next run issues a new regular invoice for the whole month. The database refuses to void a regular invoice while one of its adjustments is not void, and refuses an adjustment of a draft or void invoice or of another customer's or month's invoice.
- **Plan changes:** take effect only at a future midnight UTC, more than 10 minutes ahead of the database clock. Option considered: also changes in the past, which would alter months already billed, could leave accepted events without a subscription or with a meter the new plan does not price, and would need a lock shared with ingestion. Future-only keeps the subscriptions of a closed month fixed, so issuing and adjustments read a stable history and only usage can ever change. In the database, a customer's subscriptions cannot overlap (an exclusion constraint on `[started_at, ended_at)`) and start and end at midnight UTC; changes of one customer run one at a time. Cost: a change that already happened cannot be recorded through the API. No race with ingestion: an event is accepted at most 5 minutes ahead of its transaction's start, and the change checks its 10-minute margin again as its last statement, against the clock, not the transaction's start. Between that check and COMMIT at most the idle-in-transaction limit (1 minute, set by the change for its own transaction, so a connection URL that loosens or turns off the session's limit does not affect it) can pass, so when the change becomes visible its midnight is still more than 5 minutes ahead, and an ingestion that read the old subscription cannot have accepted an event at or after it.
- **Reconciliation – options considered:** comparing invoices with the daily aggregates (the source the run reads, so a wrong aggregate would hide a wrong invoice); re-rating from the raw events (chosen). For an ended month, the expected lines are rebuilt from the subscription segments and the raw events and compared with the lines of all issued documents, per customer for fees and per plan, segment and meter for usage, quantity and cents both. Accepted usage that no line can bill is reported, never skipped. The aggregates are compared with the raw events separately. Everything is read in one `REPEATABLE READ READ ONLY` transaction: under `READ COMMITTED` an event committed between two queries would show a difference that never existed.
- **Closing a month:** the worker closes each month on its own. A few seconds after it starts and then every `BILLING_CLOSE_INTERVAL_MS` (5 minutes) it takes the last month that ended at least `BILLING_CLOSE_DELAY_MINUTES` (60) ago by the database clock – the grace window lets events of the month's last moments that arrive a little late still reach its invoice instead of an adjustment – and runs the same billing as `POST /v1/invoices/run` for every tenant without a row in `billing_closes` for that month, then writes the row. A customer whose invoice of that month was voided and not billed again is left out, also when the void and the close happen at once: billing them again is the tenant's call. One worker at a time closes a tenant's month: it holds a session-level advisory lock for the tenant and month while billing, and another worker skips that tenant (and re-checks for the close row once it has the lock), so replicas share the work instead of each billing every tenant; if the holder dies, Postgres releases the lock with its connection and the next tick of any worker takes over. The run is idempotent anyway, so even two runs of one tenant issue each invoice once; a tenant whose run fails is logged by id and tried again on the next tick while the others close. Catching up: a tenant whose closes fell behind – no worker ran for a while – gets every month without a close row since its first close, oldest first. A month that fails, or that another worker holds, keeps no row, so the next tick takes it again, while the tenant's other months close meanwhile; no month is skipped and one failing month does not hold back the rest. A tenant never closed gets only the last ended month: the first start of a worker on an existing database issues the invoices of that month, not of the tenant's whole history. Option considered: only ever the last ended month (the earlier behaviour), which leaves a month missed during an outage longer than a month unbilled until someone runs it by hand.
- **Limits:** months before a tenant's first close, and billing a month again after its invoice was voided, stay manual (`POST /v1/invoices/run`). The triggers do not run when the owner sets `session_replication_role = replica`. Late events stored before migration 0013 were not marked; the reconciliation shows them as discrepancies, as it shows the float-era amounts of invoices issued by the starter. The run and the reconciliation read each customer's usage with separate queries and the reconciliation builds a month's report in memory; task 3.3.7 gives their timings at scale.

### Tenant isolation and secrets (task 3.3.5)

> **Options:** tenant filters in application code only (the starter), a schema or database per tenant, or row-level security as a second, independent line.\
> **Chosen:** both lines: every query filters by tenant, and `meterflow_app` works under forced row-level security on a transaction-local `app.tenant_id`; API keys stored as SHA-256 of a 256-bit secret; webhook secrets encrypted with AES-256-GCM.\
> **Why:** filters alone fail open the first time a query forgets one; a schema or database per tenant multiplies migrations, connections and cross-tenant jobs.\
> **Limits:** the migration owner must be a superuser; row-level security does not stop SQL injection; `WEBHOOK_SECRET_KEY` cannot be rotated; API keys do not expire.

- **Options considered:** tenant filters in application code only (the starter); a schema or database per tenant; one schema with row-level security as a second, independent line.
- **Chosen:** both lines, each enough on its own. In code, every query filters by the caller's tenant and every lookup by id answers 404 for another tenant's resource. In the database, the API connects as `meterflow_app`, which is not a superuser and cannot bypass row-level security, and every tenant table forces a policy on the transaction's `app.tenant_id`. `Db.withTenant` opens a transaction, sets the tenant with `set_config('app.tenant_id', $1, true)` and runs the statements; apart from the API key lookup below, the API has no other way to reach the pool. Filters alone fail open the first time a query forgets one (found issues 9 and 10). A schema or database per tenant isolates well but multiplies migrations, connections and cross-tenant jobs, such as the webhook dispatcher, by the number of tenants.
- **Transaction-local, not session setting:** a session `SET` would stay on the pooled connection and give the next request on it the previous tenant. The transaction-local setting ends with `COMMIT` or `ROLLBACK`, and a connection whose rollback fails is destroyed. Tested on a pool of one connection.
- **Both lines proven alone:** the isolation matrix (`tenant-isolation.spec.ts`) runs every "another tenant's id" case twice: as `meterflow_app`, and as the owner, a superuser for whom row-level security does not apply, so only the code checks protect. The matrix includes the webhook dispatcher: a message is delivered only to its own tenant's endpoints. Separate tests run the starter's unscoped queries through `meterflow_app` and show the database refusing them. Webhook secrets have a third line: the ciphertext is bound to its tenant and endpoint, so a secret copied to another tenant's row cannot be decrypted.
- **Row-level security and foreign keys catch different things:** a policy checks the `tenant_id` of the row being written, which is the caller's own. It cannot see that the customer the row points to belongs to another tenant. Composite foreign keys such as `(tenant_id, customer_id) → customers (tenant_id, id)` catch that (found issue 10), because reference checks ignore row-level security.
- **Roles and the paths that cross tenants:** authentication happens before the tenant is known. The API role cannot select from the key hashes directly, so it calls `api_key_lookup(id)`, a `SECURITY DEFINER` function owned by `meterflow_auth`, which can read only the columns needed and returns the tenant and hash of an active key with that id only. The worker (`meterflow_worker`) reads the outbox and works the deliveries of every tenant, and lists tenant ids to close months, but it reads endpoints and secrets only inside a transaction scoped to the delivery's tenant, and bills a tenant only through the application role scoped to it. No service role has `BYPASSRLS`.
- **Least privilege:** grants follow what the code does, down to columns. The API role cannot select key hashes (only through `api_key_lookup`, one key by id) or webhook secrets, cannot update or delete usage events, invoices or invoice lines, and has no access to `tenants` or `schema_migrations`. A test checks that every table the API and dispatcher roles can touch forces row-level security.
- **API keys:** `mf_<id>_<secret>` with a public 16-hex-character id and a 256-bit random secret. Only SHA-256 of the secret is stored, compared in constant time. A slow password hash (bcrypt, argon2) protects low-entropy secrets from offline guessing. 256 random bits cannot be guessed either way, and a slow hash would cost tens of milliseconds on every request. Keys are shown once, listed without secrets, revoked at once (no cache), and rotated by issuing a new key and revoking the old one. Revoking a tenant's last active key is refused with 409, because there is no other way back in. The check locks the tenant's active keys, so two concurrent revokes cannot both pass. Starter keys keep working as legacy keys until revoked; their entropy is unknown, so the README asks to rotate them.
- **Webhook secrets:** the plaintext is needed to sign deliveries, so a hash is not an option. Options: plaintext behind row-level security (one database dump or backup leaks every secret); encryption in the application (chosen); a key management service (better key custody, an external dependency this project does not have). Secrets are encrypted with AES-256-GCM, a fresh nonce for each, and the tenant and endpoint id as associated data. The key, `WEBHOOK_SECRET_KEY`, lives outside the database. Losing it makes every stored secret unreadable: endpoints are skipped and must be given new secrets.
- **Logs:** an allow-list of fields per request (found issue 11). Role passwords reach Postgres only as SCRAM verifiers.
- **Limits:** the owner that runs migrations must be a superuser (see Database migrations). Row-level security protects against a query that forgets its tenant filter, not against SQL injection or compromised API code: the application role sets `app.tenant_id` itself, so code that can run arbitrary SQL as that role can choose any tenant. `WEBHOOK_SECRET_KEY` cannot be rotated yet: that needs a key id per ciphertext and a re-encryption job. API keys do not expire. `/health` needs no key by design. Webhook secrets are rotated per endpoint (task 3.3.6).

### Webhook delivery (task 3.3.6)

> **Options:** one status per message (the starter), deliveries created in code or a trigger on `outbox`; claiming with `FOR UPDATE` held over HTTP, an advisory lock per delivery, one elected dispatcher or a lease.\
> **Chosen:** one delivery per endpoint, written by a trigger in the billing transaction; claims with `FOR UPDATE SKIP LOCKED` and a 60-second lease, free slots to the least busy tenant first; at-least-once with a stable message id; 15 attempts with exponential backoff and jitter; signatures with a timestamp.\
> **Why:** one failing endpoint no longer holds back the others; no transaction stays open during network time; any number of workers claim disjoint deliveries.\
> **Limits:** messages and attempts are never deleted; slots are not taken back, so a tenant with fewer deliveries in flight may wait one attempt deadline for one; deliveries of one endpoint are not ordered; a stalled worker can send twice.

- **Outbox and fan-out – options considered:** one status per message (the starter: one failing endpoint holds back or repeats the message for every other, found issue 18); creating deliveries in application code when a message is written (every writer must remember it); a trigger on `outbox` (chosen). A billing document, its `outbox` message and one `webhook_deliveries` row per endpoint of the tenant commit in the same transaction, whoever writes the message. Cost: the fan-out is implicit – reading the billing code does not show it – so the trigger is named in the migration and covered by tests that write the outbox directly. An endpoint added later does not receive older messages.
- **Claiming – options considered:** `FOR UPDATE` held during the HTTP request (a transaction and a connection open for network time); an advisory lock per delivery (a connection per delivery in flight); one elected dispatcher (no parallelism, and the same duplicate when it stalls); a lease (chosen). One statement claims due deliveries for the worker's free slots with `FOR UPDATE SKIP LOCKED`, gives each a random token valid for 60 seconds and counts the attempt; the request is sent outside any transaction; the result is written only while the token still matches (found issue 19). Any number of workers claim disjoint deliveries.
- **Throughput and fairness:** a worker keeps up to `WEBHOOK_BATCH_SIZE` (20) attempts in flight and claims again as soon as an attempt finishes, so a receiver that answers slowly holds only its own slots and an endpoint's backlog drains at its cap; when no attempt finishes, a worker whose last claim found fewer due deliveries than free slots looks again after `DISPATCH_INTERVAL_MS`. No endpoint has more than `WEBHOOK_ENDPOINT_CONCURRENCY` (5) deliveries in flight across all workers: the claim walks the endpoints with pending deliveries through an index (migration `0024_delivery_endpoint_queue.sql`), counts each one's valid leases and takes from it only what the cap allows, the endpoint's earliest due first. Claims of all workers run one at a time behind a transaction-scoped advisory lock, so each sees the leases of the claim before it. Options considered: one batch per pass that waits for its slowest attempt (the earlier design – endpoints that never answer held every pass for up to `WEBHOOK_TIMEOUT_MS`, about 2 deliveries a second per worker at the defaults, and one tenant's dead receivers slowed every tenant's webhooks); a cap kept in each worker's memory (the limit multiplies with the number of workers).
- **Fairness between tenants – options considered:** claiming in the order deliveries fell due (the earlier design: a tenant whose receivers never answer keeps every slot while its backlog lasts, and other tenants' deliveries wait for all of it); more slots; a hard cap per tenant; ordering by load (chosen). Measured on the compose stack (2 workers × 20 slots, 5 per endpoint, 10-second deadline) with tenant A sending 30 messages to 8 endpoints that never answer and tenant B 5 messages to one healthy endpoint, queued after A's: in the order they fell due, B's last delivery came after 59–66 s, and after 299 s behind two such tenants with 20 dead endpoints each – about 33 minutes at 1,000 messages. `WEBHOOK_BATCH_SIZE` 100 (200 slots) let B through in 3–4 s, but a worker's pool is `WEBHOOK_BATCH_SIZE` + 4 connections, so two workers exceed Postgres's `max_connections` of 100: 98–108 `too many clients` errors, each one a spent attempt under a 60-second lease, and 3,000 deliveries of one tenant to 20 healthy endpoints took 73 s instead of 20 s; and a tenant with 20 dead endpoints still takes 100 slots. A hard cap of 10 slots per tenant let B through in 0–3 s, but A's own healthy endpoint waited for its dead ones (66 → 243 s), a tenant alone could not use idle slots (20 → 72 s for the 3,000 deliveries), and four noisy tenants fill 40 slots again. **Chosen:** each free slot goes to the tenant with the fewest deliveries in flight and, within it, to the endpoint with the fewest, then to the earliest due; the cap per endpoint stays, with no new setting. No slot is taken away, but every slot that frees goes to the least busy tenant, so a tenant with nothing in flight waits for the next attempts to end – while fewer such tenants wait than slots free, at most `WEBHOOK_TIMEOUT_MS` and a claim – not for another tenant's backlog: B 4 s, and 11 s when its messages arrive after A's deliveries already hold every slot, also behind two tenants with 20 dead endpoints each; A's healthy endpoint 0–4 s; the 3,000 deliveries 23 s, against 24 s with the earlier claim in paired runs. Costs: the claim also counts valid leases per tenant and sorts its candidates – about 3 ms more with 500 endpoints, nothing measurable with the 4 endpoints of the bench data (see EXPLAIN); and deliveries are claimed in the order they fell due only within an endpoint – across endpoints and tenants an older delivery of a busy tenant can wait while a newer one of an idle tenant goes first. Neither touches a guarantee: leases, the cap and the at-least-once rule are unchanged. Tests: one claim with leases set by hand, a tenant that arrives while another holds every slot, a healthy endpoint among dead ones of the same tenant, and a tenant alone still filling every slot.
- **At-least-once, not exactly-once:** a receiver can accept a message and the worker die before it records the answer; nothing on the sending side can tell that from a request that never arrived, so the message is sent again after the lease expires. Exactly-once delivery would need the receiver's cooperation, so instead every message carries a stable id – the body's `id` and the header `x-meterflow-webhook-id`, the same on every retry and endpoint – and receivers skip an id they already processed. Without a crash or a stall, a delivery is sent once (below).
- **Retries:** a non-2xx answer, an answer whose status is not an HTTP status (`invalid_response`), a timeout, a connection or DNS failure, a refused destination or a current secret that cannot be decrypted is a failed attempt. The next attempt waits for exponential backoff with equal jitter: a random time between half and all of 60 × 2^(n−1) seconds, capped at an hour, so the 15 attempts span about 4.5 to 9 hours. The 15th failure makes the delivery `dead`; `POST /v1/webhooks/deliveries/:id/retry` makes it pending again with a fresh budget and clears its last error, which the attempt log keeps. 15 rather than fewer keeps a receiver that is down for a working morning from losing messages; jitter keeps the retries of many deliveries from arriving at a recovering receiver at once. Every attempt is logged in `webhook_attempts` (start by the database clock, duration, status, error code) in the transaction that records its result.
- **Signature and rotation:** `t=<unix seconds>,v1=<HMAC-SHA256 of "t.body">`, one `v1` per valid secret, signed afresh on every attempt, verified in constant time and only within 5 minutes of the receiver's clock (replay protection). This changes the starter's header – a hex HMAC of the body alone – under the same name: receivers must switch, which the README states rather than keeping an unprotected format alive. Rotation keeps the previous secret valid for 24 hours, so a receiver can switch without missing a delivery; at most two secrets are valid – a database trigger refuses a third for any writer – and rotations of one endpoint run one at a time. A previous secret that cannot be used is left out of the signature, so rotating away from a broken secret takes effect at once.
- **Destinations (SSRF):** checked twice – when the URL is stored and on every attempt, on the address the socket connects to – and redirects are not followed (found issue 20). Not covered: ports (a public address on any port is allowed) and anything a public host does with the request. In production an egress proxy or network policy that blocks internal networks should sit under these checks.
- **Worker process:** the API never sends; `node apps/api/dist/worker` does, in two compose replicas. On shutdown it stops claiming and waits for the attempts in flight (compose gives it 60 seconds, more than the longest allowed deadline); anything cut off is sent again after its lease. The worker also closes each month (task 3.3.4).
- **Removing an endpoint – options considered:** deleting it with its deliveries and attempts (loses the record of what was sent and when, which is what a tenant asks about after an incident); disabling it and allowing it to be enabled again (a re-enabled endpoint would have to be counted against the limit again, racing with new endpoints); disabling it for good. Chosen: `POST /v1/webhooks/:id/disable`, final (migration 0027; a trigger refuses any change of `disabled_at` once set). One transaction, under the endpoint's lock that rotations take, sets `disabled_at`, cancels its pending deliveries (`cancelled`, a final status, lease cleared) and expires its secrets; the fan-out trigger skips disabled endpoints and the limit trigger counts only enabled ones, so a tenant at 20 can replace a wrong endpoint. Two races remain and are closed by the worker: a message committed by a transaction that read the endpoints before the disable committed still gets a delivery, and a delivery that was being sent loses its lease. The worker reads `disabled_at` before every attempt and cancels such a delivery without sending (`meterflow_webhook_deliveries_total{outcome="cancelled"}`); an attempt already on the wire may still reach the receiver, but its result is dropped and it is not sent again. A dead delivery of a disabled endpoint cannot be retried and stays `dead`, the record of what failed before the disable; a disabled endpoint's secret cannot be rotated (409).
- **Limits:** messages and attempts are never deleted (no retention job yet). An endpoint that never answers still holds its 5 slots for `WEBHOOK_TIMEOUT_MS` per attempt, and a tenant alone may fill every slot (idle slots are used, by design). Slots are not taken back: when receivers that never answer hold every slot, a delivery of a tenant with fewer in flight waits for the attempts to end, up to `WEBHOOK_TIMEOUT_MS` (10 s) while fewer such tenants wait than there are slots; a separate pool of slots or a circuit breaker per endpoint would remove even that. Shares are counted in deliveries in flight, not in slot time: a tenant whose receivers answer slowly gets as many slots as one whose receivers answer fast. More workers add slots only within Postgres's connections – each worker's pool is `WEBHOOK_BATCH_SIZE` + 4 – so they are not a remedy for slow receivers. The claim reads one index entry per endpoint with pending deliveries, so its cost grows with the number of such endpoints, and claims of all workers queue on one lock. Deliveries of one endpoint are not ordered: a retried message can arrive after a later one, so receivers order by the data, not by arrival. A worker that stalls longer than the lease minus the deadline (50 seconds) between sending and recording, or dies after the receiver accepted, makes a second send – the receiver's id check absorbs it. `WEBHOOK_SECRET_KEY` itself cannot be rotated (task 3.3.5).

### Scale and performance (task 3.3.7)

> **Options:** raw sums per query (the starter), a materialized view, a background rollup or daily aggregates kept by a trigger; monthly partitions of `usage_events`.\
> **Chosen:** trigger-kept daily aggregates plus an index by `(tenant_id, customer_id, occurred_at)` for partial days; one statement per batch; statement and idle-transaction timeouts on every API and worker session; no partitioning.\
> **Why:** a customer-month reads 30 aggregate rows whatever the number of events (16 buffers instead of 73,110); partitioning would make the idempotency key unique only within a month.\
> **Limits:** reconciliation reads the month's events twice; `POST /v1/invoices/run` bills a tenant inside the request; ingestion queues at 20,000 events per second; tables only grow.

- **Usage without scanning raw events – options considered:** summing raw events per query (the starter: 64,390 pages per customer-month at 5M events); a materialized view refreshed on a schedule (stale between refreshes, and a refresh rewrites everything); a background rollup (lags, and must itself be idempotent); daily aggregates kept by a trigger. **Chosen:** the statement-level trigger into `usage_daily` described under 3.3.1, plus an index by `(tenant_id, customer_id, occurred_at)` for the two partial days of a range (found issue 21). A customer-month reads 30 aggregate rows whatever the number of events; the result is exact and from one snapshot.
- **Indexes – each one is used by a statement measured above:** `usage_events_customer_time_idx` (partial days, 0022), `usage_daily_pkey` (aggregates), `invoice_lines_invoice_idx` (an invoice's lines, 0029, see found issue 23), the unique `(tenant_id, idempotency_key)` (idempotency, 0007), `webhook_deliveries_endpoint_queue_idx` (claim walks endpoints, 0024), `webhook_deliveries_due_idx` and `_leased_idx` (dispatch lag, dead sweep), `webhook_deliveries_dead_idx` (outbox gauge, 0025), `webhook_deliveries_status_idx` (delivery log by status), the unique `(tenant_id, id)` (delivery log, read backwards; 0030 dropped the descending copy 0017 had added, which every delivery update also wrote: measured by hand on the dev bench data, 20,000 updates wrote 15 MB of WAL with it, 13 MB without). Rejected: an index by `(tenant_id, occurred_at)` for reconciliation (its two scans of a tenant-month take about 0.7 s without it, far below the 5 s at which it would pay for its write cost on every insert); covering columns on the event index (the partial days read a few dozen rows); BRIN on `occurred_at` (events of all tenants arrive interleaved, so a block range covers every tenant).
- **Partitioning – considered, not done.** Monthly partitions of `usage_events` would let reconciliation and a retention job read or drop one month instead of the table. But a unique index on a partitioned table must contain the partition key, so `(tenant_id, idempotency_key)` would only be unique within a month: two events with one key but timestamps in different months would both be stored instead of the second being answered `conflict`, and keeping the guarantee of 3.3.1 would need a separate table of keys written in the same transaction. At 5–8M events no measured query needs it.
- **Ingestion throughput:** one statement per batch (`INSERT … SELECT unnest … ON CONFLICT DO NOTHING`), one aggregate update per batch, events sorted by key so concurrent batches lock in the same order. Measured: no errors and no lost or doubled event at 20,000 events per second; p95 12–20 ms up to 10,000.
- **Time limits:** every API and worker session runs with `statement_timeout = 30s` and `idle_in_transaction_session_timeout = 60s` (connection options, so they hold whatever the server's defaults). A stuck statement, or one waiting that long for a lock, is cancelled; a transaction left idle is closed with its locks. Without them one hung query holding a month's billing lock would stall that tenant's ingestion of the month indefinitely. An HTTP request whose statement is cancelled gets 503 with `Retry-After: 1`; that statement's transaction rolled back, and every endpoint is safe to send again (a billing run may have issued the customers before it; a second run continues). A deployment can change both limits with `-c` options in the connection URL; the isolation level it cannot, nor the 1-minute idle limit a plan change sets for its own transaction. Migrations, run as the schema owner, are not limited.
- **Webhook throughput:** see 3.3.6 – slots refilled as attempts finish, each free slot to the least busy tenant, at most 5 in flight per endpoint across workers, claim cost proportional to the number of endpoints with pending deliveries, not to the backlog. The claim runs without JIT: on 1M deliveries compiling its plan took 15–22 ms behind the claim lock, running it under 1 ms (see EXPLAIN).
- **Limits:** reconciliation reads every event of the month twice (raw usage, then the check of the aggregates), so its cost grows with the tenant's volume (about 0.7 s at about 410,000 events); `POST /v1/invoices/run` bills a tenant's customers one after another inside the request – issuing a month for 501 customers took 1.45 s, about 3 ms per customer (see Performance) – so a tenant with tens of thousands of customers would wait a minute or more for the answer (the month close runs in the worker, outside any request; a run as a background job with a status endpoint is not built); ingestion queues at 20,000 events per second on this laptop, on the row locks of shared daily aggregates (see Load test); one Postgres instance carries every tenant, and per-instance rate limits do not add up across API instances; events, attempts and deliveries are never deleted, so tables and indexes only grow.

### Frontend (task 3.3.9)

> **Options:** the key in `localStorage` (the starter), a server-side session (backend-for-frontend), or the key in `sessionStorage`.\
> **Chosen:** client components with the key in `sessionStorage`; everything a tenant wrote rendered as text; a Content-Security-Policy with a nonce per page.\
> **Why:** the key lives only as long as the tab; user accounts and sessions are out of scope (task section 9); text rendering and the policy make injecting script hard and block sending a key to another origin.\
> **Limits:** no end-to-end tests in a real browser, no user accounts or sessions, no live updates, no paging of customers; the key is readable by any script that runs in the tab.

- **Where the API key lives – options considered:** the starter's client components with the key in `localStorage` (stays on disk for any later script of the origin and on shared machines); server components or a backend-for-frontend that keep the key on the server behind a session cookie (needs user accounts and sessions, out of scope by task section 9); client components with the key in `sessionStorage`. Chosen: the last – the key is entered in the bar on every page, kept for that tab only and gone when it closes. This limits how long a key stays in the browser, not what injected script could do in the open tab; that is what the next two points are for.
- **Untrusted data:** everything a tenant wrote – customer and key names, endpoint URLs, error texts, event types – is rendered as React text, never as HTML and never into `href`, `src` or `style`; ids that go into a path are encoded. The starter rendered customer names as HTML (found issue 22); lint now fails on `dangerouslySetInnerHTML` (`react/no-danger`). Tests render names such as `<img src=x onerror=…>` and endpoint URLs such as `javascript:alert(1)` and check that they appear as text and create no element or link.
- **Content-Security-Policy – second line:** `middleware.ts` sends a policy with a new nonce on every page: `script-src 'self' 'nonce-…' 'strict-dynamic'` (no `'unsafe-inline'`; `'unsafe-eval'` only under `next dev`), `connect-src 'self' <API origin>`, `img-src 'self' data:`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`, `frame-ancestors 'none'`. Checked in a browser on the production build: Next's scripts carry the nonce and run with no violation, while an injected `onerror` handler, a `javascript:` link and requests or images to another origin are blocked, so a key read from the tab cannot be sent away. Options: no policy (rendering alone), a static policy with hashes (Next's inline bootstrap scripts change per build and page). Costs: every page is rendered per request (a dashboard loses nothing by it), and `style-src` keeps `'unsafe-inline'` for React's `style` attributes – styles cannot run code. Under `'strict-dynamic'` a script that already runs may add others; the policy stops injected markup, not code that is already trusted.
- **Loading, empty and error states:** every screen reads through one hook (`use-resource.ts`) and one view (`states.tsx`): loading, empty with a sentence, or the API's error message with a retry; 401 says the key was rejected, an unreachable API says so. Answers to an older request – a previous path or a previous key – are dropped, so a slow answer never shows another tenant's data after the key changed, and a new key starts every page again (`key-scope.tsx`): older pages, filters and a secret just shown belong to the previous key. Actions (add a customer, run billing, void, retry, rotate, disable, revoke) send one request per double click, ask before the final ones – void, disable, revoke – show the API's refusal (409) as is, and refetch.
- **Money and numbers:** amounts are formatted from the API's decimal strings with `BigInt` (`"9007199254740993"` → `$90,071,992,547,409.93`, `"-495"` → `-$4.95`); the usage chart uses `Number` only for bar heights and prints exact decimal labels.
- **Usage chart:** one month at a time from `GET /v1/customers/:id/usage/daily`, read from the daily aggregates – the same UTC days billing uses – drawn as SVG without a chart library (no dependency, nothing that needs `eval` or inline script under the policy). Months and days are UTC whatever the browser's time zone; the tests run under the four time zones of the suite.
- **Secrets shown once:** a new webhook secret or API key is kept in component state only, shown with a warning until dismissed, and never written to storage, the URL or the console; a test checks both storages after creation. A new API key can be put to use in the tab directly.
- **Screens:** customers (list, create, page with subscriptions, the chart and per-meter totals), invoices (run billing for a month, list with older pages, card with lines, adjustments linked both ways, void), webhooks (endpoints: add, rotate, disable; delivery log: status and endpoint filters, older pages, attempts, retry of a dead delivery) and API keys (create, list, revoke). Reconciliation and plans have no screen (not asked in 3.3.9; the API covers them).
- **Tests:** component tests with Jest and Testing Library in jsdom against a fake `fetch`, part of `npm test` and of the time-zone matrix.
- **Limits:** no end-to-end tests in a real browser (the policy and the pages were checked by hand on the production build); no user accounts, sessions or roles – whoever has a key sees the tenant; no live updates, screens refresh on an action or a reload; the customer list loads every customer of the tenant (no paging); the key is readable by any script that runs in the tab, which the policy makes hard to inject but does not make impossible.

### Data access (task section 2)

> **Options:** an ORM (Prisma, TypeORM, MikroORM), a typed query builder (Kysely, Drizzle), or plain SQL through `pg`.\
> **Chosen:** plain SQL through `pg`, with numbered SQL migrations.\
> **Why:** the guarantees are SQL an ORM would hide or not express (`ON CONFLICT`, triggers with transition tables, `SKIP LOCKED`, advisory locks, a tenant setting per transaction); `pg` keeps `numeric` and `bigint` as strings.\
> **Limits:** queries are not checked against the schema at compile time; integration tests against real Postgres catch a wrong column or type.

- **Options considered:** an ORM (Prisma, TypeORM, MikroORM); a typed query builder (Kysely, Drizzle); plain SQL through `pg`, as the starter does.
- **Chosen:** plain SQL through `pg`, with numbered SQL migrations. The guarantees of this service are written in SQL that an ORM would hide or not express: `INSERT … ON CONFLICT DO NOTHING` for idempotency, statement-level triggers with transition tables for the aggregates, `FOR UPDATE SKIP LOCKED` with leases for the dispatcher, transaction- and session-level advisory locks, exclusion constraints, `REPEATABLE READ READ ONLY` snapshots for reconciliation, and every tenant statement inside a transaction that first sets `app.tenant_id` for row-level security (`Db.withTenant`). Decimal quantities and cents travel as strings end to end, which `pg` does by default for `numeric` and `bigint`. Migrations are reviewed as the SQL Postgres runs.
- **Why not an ORM:** Prisma brings its own connection handling and transaction API, which makes "one transaction that sets a tenant setting first, then runs several statements" awkward and would leave most of these statements as raw SQL anyway; TypeORM and MikroORM entity synchronisation and migration generators compete with versioned SQL files, and their number mapping invites floats. A query builder (Kysely) is the closest fit – typed SQL without hiding it – and was left out only to keep one way of writing queries in a codebase that started on raw `pg`.
- **Limits:** queries are not checked against the schema at compile time and row types are declared by hand; every query runs in integration tests against real Postgres migrated from the same files, which is what catches a wrong column or type.

## Guarantees

Every row names its delivery semantics: *at most once* (never repeated, may be lost), *at least once* (never lost under the conditions, may be repeated) or *effectively once* (may be attempted more than once, but takes effect once, because a constraint or lock in the database turns every repetition into a no-op). *Exactly once* is used only for a row written in the same transaction as its cause, so it exists if and only if the cause commits and no retry is involved. No area is at most once or drops work silently: a failure is retried (by the client for ingestion, by the worker for the month close and deliveries, by the operator for a run by hand) or parked for an operator (a `dead` delivery); only disabling an endpoint cancels its deliveries. Rows about invariants, reads or pure computation, where none of the terms applies, say so with a dash.

| Area | Semantics | Guarantee | Conditions |
|---|---|---|---|
| Event ingestion | effectively once | every event counts once per tenant and idempotency key | the client retries with the same key until it gets an answer; a lost answer after the commit is answered `duplicate` on retry; enforced by a unique constraint |
| Batches | – (atomic per batch) | every event has its own result; the accepted events of a batch are stored together or not at all | an HTTP 500 means nothing was stored and the batch can be retried as is |
| Daily aggregates | exactly once per stored event | always equal to the sum of the stored events | maintained by a trigger in the inserting transaction; the API cannot write them; events are never updated or deleted |
| Usage queries | – (read) | exact decimal sums over `[from, to)` | one statement, so aggregates and raw events are read from one snapshot |
| Rating | – (pure function; its result takes effect once, through invoicing) | deterministic and exact: the same plan, segments and quantities always give the same lines and cents; an issued invoice carries the lines rated in the transaction that issues it | a pure function of the plan, the subscription segments and the quantities (`@meterflow/billing-core` reads no clock and no random source), exact decimal arithmetic, one rounding to cents per line; the issuing transaction holds the month's exclusive lock, which ingestion takes shared, so it rates every event of the month committed before it, and a later one is billed as a late event (below) |
| Invoicing | effectively once per customer and month, among invoices not void | at most one regular invoice per customer and month that is not void, for any number of parallel runs; once the month has ended, a completed run (by hand or the month close) leaves exactly one issued for every customer with a subscription in the month, except a customer whose invoice was voided, whom the month close leaves out; an issued document never changes except to void | a partial unique index (`invoices_one_per_period`, current definition in migration 0014) and the lifecycle triggers in the database, for every writer except an owner session with `session_replication_role = replica`; with a worker running, the month close bills every ended month from the tenant's first close on, after its grace window (60 minutes by default; a tenant never closed gets only the last ended month, not its history) and retries a failed tenant on its next check (every 5 minutes by default); a voided invoice frees the month, and only a run by hand bills that customer again (the month close leaves it out) |
| Invoice run | effectively once per customer document | all-or-nothing per customer document; a failed run is completed by running it again | one transaction per document; issued customers are answered `already_issued` |
| Late events | effectively once | after the next run of that month or a later one, every accepted event of an issued month is billed by exactly one issued document of that month – the invoice or one adjustment | the month lock is shared by ingestion and exclusive for documents; the mark is written with the event and removed with the adjustment; voiding bills the month again in full |
| Subscriptions | – (invariant) | never overlap, change only at midnight UTC, and never change for a month that has ended | an exclusion constraint and checks in the database; the API changes only future midnights |
| Customer names | – (invariant) | 1 to 200 characters without control characters, whoever writes them; names stored before the rule are kept as they are | a `NOT VALID` check in the database (migration 0028) checks every inserted or updated row |
| Document messages | exactly once in the outbox | a webhook message, and one delivery per enabled endpoint of its tenant, is stored if and only if its document change commits | written to the outbox in the document's transaction; a trigger creates the deliveries in the same transaction |
| Webhook delivery | at least once | sent until accepted, per message and enabled endpoint, up to 15 attempts, then `dead` until a manual retry; once its endpoint is disabled, a delivery not yet succeeded is `cancelled` or stays `dead` and is never sent again; every attempt is logged | a delivery is sent again only after a crash, when a worker stalls more than 50 seconds between sending and recording, or when recording the result fails (a database error); receivers skip a repeated `x-meterflow-webhook-id` |
| Webhook endpoints and secrets | – (invariant) | at most 20 enabled endpoints per tenant and at most two valid secrets per endpoint, whoever writes them | triggers in the database (migration 0021) count under an advisory lock per tenant, and per endpoint (the lock a rotation takes), so concurrent writers cannot pass a limit together; a writer at `REPEATABLE READ` or `SERIALIZABLE`, whose snapshot could miss a concurrent write, is refused (the API names `READ COMMITTED` in every write transaction, and the API and the worker open their sessions with it as the default, so their single statements run at it too), and an endpoint cannot move to another tenant nor a secret to another endpoint |
| Webhook signatures | – (invariant) | a request older than 5 minutes, or signed with an expired secret, does not verify | the receiver verifies with `verifyWebhook` and keeps its clock in sync |
| Reconciliation | – (read) | a consistent picture of one moment | one read-only `REPEATABLE READ` transaction over the raw events and the issued documents |

## Flow

Transaction boundaries are the boxes; the numbered notes mark where a failure can happen and what it leaves behind.

```mermaid
flowchart TD
  producer([Producer]) -->|"POST /v1/events"| t1
  subgraph t1 ["T1: one transaction per batch"]
    i1["classify each event: customer, subscription, meter, database clock"] --> i2["shared lock per tenant and month"]
    i2 --> i3["INSERT usage_events ON CONFLICT DO NOTHING"]
    i3 --> i4["trigger: add to usage_daily"]
    i4 --> i5["mark late_periods if the month's invoice is issued"]
  end
  t1 --> store[("usage_events, usage_daily, late_periods")]
  operator([Billing run]) -->|"POST /v1/invoices/run"| t2
  subgraph t2 ["T2: one transaction per customer"]
    r1["exclusive lock of the month, if it has ended"] --> r2["read subscription segments and usage"]
    r2 --> r3["draft ON CONFLICT DO NOTHING, row lock"]
    r3 --> r4["lines and total; issue once the month has ended"]
    r4 --> r5["outbox: invoice.issued"]
  end
  t2 --> t3
  subgraph t3 ["T3: one transaction per late mark"]
    a1["exclusive lock of the month"] --> a2["delete the mark"]
    a2 --> a3["re-rate the month, subtract what was billed"]
    a3 --> a4["issue the adjustment; outbox: adjustment.issued"]
  end
  store -.-> r2
  store -.-> a3
  t2 --> outbox[("outbox → trigger: one delivery per endpoint")]
  t3 --> outbox
  outbox --> t4
  subgraph t4 ["T4: claim, one statement"]
    c1["due, pending, no valid lease: FOR UPDATE SKIP LOCKED"] --> c2["new lease token, attempts + 1"]
  end
  t4 --> chk{"endpoint disabled? read in the tenant's transaction"}
  chk -->|yes| cancel["cancelled, not sent – only while the token matches"]
  chk -->|no| http["HTTP POST, signed, under the deadline – no transaction"]
  http --> t5
  subgraph t5 ["T5: record, one transaction per attempt"]
    w1["log the attempt"] --> w2["succeeded, or next attempt after backoff, or dead – only while the token matches"]
  end
  subgraph t6 ["T6: disable an endpoint, one transaction under its lock"]
    d1["disabled_at set for good"] --> d2["pending deliveries cancelled, leases cleared"] --> d3["secrets expired"]
  end
  t6 -.-> chk
```

1. A failure inside T1 stores none of the batch; the producer retries it as is, and events stored before a lost answer come back as `duplicate`.
2. A failure inside T2 rolls back that customer's document only; customers committed before it stay billed, and running again completes the rest.
3. A failure inside T3 keeps the mark; the next run creates the adjustment.
4. An event that has to wait for T2 or T3 commits after it: if that document was issued, the event marks its month and the next run bills it on an adjustment; if it was a draft, the next run rebuilds the draft with it.
5. A worker that dies after T4 leaves the delivery leased; another worker claims it when the lease expires, 60 seconds after the claim.
6. A worker that dies after the receiver answered but before T5 loses that answer; the delivery is sent again after the lease, with the same webhook id.
7. A receiver that keeps failing gets its attempts spread by backoff; after the 15th the delivery is `dead` and waits for a manual retry.
8. A delivery written by a fan-out that read the endpoints before T6 committed, or one on the wire while T6 ran, is caught by the worker: the check before sending cancels the first, and the token cleared by T6 drops the result of the second, which is not sent again.

## Rounding policy

- Prices, tier bounds, package sizes and quantities are exact decimals: decimal strings in plans and in API responses (`"0.0023"`), `numeric` in Postgres. Event quantities are accepted only as decimal strings and taken exactly as written; a JSON number is rejected, because it arrives as a double and may already have been changed before the server sees it (see found issue 7). Amounts are integer cents (`bigint`). `billing-core` computes with scaled `BigInt` integers; once validated, no value passes through a binary float.
- Rounding happens **once per invoice line**: the line is computed exactly in dollars and rounded to whole cents at the end. A graduated line adds the exact amounts of all its tiers and rounds once. The invoice total is the sum of the rounded lines, so the lines always add up to the total.
- A plan definition read from the database is checked before it is rated (`parsePlan` in `billing-core`): prices must be decimal strings – a JSON number is refused rather than read through a float –, tiers must end with an open-ended tier, and a broken plan stops the invoice run with an error that names the field.
- The rule is **half away from zero**: half a cent goes up for a charge (100.5 → 101) and down for a credit (−100.5 → −101), so a credit is the exact mirror of the matching charge.

| Line | Exact | Billed |
|---|---|---|
| 1.005 units × $1.00 | 100.5 c | 101 c |
| 0.3 GB × $0.023 | 0.69 c | 1 c |
| 2 units over two tiers of $0.005 | 1.0 c | 1 c (not 2: tiers are not rounded separately) |
| 1,100,000 API calls (first 100,000 free, then $0.0023 up to 1,000,000, then $0.0011) | 218,000 c | 218,000 c |
| credit for 15 of 29 days of 3000 c | −1551.72 c | −1552 c |

Property tests (`packages/billing-core/test/rating.properties.spec.ts`, `fast-check`, random plans and usage) check the rating rules:

| Property | Models |
|---|---|
| the lines of an invoice add up to its total | all four |
| the charge does not depend on how usage is split into events or in which order they are summed | all four |
| the charge never decreases when usage grows | per-unit, graduated, package |
| one more micro-unit at a tier bound changes the charge by at most one cent | graduated |

Volume pricing is deliberately not monotonic or continuous: the whole quantity is priced at the tier it falls into, so with a cheaper next tier 1,000.000001 units cost less than 1,000 (800 c instead of 1,000 c with $0.01 up to 1,000 and $0.008 above). That drop is what the volume model means, so it is pinned by explicit tests instead of hidden by a floor price the tenant never defined. Package pricing is a step function: monotonic, but it jumps by one package price at every package boundary.

## Time policy

- All billing time is UTC. A billing period is a calendar month in UTC, `[YYYY-MM-01T00:00Z, first day of the next month 00:00Z)`. Nothing depends on the time zone of the server process or of the database session; CI runs the whole suite under four time zones (`npm run test:tz`).
- Intervals are half-open everywhere – periods and usage queries: the start belongs to the interval, the end already to the next one, so every instant belongs to exactly one period.
- Every instant the API accepts carries an explicit offset (`Z` or `±hh:mm`) and is converted to UTC before the period is chosen. A timestamp without an offset is refused (found issue 16): it would be read in the time zone of the database session.

| Event time | Billing period | Why |
|---|---|---|
| `2026-11-30T23:59:59.999Z` | 2026-11 | before the end; the end is exclusive |
| `2026-12-01T00:00:00Z` | 2026-12 | the start is inclusive |
| `2026-12-01T01:30:00+02:00` | 2026-11 | = `2026-11-30T23:30Z` |
| `2026-11-30T20:00:00-05:00` | 2026-12 | = `2026-12-01T01:00Z` |
| `2028-02-29T12:00:00Z` | 2028-02 (29 days) | leap year |
| `2026-12-01T00:00:00` (no offset) | refused | ambiguous: its instant would depend on the database session |

Proration splits a monthly amount by whole UTC days of that specific month: `amount × days / days in the month`, rounded once, half away from zero, so a credit is the exact mirror of the matching charge. A segment `[from, to)` starts and ends at midnight UTC and stays inside one month.

| Plan change at | Old plan, base 3000 | New plan, base 3000 | Why |
|---|---|---|---|
| `2026-02-15T00:00Z` | credit −1500 (14/28) | charge 1500 (14/28) | February 2026 has 28 days |
| `2028-02-15T00:00Z` | credit −1552 (15/29 = −1551.72) | charge 1552 | leap February has 29 days |
| `2026-01-31T00:00Z` | credit −97 (1/31 = −96.77) | charge 97 | one day of a 31-day month |

How subscription bounds decide what a month bills (November 2026, 30 days; Starter base 4900, Growth base 9900):

| Subscription | November invoice | Why |
|---|---|---|
| Starter ends `2026-11-01T00:00Z` | none | the end is exclusive: no day of November is covered |
| Starter starts `2026-11-10T00:00Z` | charge 3430 (21/30) | only its own days |
| Starter ends `2026-11-21T00:00Z` | base 4900, credit −1633 (10/30 = −1633.33) | the unused days are credited |
| Starter → Growth at `2026-11-15T00:00Z` | base 4900, credit −2613 (16/30), charge 5280 (16/30) | each plan for its own days |
| events at `2026-11-14T23:59:59Z` and `2026-11-15T00:00:00Z` with that change | the first priced by Starter, the second by Growth | the change instant belongs to the new plan |

## Found issues

Defects found in the starter code. Each one has a test that failed on the starter code and passes after the fix; the history shows the failing test as its own commit, followed by the fix.

| Category (task 3.2) | Found issues |
|---|---|
| Ingestion under retries, concurrency and partly invalid batches | 14, 15 |
| Tenant boundaries on every access path | 9, 10 |
| Representing and computing money | 4, 7 |
| Billing period boundaries and dependence on the environment | 1, 3, 16 |
| Re-running billing and events that arrive after issuing | 17 |
| Proration when terms change mid-period | 5 |
| Webhook delivery: receiver failure, when delivery is recorded, signature check, allowed destinations | 6, 18, 19, 20 |
| Secrets in logs, API responses and the interface | 11, 12 |
| Query performance on large data | 21, 23 |
| Displaying untrusted data in the interface | 22 |
| Tests that pass whatever the behaviour their name claims | 2, 8, 13 |

### 1. The end of a billing period was billed in two periods

- **What:** `inPeriod` in `packages/billing-core/src/period.ts` checked `ts <= period.end`, and the usage query in `apps/api/src/events.service.ts` used `occurred_at <= $to`. The end of a period is the first instant of the next one, so an event at exactly `2026-12-01T00:00:00Z` belonged to both November and December.
- **Why it is dangerous:** the event is charged twice, once on each month's invoice. Batch producers often stamp events at round times such as midnight, so this is not a rare edge case.
- **Reproduce:** `packages/billing-core/test/period.spec.ts` – "excludes the next period start from the current period"; `apps/api/test/integration/billing-periods.spec.ts` – "counts an event at the next period's first instant only in the next period". Run `npm test`.
- **Fix:** periods are half-open, `[start, end)`: `inPeriod` uses `ts < end`, and the usage query uses `occurred_at < $to`.
- **Alternatives considered:** closed periods ending at `23:59:59.999` (an event at `23:59:59.9995` falls between two periods, and the bound depends on timestamp precision), or keeping `<=` and subtracting one millisecond from the end (the same problem).

### 2. A test passed whatever the code did

- **What:** the starter test "excludes the next period start from the current period" wrapped its assertion in `try/catch` and ignored the failure. It passed although the code did the opposite of its name (issue 1).
- **Why it is dangerous:** a green test that cannot fail gives false confidence and hid a double-billing bug.
- **Reproduce:** remove the `try/catch` (commit `test(billing-core): let the period-boundary test fail when the end is included`) and run `npm test` against the starter code: the test fails.
- **Fix:** the `try/catch` is removed; the test now fails if the end of a period is included, and passes after the fix of issue 1.
- **Alternatives considered:** deleting the test (loses the only check of the boundary).

### 3. The billed month depended on the server's time zone

- **What:** `periodFor` in `packages/billing-core/src/period.ts` built the month from local date fields (`new Date(year, month, 1)`), and the invoice run parsed `"2026-11"` as local time. On a server in `America/Los_Angeles` November ran from `2026-11-01T07:00Z` to `2026-12-01T08:00Z`.
- **Why it is dangerous:** the same events produce different invoices depending on where the API runs. Usage in the first hours of a month in UTC is billed in the previous month or not at all, and two API instances in different zones disagree about the same invoice.
- **Reproduce:** `packages/billing-core/test/period.spec.ts` – "puts an instant into its UTC calendar month"; `apps/api/test/integration/billing-periods.spec.ts` – "bills the first and last minutes of the month in that month whatever the server time zone". The tests pass under `TZ=UTC`, where local time and UTC coincide, and fail on the starter code under any zone whose UTC offset is not zero at the start of the month (zones such as `Europe/London` sit at UTC in November and pass too): `TZ=America/Los_Angeles npm test` (or `npm run test:tz`, which CI runs).
- **Fix:** periods are computed with UTC date functions only; the invoice run uses `monthPeriod("YYYY-MM")`, which validates the month and builds the UTC period directly.
- **Alternatives considered:** pinning the process to `TZ=UTC` in Docker and CI (hides the bug instead of removing it, and breaks again on any machine without that setting); a time zone per tenant (optional in the task and not done here; it would change what "a month" means per tenant, not remove the dependency on the server zone).

### 4. Usage above the last tier was free

- **What:** `rateMeter` in `packages/billing-core/src/rating.ts` accepted graduated and volume rules whose tiers all have an upper bound. For a volume rule with tiers up to 1,000 units, 5,000 units matched no tier and were charged `0`; a graduated rule charged the first 1,000 units and ignored the rest. Missing prices fell back to `0` the same way.
- **Why it is dangerous:** real usage is billed as free without any error, and the customers with the most usage get the biggest discount. Nobody notices until revenue is reconciled.
- **Reproduce:** `packages/billing-core/test/rating.spec.ts` – "refuses a volume plan without an open-ended last tier" and "refuses a graduated plan without an open-ended last tier". Run `npm test`.
- **Fix:** `validateMeterRule` (`packages/billing-core/src/plan.ts`) rejects a rule that cannot be rated correctly: graduated and volume tiers need strictly increasing positive bounds and an open-ended last tier, prices must be non-negative decimals, a package size must be positive, and the model must be known. `rateMeter` validates the rule before rating; the error names the offending field.
- **Alternatives considered:** charging usage above the last bound at the last tier's price (guesses a price the tenant never defined); validating only when a plan is saved (plans are not created through the API yet, and rating must not trust stored data either, so the rule is checked every time it is rated).

### 5. Proration assumed a 30-day month

- **What:** `prorate` in `packages/billing-core/src/proration.ts` divided by a fixed 30 days and rounded partial days up (`Math.ceil`), then rounded the amount with floating-point arithmetic.
- **Why it is dangerous:** every month that is not 30 days long is billed wrongly. Half of February 2026 (14 of 28 days) of 3000 came out as 1400 instead of 1500, a whole January of 3100 as 3203 – more than the full monthly fee – and a whole leap February of 2900 as 2803. A credit of half a cent became 0 while the matching charge became 1, so credits and charges did not mirror each other.
- **Reproduce:** `packages/billing-core/test/proration.spec.ts` – "prorates by the exact days of the month", "credits unused days as the exact mirror of the charge", "rounds half a cent away from zero for charges and credits alike". Run `npm test`.
- **Fix:** the share is `amount × days / days in that UTC month`, computed on integers and rounded once, half away from zero. Segments must start and end at midnight UTC inside one month; anything else is rejected instead of producing a silently wrong amount.
- **Alternatives considered:** prorating by seconds (exact, but gives fractions of a day that customers and the task's "days of the specific month" do not expect); an average month of 30.44 days (still wrong for every real month).

### 6. Webhook signatures were compared in variable time

- **What:** `verify` in `packages/billing-core/src/signing.ts` compared the expected HMAC with the received one using `===`, which stops at the first differing character.
- **Why it is dangerous:** the response time of a receiver that uses this helper depends on how many leading characters of a forged signature are right. With enough requests an attacker can learn a valid signature for a body of their choice byte by byte, without knowing the secret.
- **Reproduce:** `packages/billing-core/test/signing.spec.ts` – "compares signatures in constant time" (checks that `crypto.timingSafeEqual` is used; timing itself is too noisy for a reliable unit test). Run `npm test`.
- **Fix:** the received signature must be 64 hex characters, otherwise `verify` returns `false`; both values are decoded and compared with `crypto.timingSafeEqual`. The format check comes first because `Buffer.from(x, 'hex')` silently stops at the first non-hex character.
- **Alternatives considered:** comparing HMACs of both values with a random key ("double HMAC"; also constant time, but harder to read and needs a key); a hand-written XOR loop (easy to get wrong, and the JIT may short-circuit it).

### 7. Money was computed with binary floats

- **What:** `rateMeter` multiplied float quantities by float dollar prices and rounded with `Math.round`; graduated tiers were rounded one by one. Usage was stored as `double precision` and summed in JavaScript, and invoice lines stored `double precision` quantities.
- **Why it is dangerous:** binary floats cannot represent most decimal prices and quantities. 1.005 units at $1 is exactly 100.5 cents, but the float product is 100.49999999999999, billed as 100 instead of 101; 0.1 + 0.2 GB is reported and invoiced as 0.30000000000000004 GB; two half-cent tiers are billed 2 cents instead of 1. Results depend on the order of operations, so the same usage can produce different invoices, and the invoice cannot be defended to an accountant.
- **Reproduce:** `packages/billing-core/test/rating.spec.ts` – "rounds per-unit charges to whole cents", "rounds a graduated line once, not per tier"; `apps/api/test/integration/money.spec.ts` – "sums fractional usage exactly", "stores the exact quantity on the invoice line". Run `npm test`. The red commit sent the quantities as JSON numbers, the only form the starter took; the tests now send decimal strings (see Fix).
- **Fix:** see the rounding policy above. `billing-core` rates with exact decimal arithmetic on scaled `BigInt` integers and rounds once per line, half away from zero. Migration `0002_exact_quantities.sql` changes `usage_events.quantity` to `numeric(20,6)` and `invoice_lines.quantity` to `numeric`, and rewrites stored plan prices from JSON numbers to decimal strings (jsonb keeps numbers exact, so the text is the price that was written). Usage is summed in SQL on `numeric`. Ingestion accepts quantities only as decimal strings with at most 14 integer and 6 fractional digits, the range of the column, and rejects anything else (`invalid_quantity`) instead of storing a changed value (1e-7 would be stored as 0) or failing on overflow; for the same reason the migration stops, rather than rounds, if a stored quantity does not fit. Since then: a JSON number was first still accepted when its double had at most 15 significant digits, but the check sees a JSON number only after JSON parsing has made it a double, so a number with more digits than a double holds arrived already changed and was accepted as that (`12345678901234.000001` was stored as `12345678901234`, while the same text sent as a string is stored exactly). JSON numbers are now rejected; reproduced by `apps/api/test/event-validation.spec.ts` – "rejects the JSON number %s instead of storing it changed" and `apps/api/test/integration/money.spec.ts` – "refuses the JSON quantity %s …".
- **Alternatives considered:** a decimal library such as `decimal.js` (correct, but a dependency for a few operations that `BigInt` covers); integer micro-dollars everywhere (fixes the precision but limits prices to six decimals and still needs a rounding policy); floats rounded "carefully" (the error is in the representation, rounding later cannot remove it). For JSON number quantities: accepting those whose double has at most 15 significant digits (cannot tell a changed number from an exact one); reading the raw number text with a `JSON.parse` reviver (exact, but it changes body parsing for every route and made it far slower before authentication); rejecting numbers (chosen: exact and free, but a client that sends numbers must send strings).

### 8. A rounding test exercised no rounding

- **What:** the starter test "rounds per-unit charges to whole cents" rated 3 units at $0.50, exactly 150 cents. Any rounding – or none – passed it.
- **Why it is dangerous:** the test name promised that rounding was checked, so the float defect (issue 7) went unnoticed.
- **Reproduce:** the corrected test (commit `test(billing-core): pin half-cent rounding and exact fractional usage`) fails on the starter arithmetic with 100 instead of 101.
- **Fix:** the test now rates 1.005 units at $1 (exactly half a cent over 100) and 0.3 GB at $0.023 (0.69 cents), so it checks both the precision and the rounding rule.
- **Alternatives considered:** keeping the old case next to the new ones (it checks nothing a whole-cent case does not already check).

### 9. Any tenant could read any invoice

- **What:** `InvoiceService.get` in `apps/api/src/invoice.service.ts` took the caller's tenant id and ignored it (`get(_tenantId, id)`), selecting the invoice by `id` alone. `GET /v1/invoices/:id` returned another tenant's invoice, lines included.
- **Why it is dangerous:** invoice ids are sequential, so any tenant could read every other tenant's customers, usage and amounts by counting from 1.
- **Reproduce:** `apps/api/test/integration/tenant-isolation.spec.ts` – "does not show one tenant's invoice to another" (Globex requests an Acme invoice). Run `npm test`; on the starter code it gets 200 instead of 404. The red test alone is commit `test(api): show that one tenant can read another tenant's invoice`.
- **Fix:** the invoice is selected by tenant and id; its lines are read only after that. Another tenant's invoice answers 404, the same as a missing one, so the response does not reveal that the id exists.
- **Alternatives considered:** answering 403 for another tenant's invoice (confirms the id exists); random invoice ids instead of sequential ones (makes guessing harder but leaves the missing check in place).

### 10. Usage could be recorded for another tenant's customer

- **What:** `POST /v1/events` checked only that `customerId` looked like a UUID. A tenant could record usage for a customer of another tenant, or for a customer that does not exist, and the event was stored under the caller's tenant. Nothing in the schema tied an event's customer to its tenant: `usage_events` had no foreign key at all.
- **Why it is dangerous:** usage crosses the tenant boundary on the write path. Events pointing at another tenant's customer mix two tenants' data in one place, and events for customers that do not exist are accepted but can never be billed – the producer believes they were counted.
- **Reproduce:** `apps/api/test/integration/tenant-isolation.spec.ts` – "refuses usage for a customer the caller does not have (another tenant's customer)" and "(a customer that does not exist)". Run `npm test`; on the starter code the request is accepted with 201. The red test alone is commit `test(api): show that usage can be recorded for another tenant's customer`.
- **Fix:** in code, ingestion loads the caller's customers among the batch's ids in one query and rejects an event with an unknown customer – the same answer for another tenant's customer and for a missing one, so it does not reveal which ids exist. (The answer was HTTP 400 `events[i]: unknown customer` for the whole batch; since found issue 15 it is the event's own result, `rejected` with reason `unknown_customer`.) In the database, migration `0003_tenant_foreign_keys.sql` adds tenant-consistent foreign keys: `usage_events`, `subscriptions` and `invoices` reference `customers (tenant_id, id)`, subscriptions reference `plans (tenant_id, id)`, and `invoice_lines` gets its own `tenant_id` and references `invoices (tenant_id, id)`. A row can therefore only point at a parent of its own tenant, whatever the code does. The migration refuses to run if existing rows already cross tenants, instead of deleting them.
- **Alternatives considered:** only the code check (a later code path could forget it); single-column foreign keys to `customers (id)` (catch missing customers but not another tenant's); relying on row-level security (it checks the row's own `tenant_id`, which here is the caller's – it cannot see that the referenced customer belongs to someone else).

### 11. Request logs contained API keys

- **What:** `apps/api/src/logging.interceptor.ts` logged every request as `{ method, url, headers, ms }`. The headers included `x-api-key`, and also `authorization` and `cookie` when a client sent them; the URL included the query string.
- **Why it is dangerous:** anyone who can read the logs – a log pipeline, a support engineer, a leaked log file – gets working API keys of every tenant and can act as that tenant. Logs are kept longer and copied further than the database.
- **Reproduce:** `apps/api/test/integration/request-log.spec.ts` – "never writes credentials to the request log" (captures everything written to stdout/stderr during an authenticated and a rejected request). Run `npm test`; on the starter code the output contains the demo key, the bearer token, the cookie and the query string. The red test alone is commit `test(api): show that request logs contain API keys and other headers`.
- **Fix:** the interceptor is replaced by middleware that writes one JSON line per request with an allow-list of fields: `method`, `path` (without the query string), `status`, `durationMs`, `tenantId` (when the key was accepted) and `requestId`. Headers, query strings and bodies are never logged. Because it is middleware, it also logs requests the API key check rejects, which the interceptor never saw. The request id is taken from an incoming `x-request-id` header only if it matches `[A-Za-z0-9._-]{1,64}`, otherwise generated, and is returned in the `x-request-id` response header. Since then the log has moved ahead of every other middleware and gained `route` and `aborted` (see [Logs](#logs)).
- **Alternatives considered:** keeping the headers and masking known secret headers (a deny-list misses the next header that carries a secret); logging the full URL (clients sometimes put keys in the query string).

### 12. The API returned every webhook secret

- **What:** `GET /v1/webhooks` selected `id, url, secret` for each endpoint and returned the signing secrets of all the tenant's endpoints on every call; `POST /v1/webhooks` echoed the secret back. The dashboard page `apps/web/app/webhooks/page.tsx` rendered them permanently next to each URL.
- **Why it is dangerous:** the secret is what lets a receiver trust a delivery. Anyone who sees the list – a browser extension, a shared screen, a proxy log, an API key with read access – can forge webhooks that the tenant's systems accept as genuine invoices.
- **Reproduce:** `apps/api/test/integration/webhook-secrets.spec.ts` – "does not return endpoint secrets when listing endpoints". Run `npm test`; on the starter code the list contains `secret`. The red test alone is commit `test(api): show that webhook secrets are returned by the API`.
- **Fix:** the API returns only `id` and `url` when it lists endpoints, and the dashboard no longer shows secrets. Since then the server generates each secret and returns it once, in the response that creates the endpoint, and stores it encrypted (see Webhook secrets).
- **Alternatives considered:** masking the secret (`whsec_…abcd`) in the list (still a partial leak and no use to anyone); returning it only to some keys (there are no roles, and the secret is not needed after creation).

### 13. The concurrency test never ran anything concurrently

- **What:** `apps/api/test/events.spec.ts` – "is idempotent under concurrent submissions of the same key" called `ingest` twice, one after the other, against a JavaScript array standing in for the database. The second call always saw the first call's row, so the test passed whatever the service did under real concurrency.
- **Why it is dangerous:** the test's name promised the guarantee the system is sold on – every event counted once – while proving nothing about it. It stayed green with the race described in found issue 14 in the code.
- **Reproduce:** the moved test in `apps/api/test/integration/ingestion-idempotency.spec.ts` sends 40 identical requests at once through the HTTP API to a real Postgres; on the starter code it fails, storing between 20 and 40 copies of the event in our runs. The corrected test alone is commit `test(events): exercise concurrent duplicate submissions on real Postgres`, which is also the failing test of found issue 14.
- **Fix:** the test moved from the unit project to the integration project under the same name: real database, real HTTP requests, `Promise.all`. It asserts one stored row and exactly one reported acceptance across all responses.
- **Alternatives considered:** keeping a mock and firing the two calls with `Promise.all` (a mock answers whatever it was written to answer; the race lives in the database's isolation, not in JavaScript); a stress script outside the test suite (would not run in CI).

### 14. Concurrent retries stored the same event several times

- **What:** `EventsService.ingest` checked whether an idempotency key existed with a `SELECT` and then inserted it in a separate statement, and `usage_events` had only a non-unique index on `(tenant_id, idempotency_key)`. Requests carrying the same key at the same time all passed the check before any of them inserted.
- **Why it is dangerous:** retries are how producers deal with timeouts, and they arrive together. Every extra copy is billed: 40 concurrent retries of one event charged up to 40 times its usage.
- **Reproduce:** `apps/api/test/integration/ingestion-idempotency.spec.ts` – "is idempotent under concurrent submissions of the same key" and "refuses a second event with the same idempotency key in the database" (two plain inserts as the application role). Run `npm test`; on the starter code the first stores 20 to 40 rows and the second insert succeeds. The red tests alone are commit `test(events): exercise concurrent duplicate submissions on real Postgres`.
- **Fix:** migration `0007_unique_idempotency_keys.sql` replaces the index with `UNIQUE (tenant_id, idempotency_key)`, so the database refuses a second row for a key whatever the code does. Ingestion inserts with `ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`: of any number of racing inserts exactly one stores the row, the others wait for it to commit and insert nothing, and are reported as duplicates. The migration refuses to run if events already share a key, instead of deleting copies that may already be billed; the query that lists them is in the migration file.
- **Alternatives considered:** a transaction around check-then-insert (under `READ COMMITTED` two transactions still both see no row; under `SERIALIZABLE` one fails and must be retried); an advisory lock per key (works only as long as every writer takes it – the database would not enforce it); a unique constraint without `ON CONFLICT` (correct, but the losing request fails with a unique violation instead of a duplicate answer – checked: with the starter's check-then-insert and the new constraint the concurrent test gets HTTP 500).

### 15. A rejected batch kept the events before the bad one

- **What:** `POST /v1/events` wrote each event in its own transaction while walking through the batch. When it met an invalid event (a non-positive quantity, an unknown customer) it answered HTTP 400 for the whole batch – but the events before it were already committed. A database failure halfway through (a lost connection, a crash) left the same kind of partial batch behind an HTTP 500.
- **Why it is dangerous:** the response says "nothing was applied", so a client fixes the bad event and sends the batch again. Under new idempotency keys the first part is then counted twice; under the old keys the client cannot tell which events were kept. Either way the record of usage stops matching what the client believes it sent.
- **Reproduce:** `apps/api/test/integration/ingestion-batches.spec.ts` – "stores only the events it reports as accepted" (invalid quantity, unknown customer) and "writes nothing when the database fails in the middle of a batch" (a test trigger fails the second insert). Run `npm test`; on the code before the fix the first event of each batch is stored while the response reports none. The red tests alone are commit `test(events): show that a rejected batch leaves earlier events stored`.
- **Fix:** a batch is applied in one transaction and answered event by event. Every event is validated first; then, in one tenant transaction, the customers are checked and all remaining events are inserted with one statement (`INSERT … SELECT … FROM unnest(…) ORDER BY idempotency_key ON CONFLICT DO NOTHING RETURNING idempotency_key`). Any failure rolls back the whole batch and answers 500; a retry is safe because of the unique idempotency keys. The response (HTTP 200) has one result per event, in input order – `accepted`, `duplicate` or `rejected` with a reason such as `invalid_quantity` or `unknown_customer` – plus counters. An invalid event no longer stops the others. Inserting in key order gives concurrent batches the same lock order, so batches sharing keys cannot deadlock.
- **Alternatives considered:** all-or-nothing – reject the whole batch if any event is invalid (one bad event from a machine producer blocks its whole stream, and some reasons depend on server state the client cannot fix before retrying, so the batch could be stuck forever); keeping per-event transactions and reporting which ones were written (a crash between them still leaves a batch half-applied with no response at all).

### 16. A timestamp without an offset meant whatever the database session said

- **What:** `occurredAt` was checked only with JavaScript's `Date.parse`, which accepts `2026-11-30T23:30:00` without an offset (and reads it in the server process's time zone). Postgres then stored the same text in the time zone of the database session. One input meant different instants depending on how a server and its connection were configured.
- **Why it is dangerous:** the instant decides the billing period. With a session in `Pacific/Kiritimati` (UTC+14) the event above is stored as `2026-11-30T09:30Z`, with a session in UTC as `23:30Z`; near a month boundary the same event is billed in different months by differently configured instances, and the README's promise that nothing depends on the time zone was false.
- **Reproduce:** `apps/api/test/integration/ingestion-time.spec.ts` – "does not let the database session time zone decide when an event happened" sends the same naive timestamp through two connections whose sessions use UTC and `Pacific/Kiritimati`. Run `npm test`; on the code before the fix two different instants, 14 hours apart, are stored. The red test alone is commit `test(events): show that a timestamp without an offset depends on the database session`.
- **Fix:** `occurredAt` must be an RFC 3339 date-time with an explicit offset (`Z` or `±hh:mm`), checked by `isInstant` in `apps/api/src/instant.ts` without `Date.parse`: real calendar dates only (no 30 February), no leap seconds, at most six fractional digits (Postgres keeps microseconds; more are refused, not rounded), years 0001–9999 and offsets within ±14:00, so every accepted value is stored by Postgres exactly and nothing a client sends can fail the batch's statement. Anything else is the event's own result `rejected` / `invalid_occurred_at`. The client's text is passed to Postgres unchanged, so the offset it carries decides the instant.
- **Alternatives considered:** reading a naive timestamp as UTC (silently guesses what the producer meant – a producer sending local time would be billed hours off without any signal); pinning the database session to UTC (fixes this server but still guesses the producer's meaning, and the next configuration mistake brings the problem back).

### 17. Every billing run invoiced the month again

- **What:** `InvoiceService.run` inserted a new invoice for every subscribed customer each time it ran, and nothing in the schema limited invoices per customer and period. It also wrote the invoice, each line and the outbox message in separate transactions.
- **Why it is dangerous:** a retried request, a double click or two schedulers bill the whole month twice; ten parallel runs created ten invoices. Re-running after a late event – the obvious way to bill it – charged the base fee and all usage of the month a second time: 150,000 calls invoiced at 16,400 cents, then 50,000 late calls and a re-run added a second invoice of 27,900 cents for all 200,000 – 44,300 billed instead of 27,900. A failure in the middle of a customer left an invoice without its lines or without its webhook message.
- **Reproduce:** `apps/api/test/integration/invoice-runs.spec.ts` – "issues one invoice per customer and month however often billing runs" (three runs), "… under parallel runs" (ten concurrent requests), "does not bill a month again when billing re-runs after a late event", "refuses a second invoice for the same customer and month in the database" (two plain inserts as the application role) and "leaves no partial document when a run fails" (a test trigger fails one customer's outbox insert). Run `npm test`; on the starter code they find 3 and 10 invoices, two base fees, an accepted second insert, and an invoice without its outbox message. The red tests alone are commit `test(invoices): show that billing runs create duplicate invoices`.
- **Fix:** migration `0010_one_invoice_per_period.sql` adds a unique index on `(tenant_id, customer_id, period_start)` and a check that every period is exactly one UTC calendar month, so a period cannot be written differently to slip past the index. Each customer's invoice is written in one transaction – usage, invoice, lines, outbox message – with `INSERT … ON CONFLICT DO NOTHING`: of any number of racing runs exactly one stores the invoice, the others wait for it and leave it as it is. A failure rolls back only that customer's document; customers already done stay done and a re-run completes the rest. The migration refuses to run if a customer already has two invoices for a period, or a period that is not a UTC month (possible with the starter's server-time periods, found issue 3), instead of deleting invoices that may have been sent; the query that lists duplicates is in the migration file. A re-run no longer bills a late event twice; it is billed once, on an adjustment of the issued invoice (task 3.3.4).
- **Alternatives considered:** checking for an existing invoice before inserting (concurrent runs all pass the check, as with found issue 14); an advisory lock per customer and period alone (protects only writers that take it; the database would still accept a second invoice); one transaction for the whole run (one failing customer would roll back every other customer's invoice, and locks would be held for the length of the run).

### 18. A refused webhook delivery was lost

- **What:** the dispatcher set `outbox.delivered_at` – the record that a message was delivered – before sending it, sent it to every endpoint of the tenant, and only logged a non-2xx answer or a connection error. Nothing recorded that a delivery had failed.
- **Why it is dangerous:** a receiver that was down for a moment, answered 500 or timed out at a proxy never got the message – an issued invoice, an adjustment or a void the customer's system never learned about, and nothing showed that it was missing. A failure was not even tied to an endpoint: retrying one failing receiver could only mean sending the message again to every endpoint, including those that had processed it.
- **Reproduce:** `apps/api/test/integration/webhook-delivery.spec.ts` – "keeps a message the receiver refused and delivers it on a later attempt" (the receiver answers 500, then 200), "keeps a message when the receiver cannot be reached" (it closes the connection, then answers 200) and "a failing endpoint does not make another endpoint receive the message again". On the starter code each receiver gets the message once and never again ("Expected length: 2, Received length: 1"). The red tests alone are commit `test(webhooks): show that a refused delivery is lost`.
- **Fix:** migration `0015_webhook_deliveries.sql` adds `webhook_deliveries`, one row per message and endpoint. A trigger on `outbox` creates them in the transaction that writes the message, so a message and its deliveries commit together whoever writes it; an endpoint added later does not receive older messages. The dispatcher (`WebhookDispatcher`, apart from the endpoint API) works this queue: a delivery becomes `succeeded` only after a 2xx answer; any other answer, a connection error or a secret that cannot be decrypted is recorded on that delivery (`attempts`, `last_error`, `http_status`) and it is retried after an exponential backoff with jitter – between 30 and 60 seconds after the first failure, doubling up to an hour. Each endpoint's delivery is retried on its own. Composite foreign keys keep a delivery, its message and its endpoint in one tenant. The worker role may change deliveries but no longer the outbox, which it only reads. An attempt limit, overlapping dispatchers and receivers that never answer are handled separately (found issues 19 and 20, task 3.3.6).
- **Alternatives considered:** marking the message delivered after sending (one failing endpoint still holds back or repeats the message for every other endpoint, and a crash between sending and marking repeats it everywhere); a status per message with a list of the endpoints already done (the list must be rewritten on every attempt and cannot carry a schedule or error per endpoint); creating deliveries in application code when a message is written (every writer – billing runs, adjustments, voids, a script – must remember it, and a writer that forgets loses messages silently); a message broker (a second system to run, and the message would no longer commit in the transaction that issues the invoice).

### 19. One dispatcher sent the same webhook twice

- **What:** the dispatcher ran on `setInterval`, which starts a pass every `DISPATCH_INTERVAL_MS` (2 seconds) whether or not the previous pass has finished, and a request to a receiver had no deadline. Each pass read up to 50 undelivered messages and then marked them one by one just before sending; the mark was an unconditional `UPDATE`, so it did not notice that another pass had already taken the message.
- **Why it is dangerous:** one receiver that answers in more than two seconds is enough. The next pass starts while the first is still sending, reads the messages the first pass has not reached yet, and both passes send them: the customer's system is told twice that an invoice was issued, with nothing in the message to tell the copies apart from two invoices. The same happens with a second API instance, at any speed. A receiver that never answers keeps passes piling up.
- **Reproduce:** `apps/api/test/integration/webhook-delivery.spec.ts` – "a dispatch that overlaps a slow one does not send a message again": two messages, a receiver that holds its first answer, a second pass meanwhile. The starter's dispatcher sends the second message twice (3 requests instead of 2); the deliveries of found issue 18, still unclaimed, send both messages twice (4 requests). The red test alone is commit `test(webhooks): show that overlapping dispatches send a message twice`.
- **Fix:** migration `0016_delivery_leases.sql` gives a delivery a lease – a random token and an expiry. A pass claims up to `WEBHOOK_BATCH_SIZE` (20) due deliveries in one statement that locks them with `FOR UPDATE SKIP LOCKED`, skips any under a valid lease and gives each a new 60-second lease; any number of dispatchers, in one process or several, therefore claim disjoint deliveries. It sends them outside any transaction, each under a deadline of `WEBHOOK_TIMEOUT_MS` (10 seconds) for connecting and the answer's status and headers, and records each result only while it still holds that token. A dispatcher that stalled past its lease cannot overwrite the result of the dispatcher that claimed the delivery after it; a dispatcher that died leaves its deliveries to be claimed again when their leases expire. The next pass starts only after the previous one finished, and stopping the process waits for the running pass. Since then the passes have become a pool of slots: a worker claims again as soon as one of its attempts finishes, with at most `WEBHOOK_ENDPOINT_CONCURRENCY` deliveries of one endpoint in flight across all workers (see task 3.3.6); the lease and the conditional recording are unchanged.
- **Alternatives considered:** an in-process guard against overlapping passes alone (no protection between instances); `FOR UPDATE` held for the length of the request (a transaction and a connection open for network time per delivery, and a dead receiver holds the row until the deadline); an advisory lock per delivery (released when the connection drops, but needs one connection per delivery in flight); a single dispatcher instance elected by lock (no parallelism, and the same duplicate when the leader stalls). The lease cannot rule out a second send when a dispatcher stalls longer than the lease minus the deadline (50 seconds) between sending and recording, or dies after the receiver accepted the message; receivers recognise the repetition by the message id (see the guarantees of webhook delivery).

### 20. Webhooks could be sent to internal addresses

- **What:** `POST /v1/webhooks` stored any string as the endpoint URL, and the dispatcher posted every message to it, following redirects.
- **Why it is dangerous:** any tenant could make the server send requests where only the server can reach: the cloud metadata service at `169.254.169.254` (on many hosts it hands out the machine's credentials), services on `localhost`, the database and other hosts of the private network. A redirect from a server the tenant controls reached the same places past any check of the stored URL, and a name can be pointed at an internal address after it was checked.
- **Reproduce:** `apps/api/test/integration/webhook-destinations.spec.ts` – "refuses an endpoint URL that could reach an internal service" (17 forms, among them `127.0.0.1` written as `2130706433` or `0x7f.1`, `localhost.` with a trailing dot, `[::ffff:127.0.0.1]` and the 6to4 form of a loopback address), "does not deliver to an internal address that is stored" (`127.0.0.1` and `localhost`) and "does not follow a redirect". On the starter code the endpoints are accepted with 201, the local receiver gets the message and the redirect target gets a request. The red tests alone are commit `test(webhooks): show that endpoints may target internal addresses`.
- **Fix:** `webhook-destination.ts` defines the forbidden networks – every block of the IANA IPv4 and IPv6 special-purpose registries that is not globally reachable (loopback, private, carrier-grade NAT, link-local, documentation, benchmarking, reserved, discard, IETF protocol assignments, segment routing and the rest), multicast, the deprecated site-local block, and every IPv6 form that embeds an IPv4 address (IPv4-mapped, -translated and -compatible, NAT64, 6to4, Teredo). Every globally reachable service block inside `2001::/23` (anycast services such as PCP and TURN, AMT, AS112, ORCHIDv2, drone tags) is refused with it, as no webhook receiver lives there. `test/webhook-destination.spec.ts` writes the registries out on their own and checks the first and last address of every block and every IPv6 form of the IPv4 ones, so a block missing from the list fails a test. An endpoint URL is checked when it is created: an absolute `https` URL without credentials, at most 2048 characters, whose host is neither `localhost` (or a name under it) nor a forbidden address in any notation the URL parser accepts; it is stored in its normal form. Names are not resolved then, because what they resolve to can change. The dispatcher checks again on every attempt, on the address it connects to: it sends with Node's `http`/`https` instead of `fetch`, with a `lookup` that resolves every address of the name and refuses the connection when any of them is forbidden, so the socket connects to the address that was checked; an IP literal, for which Node does not call `lookup`, is checked before connecting. Redirects are not followed; a 3xx counts as a failed attempt. Error details are reduced to a code (`forbidden_destination`, `dns_failed`, …) because they may name internal hosts. `WEBHOOK_ALLOW_HTTP` and `WEBHOOK_ALLOW_PRIVATE_ADDRESSES`, both `false` unless set to `true`, let development use a local receiver; the tests run with both on except where they test the checks.
- **Alternatives considered:** checking only the stored URL (a name can resolve to an internal address later, and a redirect leaves it); resolving the name, checking the addresses and then letting `fetch` resolve it again (a DNS server the tenant controls can answer differently the second time); following redirects and checking each hop (more code on the path an attacker controls, for receivers that can be configured with their final URL instead); an allow-list of hosts per tenant (operator work for every customer); an egress proxy or network policy that blocks internal destinations – the right additional layer in production, but outside this repository, so the application does not rely on it.

### 21. A customer's usage read every event of the tenant

- **What:** `GET /v1/customers/:id/usage` filters events by tenant, customer and time, but no index started with those columns: the only secondary index was `(tenant_id, idempotency_key)`. The starter fetched every matching row into Node and summed them there, and Postgres found them by reading the whole table. The daily aggregates of task 3.3.1 took whole UTC days off the raw events, but a range that starts or ends inside a day still reads those partial days from them, the same way.
- **Why it is dangerous:** the cost of one customer's query grows with the events of every other customer and tenant, not with the customer's own usage. On the 5-million-event bench data the starter read all 64,390 pages of `usage_events` (144.7 ms) to return 811 rows, and the billing run repeated that for every customer of every tenant; one large tenant slows everyone (task 3.2 names query performance on large data as a category). With aggregates the partial days of a range still read 71,434 pages (184 ms, parallel sequential scan) to find 20 events.
- **Reproduce:** the starter: `npm run bench:explain` on the starter schema (`bench/results/explain-before.txt`, query Q1). Now: `apps/api/test/integration/usage-performance.spec.ts` – "reads only the customer's own events for a range with partial days, however many events other customers have" runs the service's statement under `EXPLAIN (ANALYZE, BUFFERS)` next to 60,000 events of 300 other customers: before the fix it is a sequential scan of `usage_events` touching 862 buffers to return 12 events. The red test alone is commit `test(usage): show partial-day usage reading every event of the tenant`.
- **Fix:** whole UTC days come from the daily aggregates (task 3.3.1), and migration `0022_usage_events_by_customer.sql` adds the index `(tenant_id, customer_id, occurred_at)` for the partial days. The same range now reads 33 pages (0.35 ms) on the bench data; a whole month reads no events (its two edges are empty index ranges). The index is 282 MB on the bench data; inserting 200,000 events in one statement takes 2.9 s with it instead of 2.7 s.
- **Alternatives considered:** a covering index with `meter` and `quantity` (index-only scans, but about twice the size, for the at most two days of one customer an edge reads); hourly aggregates (partial hours would still need the raw events and the index); partitioning `usage_events` by month (prunes other months but still scans every customer of the month, and the unique idempotency key would have to include the partition key, see task 3.3.7); an index `(tenant_id, occurred_at)` (serves tenant-wide reports, not one customer).

### 22. A customer name was rendered as HTML

- **What:** the customers page of the dashboard inserted each customer's name with React's `dangerouslySetInnerHTML`, so the name was parsed as markup instead of shown as text. Names are written by the tenant through `POST /v1/customers`, which accepts any string.
- **Why it is dangerous:** stored cross-site scripting. Anyone who can create a customer – any holder of an API key of the tenant, or a tenant's own system that copies names from its users – can store a name such as `<img src=x onerror="…">`, and its script runs in the dashboard of every person who opens the page, with the API key the dashboard keeps in the browser within reach: it can read the key and call the API as that tenant. Task 3.2 names displaying untrusted data in the interface as a category; the starter makes no written claim about it, which is why this entry names the category.
- **Reproduce:** `apps/web/test/customers.spec.tsx` – "shows a customer name containing HTML as text" renders the page against a fake API that returns the name `<img src=x onerror="window.__xss=1">Acme`: on the starter page the list item contains an `img` element and the text is not found. The red test alone is commit `test(web): show that customer names are rendered as HTML`, which also adds the dashboard's component tests.
- **Fix:** the name is rendered as a React text child, which React escapes. The lint rule `react/no-danger` is an error for the whole dashboard, so `dangerouslySetInnerHTML` cannot come back unnoticed.
- **Alternatives considered:** sanitizing the HTML (for example with DOMPurify) – keeps an HTML surface where the product needs plain text, and a sanitizer bypass becomes a vulnerability; escaping names on the server when they are written – changes stored data and breaks every other consumer of the API, which would then show `&lt;img…`; refusing `<` and `>` in names – rejects legitimate names and does not protect any other tenant-entered field.

### 23. An invoice's lines were found by reading every line of every tenant

- **What:** the starter's `invoice_lines` had no index but its primary key, and `GET /v1/invoices/:id` read an invoice's lines with `WHERE invoice_id = $1`. The lines are still read that way – by tenant and invoice – by the invoice view, by the billing run each time it replaces a draft's lines, by an adjustment reading what was billed, by reconciliation, and by the database's own check that an issued invoice's total equals the sum of its lines (the trigger of migration 0011).
- **Why it is dangerous:** every such statement read the whole table, the lines of all tenants, so its cost grew with every invoice ever written rather than with the invoice asked for, and a billing run paid it at least once per customer, twice when it issues (the draft's lines replaced, then the check of the total): a year of a tenant with 10,000 customers is about 360,000 lines, and on a copy of that size, measured by hand with `EXPLAIN ANALYZE`, one invoice's lines took 30.6 ms instead of 0.4 ms – at least 15 s more for every 500 customers of a run (task 3.2 names query performance on large data as a category).
- **Reproduce:** `apps/api/test/integration/invoice-lines-performance.spec.ts` runs the service's statements under `EXPLAIN` as the application role next to 6,000 lines of 2,000 other invoices of two tenants: "reads an invoice's lines through an index, however many lines other invoices have" saw a sequential scan of `invoice_lines` touching 78 buffers to return one line, and "replaces a draft's lines on a rerun through an index" a sequential scan in the run's `DELETE`. The red test alone is commit `test(invoices): show invoice lines read by scanning every tenant's lines`.
- **Fix:** migration `0029_invoice_lines_by_invoice.sql` adds the index `(tenant_id, invoice_id)`. The same read now touches 6 buffers, and the run's `DELETE` uses the index too.
- **Alternatives considered:** an index on `invoice_id` alone (as selective, since ids are global, but `(tenant_id, invoice_id)` matches the composite foreign key to `invoices` and the tenant condition every query carries); keeping the lines inside the invoice row as JSON (a rewrite of the starter's model, and lines are queried by meter and kind); a covering index (the statements read whole lines, a few per invoice).

## Minor fixes

Defects too small for their own entry above:

- `GET /v1/customers/:id/usage` without `from`/`to`, or with values JavaScript could not parse, answered 500, and `POST /v1/invoices/run` with a month such as `2026-13` passed the format check and failed with 500. Both now answer 400 (`apps/api/test/integration/usage-query.spec.ts`).
- The dashboard's API client returned the body of any answer without looking at its status, so an error body reached code that expected a list and the page crashed (`.map` of an object); a network failure was an unhandled rejection. Errors now become an error state with the API's message and a retry, and 401 says the key was rejected (`apps/web/test/api.spec.ts`, `apps/web/test/customers.spec.tsx`).
- The dashboard formatted amounts with `Number(cents) / 100`, a binary float, so an amount beyond 2^53 cents was shown wrong (`9007199254740993` cents as $90071992547409.92). Amounts are now formatted from the decimal string with `BigInt` arithmetic (`apps/web/test/format.spec.ts`).
- `POST /v1/customers` with a name containing a NUL character answered 500 (Postgres refuses it in text); such names now get 400 like any name with a control character (`apps/api/test/integration/customers.spec.ts`).
- The demo seed checked only Acme for existing subscriptions and then inserted them for both tenants, so a database where only Globex had lost its subscription was never repaired. Each demo tenant is now checked on its own (`apps/api/test/integration/seed.spec.ts`).

## Changed tests

Tests of the starter code that were changed, and why:

- `packages/billing-core/test/rating.spec.ts` – prices and quantities are now written as decimal strings and amounts as `bigint` cents, because the billing-core interface changed to those types. Test names and asserted values are unchanged.
- `packages/billing-core/test/rating.spec.ts` – the body of "rounds per-unit charges to whole cents" rates 1.005 units at $1 and 0.3 GB at $0.023 instead of 3 units at $0.50, which needed no rounding (found issue 8).
- `packages/billing-core/test/period.spec.ts` – the `try/catch` around the assertion of "excludes the next period start from the current period" is removed; it made the test pass regardless of the result (found issue 2).
- `apps/api/test/events.spec.ts` – the mocked database now also answers the customer lookup that ingestion makes before writing (found issue 10); test names and assertions are unchanged.
- `apps/api/test/events.spec.ts` – the mocked database is now passed as `withTenant(tenantId, fn)` instead of a raw pool, because services no longer reach the pool; test names and assertions are unchanged.
- `apps/api/test/events.spec.ts` – "is idempotent under concurrent submissions of the same key" moved, under the same name, to `apps/api/test/integration/ingestion-idempotency.spec.ts`, where it runs concurrent requests against Postgres instead of sequential calls against a mock (found issue 13).
- `apps/api/test/events.spec.ts` – "rejects events with a non-positive quantity" asserts the event's own result (`rejected`, `invalid_quantity`) and that nothing reaches the database, instead of a thrown `BadRequestException`: a batch no longer fails as a whole for one bad event (found issue 15).
- `apps/api/test/events.spec.ts` – quantities are written as decimal strings (`'5'`, `'0'`) instead of JSON numbers, which are now rejected (found issue 7). With the number `0` the test still passed, but only because every number is refused, so a broken sign check would not have turned it red; with `'0'` it checks the sign again. Test name and assertions are unchanged.

## Dependencies

`npm audit --omit=dev` on the starter's dependencies reported 1 critical, 4 high and 4 moderate packages. Each advisory was checked against how this code uses the package; the ones a request could reach are fixed, the rest are listed below with the reason they do not apply.

**Fixed**

- **body-parser 1.20.4 – an anonymous request stopped the API** (GHSA-27r3-jxmh-p828, CVE-2026-111181). `@nestjs/platform-express` 10.4.22 pins body-parser to exactly 1.20.4. For a body sent with `content-encoding: gzip` it left the gunzip stream piped to the request after reading the body; bytes after the first gzip member then raised an error nothing handled, and the process exited just after sending the response. Bodies are read before routing, guards and the API key check, so every route was exposed (`/v1/events` with its 1 MB limit, the others with 100 kB). Reproduce: `POST /v1/events` with `content-type: application/json`, `content-encoding: gzip` and the body `gzip('{"events":[]}')`, one zero byte and 100,000 bytes of `X`: the client gets 401, then the API exits with `Z_DATA_ERROR`. `apps/api/test/integration/compressed-body.spec.ts` sends this to `/v1/events` and a 90 kB variant to `/v1/customers`; both failed on 1.20.4 with "incorrect header check" (commit `test(api): reproduce the API crash on a gzip body with trailing junk`). Fix: `overrides` in the root `package.json` moves every copy to 1.20.9, which also fixes GHSA-v422-hmwv-36x6. The `api` service in `docker-compose.yml` now restarts like the workers, so a process that dies for another reason does not leave the API down. Alternatives considered: refusing compressed bodies (`inflate: false`) – closes this path but breaks clients that gzip large event batches, and leaves the other fixes of 1.20.5–1.20.9 out; catching the stream's error in our own middleware – patches a library internal that the release already fixes; upgrading to NestJS 11 with body-parser 2 – a major upgrade for one fix.
- **next 14.2.15 → 14.2.35**, the last 14.x release: denial of service through Server Components and Server Actions requests (GHSA-mwv6-3258-q52c, GHSA-5j59-xgg2-r9c4, GHSA-7m27-7ghc-44w9), the middleware bypass through `x-middleware-subrequest` that would have served pages without the Content-Security-Policy (GHSA-f82v-jwr5-mffw), SSRF through middleware redirects (GHSA-4342-x723-ch2f), cache poisoning (GHSA-qpjv-v59x-3qc4) and the dev server's origin check (GHSA-3h52-269p-cp9r).
- **Image optimizer turned off** (`images: { unoptimized: true }` in `apps/web/next.config.js`). The dashboard renders no `next/image`, yet `/_next/image` fetched and decoded whatever image a request pointed it at. It now answers 404 with the not-found page (Next serves this route before the middleware runs, so that page has no Content-Security-Policy; it shows no input and has no actions), which takes the optimizer advisories out of reach: remote code execution through AVIF and SVG files (GHSA-2xp9-vwfh-vxw4, GHSA-2464-fhr4-w9xw), denial of service (GHSA-h64f-5h5j-jqjh, GHSA-9g9p-9gw9-jx7f), unbounded disk cache (GHSA-3x4c-7xq6-9pq8), and the cache key confusion and content injection fixed in 14.2.35 anyway (GHSA-g5qg-72qw-gw5v, GHSA-xv57-4mr9-wg8v).

**Still reported, not reachable here.** Next 14 is past its end of life and these are fixed only in Next 15.5/16 and Nest 11/12, majors left for later (see Not done).

| Package | Advisories | Why it does not apply |
|---|---|---|
| next | Server Function / Server Action deserialization and payload DoS, action ID disclosure, SSRF through actions (GHSA-h25m-26qc-wcjf, GHSA-q4gf-8mx6-v5v3, GHSA-8h8q-6873-q5fj, GHSA-m99w-x7hq-7vfj, GHSA-p3m5-59mp-jv5r, GHSA-4c39-4ccg-62r3, GHSA-955p-x3mx-jcvp, GHSA-89xv-2m56-2m9x) | The dashboard has no `'use server'` function, so its server action manifest is empty and Next answers a request with a `Next-Action` header with the not-found page before it decodes the body (checked against the running container). |
| next | Image optimizer (listed under Fixed) | `/_next/image` answers 404. |
| next | XSS through malformed CSP nonces (GHSA-ffhc-5mcf-pf4q), RSC and redirect cache poisoning (GHSA-wfc6-r584-vfw7, GHSA-vfv6-92ff-j949, GHSA-3g8h-86w9-wvmq) | Each needs a shared cache in front of the dashboard; there is none. The middleware also replaces any inbound `content-security-policy` request header with its own, and it never redirects. |
| next | Cross-client response injection (GHSA-pc58-hwjq-p385), response cache confusion (GHSA-68g3-v927-f742, GHSA-4633-3j49-mh5q) | The Next server makes no `fetch` and has no route handlers: every API call is made by the browser. |
| next | SSRF and request smuggling through rewrites and WebSocket upgrades (GHSA-p9j2-gv94-2wf4, GHSA-ggv3-7p47-pfv8, GHSA-c4j6-fc7j-m34r) | No `rewrites` or `redirects` in `next.config.js`; nothing is proxied. |
| next | Middleware bypass with i18n (GHSA-36qx-fr4f-26g5), XSS in `beforeInteractive` scripts (GHSA-gx5p-jg67-6x7h), RCE on Windows hosts (GHSA-p293-qw3h-jr36) | App Router without i18n; no `next/script`; the image runs Linux. |
| postcss (through next) | GHSA-qx2v-qp2m-jg93, GHSA-6g55-p6wh-862q, GHSA-fxqj-rqcc-2cmp, GHSA-r28c-9q8g-f849 | Runs only at build time, on the repository's own CSS. |
| multer (through @nestjs/platform-express) | Nine DoS and limit bypass advisories, GHSA-xf7r-hgr6-v32p and others | Multer runs only behind a file interceptor; the API has no upload route. |
| @nestjs/core | SSE event injection (GHSA-36xv-jgw5-4q75) | The API has no `@Sse()` route. |
| file-type (through @nestjs/common) | GHSA-5v7r-6r5c-r473, GHSA-j47w-4g3g-c36v | Used only by `FileTypeValidator`; the API validates no files. |
| qs 6.14.3 (through express) | `stringify` crashes (GHSA-q8mj-m7cp-5q26, GHSA-6pq8-jhm2-2vcw, GHSA-4mjr-xmp4-gh2g), `comma` array limit bypass (GHSA-x5fp-wj9c-mxmx) | The API never calls `qs.stringify`, and Express parses query strings without the `comma` option. body-parser's own copy is 6.16.3. |

## Not done / would do differently

Collected from the limits of the decisions above.

**Not done**
- A time zone per tenant (optional in the task): months are UTC for everyone (3.3.3).
- Retention: idempotency keys, events, outbox messages, deliveries and attempts are never deleted (3.3.1, 3.3.6, 3.3.7).
- Partitioning of `usage_events`: not needed at 5–8M events, and it would weaken the unique idempotency key (3.3.7).
- `POST /v1/invoices/run` bills a tenant inside the request; a large tenant needs a background job with a status endpoint (3.3.7). The month close already runs in the worker.
- `WEBHOOK_SECRET_KEY` cannot be rotated (it needs a key id per ciphertext and a re-encryption job), and API keys do not expire (3.3.5).
- The migration owner must be a superuser; a least-privilege owner is not tested (3.3.5).
- Dispatcher slots are shared, not reserved: when receivers that never answer hold every slot, a less busy tenant's delivery waits up to one attempt deadline (10 s) for one to free, longer when more such tenants wait than there are slots; a separate pool or a circuit breaker per endpoint is not built (3.3.6).
- Plan changes only at a future midnight UTC: no backdating and no credit notes (3.3.4).
- Months before a tenant's first close, and billing a voided month again, are started by hand (3.3.4).
- Rate limits are per API instance (3.3.1).
- Dashboard: no user accounts or sessions, no end-to-end browser tests, no live updates, no paging of customers (3.3.9).
- Major upgrades to Next 15.5 or 16 (needs React 19) and NestJS 11: `npm audit` keeps reporting advisories fixed only there, none of them reachable in this code (see Dependencies). Next 14 gets no more fixes, so the dashboard should move before it uses Server Actions, the image optimizer or a shared cache. The `body-parser` override in the root `package.json` goes with the NestJS upgrade, which brings body-parser 2.

**Would do differently**
- Design the schema for its final shape from the start – daily aggregates, deliveries per endpoint with leases, document kinds – instead of reshaping the starter's tables migration by migration; many of the 30 migrations change earlier ones.
- Put a thin server-side layer with a session cookie in front of the API for the dashboard, so the API key never reaches JavaScript; the policy and the text-only rendering limit the exposure, they do not remove it.
- Run billing and reconciliation as jobs from the beginning (a table of runs, claimed like deliveries), so the API never holds a request open for a whole tenant.
- Load-test ingestion before settling on aggregates updated in the ingest transaction: the tail at high rates is the queue on shared aggregate rows (see Load test), and a table of deltas folded in by the worker is the way out if that matters more than aggregates being current when the events commit.

## Checks

    npm run lint && npm run typecheck && npm test

This needs Postgres (`docker compose up -d postgres`).

- `npm test` also runs the dashboard's component tests (`apps/web/test`, Jest and Testing Library in jsdom, no API or browser needed).
- `npm run test:unit` runs without a database.
- `npm run test:integration` runs only the database-backed tests.
- `npm run test:tz` runs the whole suite under UTC, America/Los_Angeles, Asia/Kathmandu and Pacific/Kiritimati; CI runs the same command.

Integration tests run against throw-away databases (one per test or per test file), cloned from a migrated template, and the Postgres session time zone follows the process `TZ`.
