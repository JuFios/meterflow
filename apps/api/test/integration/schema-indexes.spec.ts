import { TestDatabase, createTestDatabase } from './support/test-db';

describe('the migrated schema', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db.drop();
  });

  // An index of the same kind on the same key columns, operator classes, collations, expressions and condition as
  // another index of the table finds the same rows. Sort direction is not compared: a b-tree is read in either
  // direction, so a copy with every column reversed serves the same ordered reads and only adds work to every insert
  // and update. An index that reverses only some of its columns, for an order no other index gives, would be reported
  // too; it would need this check to compare `indoption`.
  it('has no two indexes of a table on the same columns', async () => {
    const { rows } = await db.pool.query<{ kept: string; repeated: string }>(
      `SELECT a.indexrelid::regclass::text AS kept, b.indexrelid::regclass::text AS repeated
         FROM pg_index a
         JOIN pg_index b ON b.indrelid = a.indrelid AND b.indexrelid > a.indexrelid
                        AND b.indkey = a.indkey AND b.indnkeyatts = a.indnkeyatts
                        AND b.indclass = a.indclass AND b.indcollation = a.indcollation
                        AND coalesce(pg_get_expr(b.indexprs, b.indrelid), '') = coalesce(pg_get_expr(a.indexprs, a.indrelid), '')
                        AND coalesce(pg_get_expr(b.indpred, b.indrelid), '') = coalesce(pg_get_expr(a.indpred, a.indrelid), '')
         JOIN pg_class ia ON ia.oid = a.indexrelid
         JOIN pg_class ib ON ib.oid = b.indexrelid AND ib.relam = ia.relam
         JOIN pg_class t ON t.oid = a.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
        ORDER BY 1, 2`,
    );
    expect(rows).toEqual([]);
  });
});
