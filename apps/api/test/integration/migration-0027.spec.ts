import { DEMO, seedDemo } from '../../src/seed';
import { MAX_ENDPOINTS_PER_TENANT } from '../../src/webhooks.service';
import { TestDatabase, createTestDatabase } from './support/test-db';

// Every statement here writes the tables directly, as the owner, past the API: the rules hold for any writer.
describe('migration 0027: disabling webhook endpoints in the database', () => {
  let db: TestDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await seedDemo(db.pool);
  });

  afterEach(async () => {
    await db?.drop();
  });

  const storeEndpoints = async (tenantId: string, n: number): Promise<string[]> =>
    (
      await db.pool.query<{ id: string }>(
        `INSERT INTO webhook_endpoints (tenant_id, url)
         SELECT $1, 'https://hooks.example.com/' || i FROM generate_series(1, $2::int) AS i
         RETURNING id`,
        [tenantId, n],
      )
    ).rows.map((r) => r.id);

  const disable = (id: string) => db.pool.query('UPDATE webhook_endpoints SET disabled_at = now() WHERE id = $1', [id]);

  const queueMessage = () =>
    db.pool.query(`INSERT INTO outbox (tenant_id, type, payload) VALUES ($1, 'invoice.issued', '{}')`, [DEMO.acme]);

  describe('disabling is final', () => {
    it('sets disabled_at once', async () => {
      const [id] = await storeEndpoints(DEMO.acme, 1);
      await disable(id);
      const { rows } = await db.pool.query('SELECT disabled_at FROM webhook_endpoints WHERE id = $1', [id]);
      expect(rows[0].disabled_at).toBeInstanceOf(Date);
    });

    it('refuses to change disabled_at again', async () => {
      const [id] = await storeEndpoints(DEMO.acme, 1);
      await disable(id);
      await expect(
        db.pool.query(`UPDATE webhook_endpoints SET disabled_at = now() + interval '1 hour' WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'webhook_endpoints_disable_final' });
    });

    it('refuses to enable a disabled endpoint again', async () => {
      const [id] = await storeEndpoints(DEMO.acme, 1);
      await disable(id);
      await expect(
        db.pool.query('UPDATE webhook_endpoints SET disabled_at = NULL WHERE id = $1', [id]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'webhook_endpoints_disable_final' });
      const { rows } = await db.pool.query('SELECT disabled_at FROM webhook_endpoints WHERE id = $1', [id]);
      expect(rows[0].disabled_at).not.toBeNull();
    });

    it('allows writing the same value again', async () => {
      const [id] = await storeEndpoints(DEMO.acme, 1);
      await disable(id);
      await expect(
        db.pool.query('UPDATE webhook_endpoints SET disabled_at = disabled_at WHERE id = $1', [id]),
      ).resolves.toBeDefined();
    });
  });

  describe('fan-out', () => {
    it('gives a message a delivery only for the enabled endpoints of its tenant', async () => {
      const [enabled, disabled] = await storeEndpoints(DEMO.acme, 2);
      const [other] = await storeEndpoints(DEMO.globex, 1);
      await disable(disabled);

      await queueMessage();

      const { rows } = await db.pool.query<{ endpoint_id: string; tenant_id: string }>(
        'SELECT endpoint_id, tenant_id FROM webhook_deliveries',
      );
      expect(rows).toEqual([{ endpoint_id: enabled, tenant_id: DEMO.acme }]);
      expect(rows.map((r) => r.endpoint_id)).not.toContain(other);
    });

    it('gives no delivery when every endpoint is disabled', async () => {
      const [only] = await storeEndpoints(DEMO.acme, 1);
      await disable(only);
      await queueMessage();
      expect((await db.pool.query('SELECT 1 FROM webhook_deliveries')).rowCount).toBe(0);
    });
  });

  describe('endpoint limit', () => {
    it('counts only enabled endpoints', async () => {
      const ids = await storeEndpoints(DEMO.acme, MAX_ENDPOINTS_PER_TENANT);
      await disable(ids[0]);
      // 19 enabled and 1 disabled: one more fits, the 21st stored endpoint is 20 enabled again.
      await storeEndpoints(DEMO.acme, 1);
      const total = await db.pool.query('SELECT count(*) AS n FROM webhook_endpoints WHERE tenant_id = $1', [
        DEMO.acme,
      ]);
      expect(Number(total.rows[0].n)).toBe(MAX_ENDPOINTS_PER_TENANT + 1);

      await expect(storeEndpoints(DEMO.acme, 1)).rejects.toMatchObject({
        code: '23514',
        constraint: 'webhook_endpoints_limit',
      });

      await disable(ids[1]);
      await expect(storeEndpoints(DEMO.acme, 1)).resolves.toHaveLength(1);
    });
  });

  describe('delivery status', () => {
    const storeDelivery = async (): Promise<string> => {
      const [endpoint] = await storeEndpoints(DEMO.acme, 1);
      await queueMessage();
      const { rows } = await db.pool.query<{ id: string }>('SELECT id FROM webhook_deliveries WHERE endpoint_id = $1', [
        endpoint,
      ]);
      return rows[0].id;
    };

    it('accepts cancelled', async () => {
      const id = await storeDelivery();
      await db.pool.query(`UPDATE webhook_deliveries SET status = 'cancelled' WHERE id = $1`, [id]);
      const { rows } = await db.pool.query('SELECT status FROM webhook_deliveries WHERE id = $1', [id]);
      expect(rows).toEqual([{ status: 'cancelled' }]);
    });

    it('still refuses an unknown status', async () => {
      const id = await storeDelivery();
      await expect(
        db.pool.query(`UPDATE webhook_deliveries SET status = 'paused' WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'webhook_deliveries_status_check' });
    });

    it('does not let a cancelled delivery hold a lease', async () => {
      const id = await storeDelivery();
      await expect(
        db.pool.query(
          `UPDATE webhook_deliveries
              SET status = 'cancelled', lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 minute'
            WHERE id = $1`,
          [id],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'webhook_deliveries_lease_pending_check' });
    });
  });
});
