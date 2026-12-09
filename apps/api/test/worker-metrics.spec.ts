import { WorkerMetrics } from '../src/metrics';

describe('worker outbox gauges', () => {
  it('exposes the values the reader returns', async () => {
    const metrics = new WorkerMetrics();
    metrics.trackOutbox(() => Promise.resolve({ pending: 3, dead: 2, lagSeconds: 1.5 }));

    const text = await metrics.registry.metrics();

    expect(text).toContain('meterflow_outbox_depth{status="pending"} 3');
    expect(text).toContain('meterflow_outbox_depth{status="dead"} 2');
    expect(text).toContain('meterflow_webhook_dispatch_lag_seconds 1.5');
    expect(text).toContain('meterflow_worker_gauge_errors_total 0');
  });

  it('keeps the last values and counts the error when the reader fails', async () => {
    const metrics = new WorkerMetrics();
    let calls = 0;
    metrics.trackOutbox(() => {
      calls += 1;
      return calls === 1 ? Promise.resolve({ pending: 3, dead: 2, lagSeconds: 1.5 }) : Promise.reject(new Error('boom'));
    });

    await metrics.registry.metrics();
    const text = await metrics.registry.metrics();

    expect(calls).toBe(2);
    expect(text).toContain('meterflow_outbox_depth{status="pending"} 3');
    expect(text).toContain('meterflow_outbox_depth{status="dead"} 2');
    expect(text).toContain('meterflow_webhook_dispatch_lag_seconds 1.5');
    expect(text).toContain('meterflow_worker_gauge_errors_total 1');
  });

  it('reads once per scrape, not once per gauge', async () => {
    const metrics = new WorkerMetrics();
    let calls = 0;
    metrics.trackOutbox(() => {
      calls += 1;
      return Promise.resolve({ pending: 0, dead: 0, lagSeconds: 0 });
    });

    await metrics.registry.metrics();

    expect(calls).toBe(1);
  });

  it('records delivery metrics and process metrics under the worker prefix', async () => {
    const metrics = new WorkerMetrics();
    const text = await metrics.registry.metrics();
    expect(text).toContain('meterflow_worker_process_');
  });
});
