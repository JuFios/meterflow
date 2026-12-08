import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'crypto';
import type { Client, Pool, PoolClient } from 'pg';

export const APP_ROLE = 'meterflow_app';
export const WORKER_ROLE = 'meterflow_worker';
export const AUTH_ROLE = 'meterflow_auth';
export const AGGREGATES_ROLE = 'meterflow_aggregates';
export const SERVICE_ROLES = [APP_ROLE, WORKER_ROLE, AUTH_ROLE, AGGREGATES_ROLE] as const;

const ROLE_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * Builds a SCRAM-SHA-256 verifier in the format Postgres stores (RFC 5802 / RFC 7677).
 * Postgres applies SASLprep to passwords; only printable ASCII is accepted so the result is exact.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  if (!PRINTABLE_ASCII.test(password)) throw new Error('role passwords must be printable ASCII');
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/** Gives a role a login and a password. Only the verifier is sent, so the password cannot reach statement logs. */
export async function setLoginPassword(owner: Pool | PoolClient | Client, role: string, password: string): Promise<void> {
  if (!ROLE_NAME_PATTERN.test(role)) throw new Error('unsafe role name');
  const verifier = scramVerifier(password);
  // The verifier contains only base64 characters, '$', ':' and digits, so it is safe to inline;
  // utility statements cannot take parameters.
  await owner.query(`ALTER ROLE "${role}" WITH LOGIN PASSWORD '${verifier}'`);
}

function credentialsOf(url: string, variable: string): { user: string; password: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${variable} is not a valid connection URL`);
  }
  return { user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) };
}

/**
 * Sets the login password of the service roles from the passwords in their connection URLs.
 * A URL that uses the owner itself is skipped, so the roles can be configured before the services switch to them.
 */
export async function configureRoleLogins(owner: Pool, urls: { app?: string; worker?: string }): Promise<void> {
  const { rows } = await owner.query<{ current_user: string }>('SELECT current_user');
  const ownerName = rows[0].current_user;
  const targets: Array<{ url: string | undefined; variable: string; role: string }> = [
    { url: urls.app, variable: 'DATABASE_URL', role: APP_ROLE },
    { url: urls.worker, variable: 'WORKER_DATABASE_URL', role: WORKER_ROLE },
  ];
  for (const { url, variable, role } of targets) {
    if (!url) continue;
    const { user, password } = credentialsOf(url, variable);
    if (user === ownerName) continue;
    if (user !== role) throw new Error(`${variable} must use the role ${role}, not ${user}`);
    if (!password) throw new Error(`${variable} must include a password for the role ${role}`);
    await setLoginPassword(owner, role, password);
  }
}

/**
 * Refuses service roles that are superusers or have BYPASSRLS, or are members of such a role (they could
 * `SET ROLE` to it). Roles are cluster-wide and migration 0005 keeps a role that already exists, so a role
 * created elsewhere with bypass rights would silently switch off row-level security for the service that uses it.
 */
export async function assertServiceRolesRestricted(
  owner: Pool | PoolClient | Client,
  roles: readonly string[] = SERVICE_ROLES,
): Promise<void> {
  const { rows } = await owner.query<{ rolname: string }>(
    `SELECT s.rolname FROM pg_roles s
      WHERE s.rolname = ANY($1)
        AND EXISTS (SELECT 1 FROM pg_roles r
                     WHERE (r.rolsuper OR r.rolbypassrls) AND pg_has_role(s.oid, r.oid, 'MEMBER'))
      ORDER BY s.rolname`,
    [[...roles]],
  );
  if (rows.length > 0) {
    const names = rows.map((r) => r.rolname).join(', ');
    throw new Error(
      `service roles must not bypass row-level security: ${names} is a superuser, has BYPASSRLS or is a member of such a role`,
    );
  }
}
