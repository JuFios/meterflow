import { OutboxStats } from './metrics';
import { WorkerDb } from './worker-db';

/**
 * Reads the outbox gauges in one statement, with a 2 second limit so a slow database cannot hold a scrape. Each count
 * reads a partial index (pending or dead deliveries only). The lag is the age of the earliest pending delivery that is
 * due and not under a valid lease: one waiting for its backoff, or being sent, is not lag.
 */
export async function readOutboxStats(workerDb: WorkerDb): Promise<OutboxStats> {
  return workerDb.transaction(async (q) => {
    await q.query("SET LOCAL statement_timeout = '2s'");
    const { rows } = await q.query<{ pending: string; dead: string; lag: string }>(
      `SELECT (SELECT count(*) FROM webhook_deliveries WHERE status = 'pending') AS pending,
              (SELECT count(*) FROM webhook_deliveries WHERE status = 'dead') AS dead,
              (SELECT coalesce(extract(epoch FROM greatest(now() - min(next_attempt_at), interval '0')), 0)
                 FROM webhook_deliveries
                WHERE status = 'pending' AND (lease_token IS NULL OR lease_expires_at <= now())) AS lag`,
    );
    return { pending: Number(rows[0].pending), dead: Number(rows[0].dead), lagSeconds: Number(rows[0].lag) };
  });
}
