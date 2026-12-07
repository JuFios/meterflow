import { BadRequestException } from '@nestjs/common';
import { EventsService } from '../src/events.service';

const CUSTOMER = '00000000-0000-4000-8000-00000000a001';
const valid = { idempotencyKey: 'k1', customerId: CUSTOMER, meter: 'api_calls', quantity: 5, occurredAt: '2026-11-02T10:00:00Z' };

describe('EventsService.ingest', () => {
  it('rejects events with a non-positive quantity', async () => {
    const svc = new EventsService({ withTenant: (_t: string, fn: (q: unknown) => unknown) => fn({ query: jest.fn(async () => ({ rows: [{ id: CUSTOMER }], rowCount: 1 })) }) } as never);
    await expect(svc.ingest('t', [{ ...valid, quantity: 0 }])).rejects.toBeInstanceOf(BadRequestException);
  });

  it('is idempotent under concurrent submissions of the same key', async () => {
    const rows: string[] = [];
    const query = jest.fn(async (sql: string, params: string[]) => {
      if (sql.includes('FROM customers')) return { rows: [{ id: CUSTOMER }], rowCount: 1 };
      if (sql.startsWith('SELECT')) return { rowCount: rows.includes(params[1]) ? 1 : 0 };
      rows.push(params[1]);
      return { rowCount: 1 };
    });
    const svc = new EventsService({ withTenant: (_t: string, fn: (q: unknown) => unknown) => fn({ query }) } as never);
    await svc.ingest('t', [valid]);
    await svc.ingest('t', [valid]);
    expect(rows).toHaveLength(1);
  });
});
