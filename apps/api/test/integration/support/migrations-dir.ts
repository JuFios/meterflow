import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MIGRATIONS_DIR } from '../../../src/migrations/runner';

/** Copies the migration files up to and including `version` into a fresh temp dir; the caller removes it. */
export function migrationsDirUpTo(version: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-mig-'));
  for (const file of fs.readdirSync(MIGRATIONS_DIR)) {
    const match = /^(\d{4})_/.exec(file);
    if (match && Number(match[1]) <= version) {
      fs.copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(dir, file));
    }
  }
  return dir;
}
