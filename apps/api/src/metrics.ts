import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Metrics both processes record: how long a billing run takes and how many documents it creates. Labels are fixed
 * sets of values; a tenant or customer id would make the number of series grow with the data.
 */
export class Metrics {
  readonly registry = new Registry();

  readonly billingRunDuration = new Histogram<'trigger' | 'outcome'>({
    name: 'meterflow_billing_run_duration_seconds',
    help: 'Duration of a billing run for one tenant and month, by what started it and how it ended.',
    labelNames: ['trigger', 'outcome'],
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [this.registry],
  });

  readonly billingDocuments = new Counter<'kind'>({
    name: 'meterflow_billing_documents_total',
    help: 'Invoices and adjustments issued by billing runs; drafts of a month not yet ended are not counted.',
    labelNames: ['kind'],
    registers: [this.registry],
  });
}

const REQUEST_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

/** The API's metrics: the billing ones, event ingestion, refused batches, HTTP requests and process metrics. */
export class ApiMetrics extends Metrics {
  readonly events = new Counter<'result'>({
    name: 'meterflow_events_total',
    help: 'Events of ingested batches by result: accepted, duplicate, conflict or rejected.',
    labelNames: ['result'],
    registers: [this.registry],
  });

  readonly eventsRejected = new Counter<'reason'>({
    name: 'meterflow_events_rejected_total',
    help: 'Rejected events by reason code.',
    labelNames: ['reason'],
    registers: [this.registry],
  });

  readonly batchesRefused = new Counter<'reason'>({
    name: 'meterflow_event_batches_refused_total',
    help: 'Whole event batches refused: invalid_request (400), body_too_large (413) or rate_limited (429).',
    labelNames: ['reason'],
    registers: [this.registry],
  });

  readonly ingestDuration = new Histogram({
    name: 'meterflow_ingest_duration_seconds',
    help: 'Time to ingest one batch that reached the ingestion code.',
    buckets: REQUEST_BUCKETS,
    registers: [this.registry],
  });

  readonly httpDuration = new Histogram<'method' | 'route' | 'status_class'>({
    name: 'meterflow_http_request_duration_seconds',
    help: 'Duration of HTTP requests by method, matched route pattern and status class.',
    labelNames: ['method', 'route', 'status_class'],
    buckets: REQUEST_BUCKETS,
    registers: [this.registry],
  });

  constructor() {
    super();
    collectDefaultMetrics({ register: this.registry, prefix: 'meterflow_api_' });
  }
}
