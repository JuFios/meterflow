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

## Time policy

- All billing time is UTC. A billing period is a calendar month in UTC, `[YYYY-MM-01T00:00Z, first day of the next month 00:00Z)`. Nothing depends on the time zone of the server process or of the database session; CI runs the whole suite under four time zones (`npm run test:tz`).
- Intervals are half-open everywhere – periods and usage queries: the start belongs to the interval, the end already to the next one, so every instant belongs to exactly one period.
- Instants with an offset are converted to UTC before the period is chosen.

| Event time | Billing period | Why |
|---|---|---|
| `2026-11-30T23:59:59.999Z` | 2026-11 | before the end; the end is exclusive |
| `2026-12-01T00:00:00Z` | 2026-12 | the start is inclusive |
| `2026-12-01T01:30:00+02:00` | 2026-11 | = `2026-11-30T23:30Z` |
| `2026-11-30T20:00:00-05:00` | 2026-12 | = `2026-12-01T01:00Z` |
| `2028-02-29T12:00:00Z` | 2028-02 (29 days) | leap year |

Proration splits a monthly amount by whole UTC days of that specific month: `amount × days / days in the month`, rounded once, half away from zero, so a credit is the exact mirror of the matching charge. A segment `[from, to)` starts and ends at midnight UTC and stays inside one month.

| Plan change at | Old plan, base 3000 | New plan, base 3000 | Why |
|---|---|---|---|
| `2026-02-15T00:00Z` | credit −1500 (14/28) | charge 1500 (14/28) | February 2026 has 28 days |
| `2028-02-15T00:00Z` | credit −1552 (15/29 = −1551.72) | charge 1552 | leap February has 29 days |
| `2026-01-31T00:00Z` | credit −97 (1/31 = −96.77) | charge 97 | one day of a 31-day month |

## Found issues

Defects found in the starter code. Each one has a test that failed on the starter code and passes after the fix; the history shows the failing test as its own commit, followed by the fix.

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

## Changed tests

Existing tests changed in this repository, and why:

- `packages/billing-core/test/rating.spec.ts` – prices and quantities are now written as decimal strings and amounts as `bigint` cents, because the billing-core interface changed to those types. Test names and asserted values are unchanged.
- `apps/api/test/integration/baseline.spec.ts` – usage totals are now decimal strings (`'5'` instead of `5`), for the same interface change.
- `packages/billing-core/test/period.spec.ts` – the `try/catch` around the assertion of "excludes the next period start from the current period" is removed; it made the test pass regardless of the result (found issue 2).

## Checks

    npm run lint && npm run typecheck && npm test

This needs Postgres (`docker compose up -d postgres`).

- `npm run test:unit` runs without a database.
- `npm run test:integration` runs only the database-backed tests.
- `npm run test:tz` runs the whole suite under UTC, America/Los_Angeles, Asia/Kathmandu and Pacific/Kiritimati; CI runs the same command.

Integration tests run against throw-away databases (one per test or per test file), cloned from a migrated template, and the Postgres session time zone follows the process `TZ`.

## Your task

See `ЗАВДАННЯ.md`.
