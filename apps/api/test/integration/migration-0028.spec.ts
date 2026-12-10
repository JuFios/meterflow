import * as fs from 'fs';
import { migrate } from '../../src/migrations/runner';
import { DEMO, seedDemo } from '../../src/seed';
import { migrationsDirUpTo } from './support/migrations-dir';
import { TestDatabase, createTestDatabase } from './support/test-db';

// Every statement here writes the table directly, as the owner, past the API: the rule holds for any writer.
describe('migration 0028: customer names in the database', () => {
  describe('on a migrated database', () => {
    let db: TestDatabase;

    beforeEach(async () => {
      db = await createTestDatabase();
      await seedDemo(db.pool);
    });

    afterEach(async () => {
      await db?.drop();
    });

    const insert = (name: string) =>
      db.pool.query('INSERT INTO customers (id, tenant_id, name) VALUES (gen_random_uuid(), $1, $2)', [
        DEMO.acme,
        name,
      ]);

    it.each([
      ['an empty name', ''],
      ['201 characters', 'a'.repeat(201)],
      ['a line break', 'a\nb'],
      ['a DEL character', 'a\u007fb'],
      ['a C1 control character', 'a\u0085b'],
    ])('refuses %s', async (_label, name) => {
      await expect(insert(name)).rejects.toMatchObject({ code: '23514', constraint: 'customers_name_check' });
    });

    it('refuses to change a name into one that breaks the rule', async () => {
      await expect(
        db.pool.query(`UPDATE customers SET name = E'a\\tb' WHERE id = $1`, [DEMO.acmeCustomer]),
      ).rejects.toMatchObject({ constraint: 'customers_name_check' });
    });

    it.each([
      ['200 characters', 'a'.repeat(200)],
      ['200 characters outside the BMP', '😀'.repeat(200)],
      ['HTML', '<img src=x onerror=alert(1)>'],
      ['a no-break space and letters of other scripts', 'Кава Ltd'],
    ])('accepts %s', async (_label, name) => {
      await insert(name);
      const { rows } = await db.pool.query('SELECT 1 FROM customers WHERE name = $1', [name]);
      expect(rows).toHaveLength(1);
    });
  });

  describe('on a database with names written before the rule', () => {
    let db: TestDatabase;
    const dirs: string[] = [];

    beforeEach(async () => {
      db = await createTestDatabase({ migrated: false });
      const upTo27 = migrationsDirUpTo(27);
      dirs.push(upTo27);
      await migrate(db.pool, { dir: upTo27 });
      await seedDemo(db.pool);
      await db.pool.query(`UPDATE customers SET name = E'old\\nname' WHERE id = $1`, [DEMO.acmeCustomer]);
    });

    afterEach(async () => {
      for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
      await db.drop();
    });

    it('migrates and keeps those names as they are, while new names follow the rule', async () => {
      const upTo28 = migrationsDirUpTo(28);
      dirs.push(upTo28);
      await migrate(db.pool, { dir: upTo28 });

      const { rows } = await db.pool.query('SELECT name FROM customers WHERE id = $1', [DEMO.acmeCustomer]);
      expect(rows[0].name).toBe('old\nname');
      await expect(
        db.pool.query(`INSERT INTO customers (id, tenant_id, name) VALUES (gen_random_uuid(), $1, '')`, [DEMO.acme]),
      ).rejects.toMatchObject({ constraint: 'customers_name_check' });
    });
  });
});
