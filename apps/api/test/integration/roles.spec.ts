import { randomBytes } from 'crypto';
import { Client, Pool } from 'pg';
import {
  assertServiceRolesRestricted,
  configureRoleLogins,
  scramVerifier,
  setLoginPassword,
} from '../../src/migrations/roles';
import { ADMIN_URL, TestDatabase, createTestDatabase, roleUrl } from './support/test-db';

function urlFor(user: string, password: string): string {
  const u = new URL(ADMIN_URL);
  u.username = user;
  u.password = password;
  return u.toString();
}

describe('role logins', () => {
  let admin: Client;
  let db: TestDatabase;
  const tempRoles: string[] = [];

  beforeAll(async () => {
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    db = await createTestDatabase();
  });

  afterEach(async () => {
    for (const role of tempRoles.splice(0)) await admin.query(`DROP ROLE IF EXISTS "${role}"`);
  });

  afterAll(async () => {
    await db.drop();
    await admin.end();
  });

  async function tempRole(options = 'NOLOGIN'): Promise<string> {
    const role = `mf_test_role_${randomBytes(4).toString('hex')}`;
    await admin.query(`CREATE ROLE "${role}" ${options}`);
    tempRoles.push(role);
    return role;
  }

  it('sets a password that works for login without sending it to Postgres', async () => {
    const role = await tempRole();
    const password = `it's a \\ "test" $1`;
    await setLoginPassword(admin, role, password);

    const ok = new Client({ connectionString: urlFor(role, password) });
    await ok.connect();
    try {
      const { rows } = await ok.query<{ current_user: string }>('SELECT current_user');
      expect(rows[0].current_user).toBe(role);
    } finally {
      await ok.end();
    }

    const bad = new Client({ connectionString: urlFor(role, 'wrong password') });
    await expect(bad.connect()).rejects.toMatchObject({ code: '28P01' });
    await bad.end().catch(() => undefined);

    const { rows } = await admin.query<{ rolpassword: string }>('SELECT rolpassword FROM pg_authid WHERE rolname = $1', [
      role,
    ]);
    expect(rows[0].rolpassword.startsWith('SCRAM-SHA-256$4096:')).toBe(true);
    expect(rows[0].rolpassword).not.toContain(password);
  });

  it('scramVerifier is deterministic for a given salt', () => {
    const salt = Buffer.from('0123456789abcdef');
    const a = scramVerifier('secret', salt);
    expect(scramVerifier('secret', salt)).toBe(a);
    expect(scramVerifier('secret', Buffer.from('fedcba9876543210'))).not.toBe(a);
    expect(a).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  });

  it('refuses a password that is not printable ASCII, without echoing it', async () => {
    const password = 'pässwörd';
    expect(() => scramVerifier(password)).toThrow('printable ASCII');
    try {
      scramVerifier(password);
    } catch (err) {
      expect((err as Error).message).not.toContain(password);
    }
    await expect(setLoginPassword(admin, 'meterflow_app', password)).rejects.toThrow('printable ASCII');
  });

  it('refuses an unsafe role name', async () => {
    const query = jest.fn();
    await expect(setLoginPassword({ query } as unknown as Client, 'bad"name', 'x')).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses service roles that bypass row-level security', async () => {
    const plain = await tempRole();
    const bypass = await tempRole('NOLOGIN BYPASSRLS');
    await expect(assertServiceRolesRestricted(admin, [plain])).resolves.toBeUndefined();
    await expect(assertServiceRolesRestricted(admin, [plain, bypass])).rejects.toThrow(bypass);
    await expect(assertServiceRolesRestricted(admin)).resolves.toBeUndefined();
  });

  it('refuses service roles that are members of a role that bypasses row-level security', async () => {
    const bypass = await tempRole('NOLOGIN BYPASSRLS');
    const superuser = await tempRole('NOLOGIN SUPERUSER');
    const viaBypass = await tempRole();
    const viaSuperuser = await tempRole();
    const nested = await tempRole();
    await admin.query(`GRANT "${bypass}" TO "${viaBypass}"`);
    await admin.query(`GRANT "${superuser}" TO "${viaSuperuser}"`);
    await admin.query(`GRANT "${viaBypass}" TO "${nested}"`);
    for (const role of [viaBypass, viaSuperuser, nested]) {
      await expect(assertServiceRolesRestricted(admin, [role])).rejects.toThrow(role);
    }
  });

  it('configureRoleLogins gives the service roles their logins', async () => {
    const pool = new Pool({ connectionString: db.url, max: 1 });
    try {
      await configureRoleLogins(pool, { app: roleUrl(db.name, 'app'), worker: roleUrl(db.name, 'worker') });
    } finally {
      await pool.end();
    }
    for (const [role, name] of [
      ['app', 'meterflow_app'],
      ['worker', 'meterflow_worker'],
    ] as const) {
      const c = new Client({ connectionString: roleUrl(db.name, role) });
      await c.connect();
      try {
        const { rows } = await c.query<{ current_user: string }>('SELECT current_user');
        expect(rows[0].current_user).toBe(name);
      } finally {
        await c.end();
      }
    }
  });

  it('configureRoleLogins skips a URL that uses the owner', async () => {
    await expect(configureRoleLoginsWith({ app: ADMIN_URL })).resolves.toBeUndefined();
  });

  it('configureRoleLogins refuses a URL with another user and does not reveal its password', async () => {
    const url = 'postgres://someone_else:hunter2-secret@localhost:5432/x';
    const app = await configureRoleLoginsWith({ app: url }).catch((e: Error) => e);
    expect(app).toBeInstanceOf(Error);
    expect((app as Error).message).toContain('meterflow_app');
    expect((app as Error).message).not.toContain('hunter2-secret');
    const worker = await configureRoleLoginsWith({ worker: url }).catch((e: Error) => e);
    expect(worker).toBeInstanceOf(Error);
    expect((worker as Error).message).toContain('meterflow_worker');
    expect((worker as Error).message).not.toContain('hunter2-secret');
  });

  async function configureRoleLoginsWith(urls: { app?: string; worker?: string }): Promise<void> {
    const pool = new Pool({ connectionString: ADMIN_URL, max: 1 });
    try {
      await configureRoleLogins(pool, urls);
    } finally {
      await pool.end();
    }
  }
});
