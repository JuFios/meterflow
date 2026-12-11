// Ingestion load test: POST /v1/events batches at a fixed arrival rate against the bench database
// (npm run bench:seed). Run with npm run bench:load (or bench:load:hot); see the README's load test section.
//
// Environment: BASE_URL, RATE (batches per second, default 50), BATCH (events per batch, default 100),
// DURATION (default 60s), RETRY_SHARE (share of batches sent a second time, default 0.05: their events must come
// back duplicate), HOT=1 (every event goes to one customer, meter and day, so every insert updates the same daily
// aggregate row), OUT (summary file under /results, default load-ingest-[hot-]<RATE>.json), API_KEYS (the two tenants'
// keys, comma-separated, for an API seeded with other demo keys), EXPECTED_STATUS (default 200) and NUMERIC_QUANTITY=1
// (send quantities as JSON numbers, as the starter API requires; this API takes only exact decimal strings).
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://api:3001';
const RATE = Number(__ENV.RATE || 50);
const BATCH = Number(__ENV.BATCH || 100);
const DURATION = __ENV.DURATION || '60s';
const RETRY_SHARE = Number(__ENV.RETRY_SHARE || 0.05);
const HOT = __ENV.HOT === '1';
const OUT = __ENV.OUT || `load-ingest-${HOT ? 'hot-' : ''}${RATE}.json`;
const CUSTOMERS = 500;
const EXPECTED_STATUS = Number(__ENV.EXPECTED_STATUS || 200);
const QUANTITY = __ENV.NUMERIC_QUANTITY === '1' ? 1 : '1';

// The demo keys every database seeded with SEED_DEMO=true has (apps/api/src/seed.ts); never real credentials.
const KEYS = __ENV.API_KEYS
  ? __ENV.API_KEYS.split(',')
  : [`mf_acacacacacac0001_${'0123456789abcdef'.repeat(4)}`, `mf_6b6b6b6b6b6b0002_${'fedcba9876543210'.repeat(4)}`];
const TENANTS = [
  { short: 'acme', key: KEYS[0] },
  { short: 'globex', key: KEYS[1] },
];

const accepted = new Counter('events_accepted');
const duplicates = new Counter('events_duplicate');
const unexpected = new Counter('events_unexpected');

export const options = {
  scenarios: {
    ingest: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: Math.max(10, RATE),
      maxVUs: Math.max(50, RATE * 4),
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    events_unexpected: ['count==0'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function customerId(tenant, n) {
  const h = crypto.md5(`bench-${tenant}-${n}`, 'hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Instants in the current UTC month, at most a day back, so no event lands in a month that is already invoiced.
function occurredAt(i) {
  const now = Date.now();
  const monthStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
  const from = Math.max(monthStart, now - 86_400_000);
  if (HOT) return new Date(from).toISOString();
  return new Date(from + ((i * 7919) % Math.max(1, now - from - 60_000))).toISOString();
}

const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function batch(tenant, seq) {
  const events = [];
  for (let i = 0; i < BATCH; i++) {
    const n = HOT ? 1 : 1 + ((seq * BATCH + i) % CUSTOMERS);
    events.push({
      idempotencyKey: `load-${runId}-${__VU}-${seq}-${i}`,
      customerId: customerId(tenant.short, n),
      meter: 'api_calls',
      quantity: QUANTITY,
      occurredAt: occurredAt(seq * BATCH + i),
    });
  }
  return events;
}

function send(tenant, events) {
  return http.post(`${BASE_URL}/v1/events`, JSON.stringify({ events }), {
    headers: { 'content-type': 'application/json', 'x-api-key': tenant.key },
    tags: { name: 'POST /v1/events' },
  });
}

export default function () {
  const seq = __ITER;
  const tenant = TENANTS[(__VU + seq) % TENANTS.length];
  const events = batch(tenant, seq);
  const res = send(tenant, events);
  const ok = check(res, { 'expected status': (r) => r.status === EXPECTED_STATUS });
  if (!ok) return;
  const body = res.json();
  accepted.add(body.accepted);
  duplicates.add(body.duplicates);
  unexpected.add(BATCH - body.accepted - body.duplicates);

  if (Math.random() < RETRY_SHARE) {
    // A client retry of the same batch: every event must be answered duplicate, none stored twice.
    const again = send(tenant, events);
    if (check(again, { 'retry expected status': (r) => r.status === EXPECTED_STATUS })) {
      const b = again.json();
      duplicates.add(b.duplicates);
      unexpected.add(BATCH - b.duplicates);
    }
  }
}

export function handleSummary(data) {
  const pick = (name) => (data.metrics[name] ? data.metrics[name].values : undefined);
  const summary = {
    config: { rate: RATE, batch: BATCH, duration: DURATION, retryShare: RETRY_SHARE, hot: HOT },
    batches: pick('iterations'),
    droppedBatches: pick('dropped_iterations'),
    requestDurationMs: pick('http_req_duration'),
    failedRequests: pick('http_req_failed'),
    eventsAccepted: pick('events_accepted'),
    eventsDuplicate: pick('events_duplicate'),
    eventsUnexpected: pick('events_unexpected'),
    thresholds: Object.fromEntries(
      Object.entries(data.metrics)
        .filter(([, m]) => m.thresholds)
        .map(([name, m]) => [name, Object.fromEntries(Object.entries(m.thresholds).map(([t, r]) => [t, r.ok]))]),
    ),
  };
  return {
    stdout: `${JSON.stringify(summary, null, 2)}\n`,
    [`/results/${OUT}`]: `${JSON.stringify(summary, null, 2)}\n`,
  };
}
