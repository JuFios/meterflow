import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { MONTH_CLOSE_CONFIG, MonthCloseConfig } from './config';
import { Db } from './db';
import { InvoiceService } from './invoice.service';
import { WorkerDb } from './worker-db';

/**
 * The last UTC month, `YYYY-MM`, that ended at least `delayMinutes` before `now`. The delay is a grace window: events
 * of a month that arrive in the first minutes after it ends still land on its invoice instead of an adjustment.
 */
export function closableMonth(now: Date, delayMinutes: number): string {
  const shifted = new Date(now.getTime() - delayMinutes * 60_000);
  // The month before the one `shifted` falls in; Date.UTC carries month -1 into December of the year before.
  const previous = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() - 1, 1));
  const year = String(previous.getUTCFullYear()).padStart(4, '0');
  const month = String(previous.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export interface CloseResult {
  month: string;
  /** Tenants all of whose due months closed. */
  closed: string[];
  /** Tenants with a month that failed; their other months may have closed. */
  failed: string[];
  /** Tenants with a month another worker was closing at that moment, and none that failed. */
  skipped: string[];
  /** Earlier months closed on the way, for tenants whose closes had fallen behind. */
  caughtUp: { tenantId: string; month: string }[];
}

/**
 * Closes each month once it has ended: shortly after start and then every `intervalMs` it bills the last ended month
 * (by the database clock) for every tenant that has no close row for it, then records the close. A tenant whose closes
 * fell behind, because no worker ran for a while, gets every month without a close since its first one, oldest first.
 * One worker at a time closes a tenant's month: it holds a session-level advisory lock for the tenant and month
 * meanwhile, and another worker skips that tenant instead of billing it a second time. The billing run is idempotent
 * anyway, so even two workers closing the same month issue each invoice once; the lock saves the work. A tenant whose
 * run fails is logged by id and tried again on the next tick; the others are closed meanwhile. A customer whose invoice
 * of the month was voided is left out, also when the void raced the close: billing it again stays the tenant's
 * decision, as do months before the tenant's first close.
 */
@Injectable()
export class MonthCloser implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MonthCloser.name);
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;
  private stopped = false;

  constructor(
    private readonly workerDb: WorkerDb,
    private readonly db: Db,
    private readonly invoices: InvoiceService,
    @Inject(MONTH_CLOSE_CONFIG) private readonly config: MonthCloseConfig,
  ) {}

  /** Starts closing months once every module has initialised, so a worker whose start fails bills nothing. */
  onApplicationBootstrap(): void {
    const tick = (): void => {
      this.running = this.tick()
        .catch((e: Error) => this.logger.error(`month close failed: ${e.message}`))
        .finally(() => {
          this.running = undefined;
          if (!this.stopped) this.timer = setTimeout(tick, this.config.intervalMs);
        });
    };
    this.timer = setTimeout(tick, this.config.startDelayMs);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  async tick(): Promise<CloseResult> {
    const clock = await this.workerDb.queue<{ now: Date }>('SELECT now() AS now');
    const month = closableMonth(clock.rows[0].now, this.config.delayMinutes);
    // Per tenant, every month without a close from its first close up to the closable month; a tenant never closed gets
    // the closable month only, so a first start does not bill its history. Month arithmetic on the UTC wall clock.
    const { rows } = await this.workerDb.queue<{ id: string; month: string }>(
      `SELECT t.id, to_char(m, 'YYYY-MM') AS month
         FROM tenants t
         LEFT JOIN LATERAL (
           SELECT min(c.period_start) AS first FROM billing_closes c WHERE c.tenant_id = t.id
         ) f ON true
         CROSS JOIN LATERAL generate_series(
           coalesce(f.first AT TIME ZONE 'UTC', $1::timestamp), $1::timestamp, interval '1 month'
         ) AS m
        WHERE NOT EXISTS (
          SELECT 1 FROM billing_closes c WHERE c.tenant_id = t.id AND c.period_start = (m AT TIME ZONE 'UTC'))
        ORDER BY t.id, m`,
      [`${month}-01 00:00:00`],
    );
    const due = new Map<string, string[]>();
    for (const row of rows) due.set(row.id, [...(due.get(row.id) ?? []), row.month]);

    const result: CloseResult = { month, closed: [], failed: [], skipped: [], caughtUp: [] };
    let closedMonth = 0;
    for (const [id, months] of due) {
      // Oldest first. A month that fails or that another worker holds keeps no close row, so the next tick takes it
      // again; the tenant's other months close meanwhile, and no month is ever skipped.
      let failed = false;
      let skipped = false;
      for (const m of months) {
        if (this.stopped) return this.logged(result, closedMonth);
        try {
          if (await this.closeMonth(id, m)) {
            if (m === month) closedMonth += 1;
            else result.caughtUp.push({ tenantId: id, month: m });
          } else {
            skipped = true;
          }
        } catch (e) {
          this.logger.error({ msg: `closing ${m} failed for tenant ${id}: ${(e as Error).message}`, tenantId: id });
          failed = true;
        }
      }
      result[failed ? 'failed' : skipped ? 'skipped' : 'closed'].push(id);
    }
    return this.logged(result, closedMonth);
  }

  /** Bills one tenant's month and records the close; false if another worker is closing it or already closed it. */
  private async closeMonth(id: string, month: string): Promise<boolean> {
    const periodStart = `${month}-01T00:00:00Z`;
    const close = await this.workerDb.withSessionLock(`billing-close/${id}/${month}`, async () => {
      // Another worker may have closed the tenant between the list above and taking the lock.
      const done = await this.workerDb.queue('SELECT 1 FROM billing_closes WHERE tenant_id = $1 AND period_start = $2', [
        id,
        periodStart,
      ]);
      if (done.rowCount !== 0) return false;
      await this.invoices.run(id, month, { leaveVoided: true, trigger: 'month_close' });
      await this.db.withTenant(id, (q) =>
        q.query('INSERT INTO billing_closes (tenant_id, period_start) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
          id,
          periodStart,
        ]),
      );
      return true;
    });
    return close.acquired && close.value;
  }

  /** `closedMonth` counts the tenants whose closable month itself closed on this tick. */
  private logged(result: CloseResult, closedMonth: number): CloseResult {
    if (closedMonth > 0) this.logger.log(`closed ${result.month} for ${closedMonth} tenants`);
    if (result.caughtUp.length > 0) this.logger.log(`closed ${result.caughtUp.length} earlier missed months`);
    return result;
  }
}
