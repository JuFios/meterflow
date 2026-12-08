import { BadRequestException } from '@nestjs/common';
import { EventsService } from '../src/events.service';

const CUSTOMER = '00000000-0000-4000-8000-00000000a001';
const valid = { idempotencyKey: 'k1', customerId: CUSTOMER, meter: 'api_calls', quantity: 5, occurredAt: '2026-11-02T10:00:00Z' };

describe('EventsService.ingest', () => {
  it('rejects events with a non-positive quantity', async () => {
    const svc = new EventsService({ withTenant: (_t: string, fn: (q: unknown) => unknown) => fn({ query: jest.fn(async () => ({ rows: [{ id: CUSTOMER }], rowCount: 1 })) }) } as never);
    await expect(svc.ingest('t', [{ ...valid, quantity: 0 }])).rejects.toBeInstanceOf(BadRequestException);
  });
});
