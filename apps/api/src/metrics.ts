import { Logger } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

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

/**
 * What the webhook dispatcher counts: every attempt by result, how long it took, and the deliveries that reached a
 * final state. It does not collect process metrics, so a dispatcher built without a `WorkerMetrics` stays cheap.
 */
export class DeliveryMetrics extends Metrics {
  readonly deliveries = new Counter<'outcome'>({
    name: 'meterflow_webhook_deliveries_total',
    help: 'Deliveries that reached a final state on this worker: succeeded, dead (no attempts left) or cancelled.',
    labelNames: ['outcome'],
    registers: [this.registry],
  });

  readonly attempts = new Counter<'result'>({
    name: 'meterflow_webhook_attempts_total',
    help: 'Webhook attempts by result: ok for a 2xx answer, otherwise the failure code.',
    labelNames: ['result'],
    registers: [this.registry],
  });

  readonly attemptDuration = new Histogram({
    name: 'meterflow_webhook_attempt_duration_seconds',
    help: 'Duration of a webhook attempt, from connecting until the answer or the failure.',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [this.registry],
  });
}

/** The state of the outbox as the worker reads it on a scrape. */
export interface OutboxStats {
  pending: number;
  dead: number;
  /** Seconds the earliest due delivery that no worker is sending has been waiting; 0 when none is waiting. */
  lagSeconds: number;
}

/**
 * The worker's metrics: the delivery and billing metrics, process metrics, and the outbox gauges. The gauges are read
 * from the database when the registry is scraped, by the reader given to `trackOutbox`; without one they stay empty,
 * so the class can be built without a database.
 */
export class WorkerMetrics extends DeliveryMetrics {
  private readonly logger = new Logger(WorkerMetrics.name);
  private reader?: () => Promise<OutboxStats>;
  /** The read running now: the gauges are collected together, so one scrape reads once. */
  private reading?: Promise<void>;

  readonly outboxDepth = new Gauge<'status'>({
    name: 'meterflow_outbox_depth',
    help: 'Webhook deliveries waiting to be sent (pending) and given up on (dead).',
    labelNames: ['status'],
    registers: [this.registry],
    collect: () => this.refresh(),
  });

  readonly dispatchLag = new Gauge({
    name: 'meterflow_webhook_dispatch_lag_seconds',
    help:
      'How long the earliest due delivery that no worker is sending has waited; a delivery waiting for its backoff ' +
      'is not lag.',
    registers: [this.registry],
    collect: () => this.refresh(),
  });

  readonly gaugeErrors = new Counter({
    name: 'meterflow_worker_gauge_errors_total',
    help: 'Scrapes whose read of the outbox gauges failed; the gauges kept their previous values.',
    registers: [this.registry],
    // Collected with the gauges, so a scrape reports the failure of its own read.
    collect: () => this.refresh(),
  });

  constructor() {
    super();
    collectDefaultMetrics({ register: this.registry, prefix: 'meterflow_worker_' });
  }

  /** Sets where the outbox gauges are read from on every scrape. */
  trackOutbox(read: () => Promise<OutboxStats>): void {
    this.reader = read;
  }

  private refresh(): Promise<void> {
    if (!this.reader) return Promise.resolve();
    const read = this.reader;
    this.reading ??= read()
      .then((stats) => {
        this.outboxDepth.set({ status: 'pending' }, stats.pending);
        this.outboxDepth.set({ status: 'dead' }, stats.dead);
        this.dispatchLag.set(stats.lagSeconds);
      })
      .catch((e: Error) => {
        this.gaugeErrors.inc();
        this.logger.warn(`reading the outbox gauges failed: ${e.message}`);
      })
      .finally(() => {
        this.reading = undefined;
      });
    return this.reading;
  }
}
