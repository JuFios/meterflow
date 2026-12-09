import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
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
  closed: string[];
  failed: string[];
  /** Tenants another worker was closing at that moment. */
  skipped: string[];
}

/**
 * Closes each month once it has ended: shortly after start and then every `intervalMs` it bills the last ended month
 * (by the database clock) for every tenant that has no close row for it, then records the close. One worker at a time
 * closes a tenant's month: it holds a session-level advisory lock for the tenant and month meanwhile, and another
 * worker skips that tenant instead of billing it a second time. The billing run is idempotent anyway, so even two
 * workers closing the same month issue each invoice once; the lock saves the work. A tenant whose run fails is logged by id
 * and tried again on the next tick; the others are closed meanwhile. A customer whose invoice of the month was voided
 * is left out, also when the void raced the close: billing it again stays the tenant's decision, as do older months.
 */
@Injectable()
export class MonthCloser implements OnModuleInit, OnModuleDestroy {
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

  onModuleInit(): void {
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
    const periodStart = `${month}-01T00:00:00Z`;
    const { rows } = await this.workerDb.queue<{ id: string }>(
      `SELECT t.id FROM tenants t
        WHERE NOT EXISTS (SELECT 1 FROM billing_closes c WHERE c.tenant_id = t.id AND c.period_start = $1)
        ORDER BY t.id`,
      [periodStart],
    );
    const result: CloseResult = { month, closed: [], failed: [], skipped: [] };
    for (const { id } of rows) {
      if (this.stopped) break;
      try {
        const close = await this.workerDb.withSessionLock(`billing-close/${id}/${month}`, async () => {
          // Another worker may have closed the tenant between the list above and taking the lock.
          const done = await this.workerDb.queue(
            'SELECT 1 FROM billing_closes WHERE tenant_id = $1 AND period_start = $2',
            [id, periodStart],
          );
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
        (close.acquired && close.value ? result.closed : result.skipped).push(id);
      } catch (e) {
        this.logger.error({ msg: `closing ${month} failed for tenant ${id}: ${(e as Error).message}`, tenantId: id });
        result.failed.push(id);
      }
    }
    if (result.closed.length > 0) this.logger.log(`closed ${month} for ${result.closed.length} tenants`);
    return result;
  }
}
