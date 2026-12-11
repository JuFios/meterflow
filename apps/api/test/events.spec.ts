import { EventsService } from '../src/events.service';

const CUSTOMER = '00000000-0000-4000-8000-00000000a001';
const valid = { idempotencyKey: 'k1', customerId: CUSTOMER, meter: 'api_calls', quantity: '5', occurredAt: '2026-11-02T10:00:00Z' };

describe('EventsService.ingest', () => {
  it('rejects events with a non-positive quantity', async () => {
    const query = jest.fn(async () => ({ rows: [{ id: CUSTOMER }], rowCount: 1 }));
    const withTenant = jest.fn((_t: string, fn: (q: unknown) => unknown) => fn({ query }));
    const svc = new EventsService({ withTenant } as never);
    const result = await svc.ingest('t', [{ ...valid, quantity: '0' }]);
    expect(result.results[0]).toMatchObject({ index: 0, idempotencyKey: 'k1', status: 'rejected', reason: 'invalid_quantity' });
    expect(withTenant).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});
