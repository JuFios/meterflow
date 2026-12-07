import { readdirSync, readFileSync, statSync } from 'fs';
import { join, resolve } from 'path';

const API_DIR = resolve(__dirname, '..');
const ENV_EXAMPLE = resolve(API_DIR, '..', '..', '.env.example');
const TEST_RUNTIME_ONLY = (name: string): boolean =>
  name === 'TZ' || name === 'EXPECT_TZ' || name.startsWith('MF_TEST_');

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

function collectEnvNames(): Set<string> {
  const names = new Set<string>();
  const files = [...listTsFiles(join(API_DIR, 'src')), ...listTsFiles(join(API_DIR, 'test'))];
  for (const file of files) {
    // Matches dot access and quoted bracket access on the env object.
    const pattern = /process\.env(?:\.([A-Z0-9_]+)|\[\s*['"]([A-Z0-9_]+)['"]\s*\])/g;
    for (const match of readFileSync(file, 'utf8').matchAll(pattern)) {
      names.add(match[1] ?? match[2]);
    }
  }
  return names;
}

function documentedNames(): Set<string> {
  const names = new Set<string>();
  for (const line of readFileSync(ENV_EXAMPLE, 'utf8').split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=/.exec(line);
    if (match) names.add(match[1]);
  }
  return names;
}

describe('.env.example', () => {
  it('documents every environment variable the API reads', () => {
    const documented = documentedNames();
    const missing = [...collectEnvNames()]
      .filter((name) => !TEST_RUNTIME_ONLY(name))
      .filter((name) => !documented.has(name))
      .sort();
    expect(missing).toEqual([]);
  });

  it('the collector finds the variables it should', () => {
    const collected = collectEnvNames();
    expect(collected.has('DATABASE_URL')).toBe(true);
    expect(collected.has('TEST_DATABASE_URL')).toBe(true);
  });
});
