import { DEMO, seedDemo } from '../../src/seed';
import { TestDatabase, createTestDatabase } from './support/test-db';

describe('demo seed', () => {
  let db: TestDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
  });

  afterEach(async () => {
    await db?.drop();
  });

  const subscriptions = async (tenantId: string) =>
    (
      await db.pool.query<{ plan_id: string }>(`SELECT plan_id FROM subscriptions WHERE tenant_id = $1`, [tenantId])
    ).rows.map((r) => r.plan_id);

  it('gives a demo tenant its subscription even when the other tenant already has one', async () => {
    await seedDemo(db.pool);
    const acmeBefore = await subscriptions(DEMO.acme);
    expect(acmeBefore).toEqual(['starter']);

    await db.pool.query(`DELETE FROM subscriptions WHERE tenant_id = $1`, [DEMO.globex]);
    await seedDemo(db.pool);

    expect(await subscriptions(DEMO.globex)).toEqual(['starter']);
    expect(await subscriptions(DEMO.acme)).toEqual(acmeBefore);
  });

  it('is idempotent', async () => {
    await seedDemo(db.pool);
    await seedDemo(db.pool);
    expect(await subscriptions(DEMO.acme)).toEqual(['starter']);
    expect(await subscriptions(DEMO.globex)).toEqual(['starter']);
  });
});
