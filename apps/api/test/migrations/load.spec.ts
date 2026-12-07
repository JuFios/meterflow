import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadMigrations } from '../../src/migrations/runner';

describe('loadMigrations', () => {
  const dirs: string[] = [];

  function makeDir(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-mig-'));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    return dir;
  }

  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('sorts by version', () => {
    const dir = makeDir({ '0002_b.sql': 'SELECT 2;', '0001_a.sql': 'SELECT 1;', '0010_c.sql': 'SELECT 10;' });
    const migrations = loadMigrations(dir);
    expect(migrations.map((m) => m.version)).toEqual([1, 2, 10]);
    expect(migrations.map((m) => m.name)).toEqual(['0001_a', '0002_b', '0010_c']);
  });

  it('rejects a malformed sql file name', () => {
    expect(() => loadMigrations(makeDir({ '0001-bad.sql': 'SELECT 1;' }))).toThrow('0001-bad.sql');
    expect(() => loadMigrations(makeDir({ '1_short.sql': 'SELECT 1;' }))).toThrow('1_short.sql');
  });

  it('rejects duplicate versions', () => {
    const dir = makeDir({ '0001_a.sql': 'SELECT 1;', '0001_b.sql': 'SELECT 2;' });
    expect(() => loadMigrations(dir)).toThrow(/0001_a\.sql.*0001_b\.sql|0001_b\.sql.*0001_a\.sql/);
  });

  it('ignores non-sql files', () => {
    const dir = makeDir({ '0001_a.sql': 'SELECT 1;', 'README.md': '# notes' });
    expect(loadMigrations(dir).map((m) => m.name)).toEqual(['0001_a']);
  });

  it('checksum ignores CRLF vs LF', () => {
    const lf = makeDir({ '0001_a.sql': 'SELECT 1;\nSELECT 2;\n' });
    const crlf = makeDir({ '0001_a.sql': 'SELECT 1;\r\nSELECT 2;\r\n' });
    expect(loadMigrations(crlf)[0].checksum).toBe(loadMigrations(lf)[0].checksum);
  });

  it('checksum changes when content changes', () => {
    const a = makeDir({ '0001_a.sql': 'SELECT 1;' });
    const b = makeDir({ '0001_a.sql': 'SELECT 2;' });
    expect(loadMigrations(a)[0].checksum).not.toBe(loadMigrations(b)[0].checksum);
  });

  it('fails clearly when the directory is missing', () => {
    const missing = path.join(os.tmpdir(), 'mf-mig-does-not-exist');
    expect(() => loadMigrations(missing)).toThrow(missing);
  });
});
