import { Client } from 'pg';
import { ADMIN_URL, templateName } from './test-db';

export default async function globalTeardown(): Promise<void> {
  const runId = process.env.MF_TEST_RUN_ID;
  if (!runId || !/^[0-9a-f]+$/.test(runId)) return;

  const client = new Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    const res = await client.query<{ datname: string }>(
      'SELECT datname FROM pg_database WHERE datname LIKE $1',
      [`mf\\_test\\_${runId}\\_%`],
    );
    await client.query(`DROP DATABASE IF EXISTS "${templateName()}" WITH (FORCE)`);
    for (const { datname } of res.rows) {
      if (!/^mf_test_[0-9a-f_]+$/.test(datname)) continue;
      await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    }
  } finally {
    await client.end();
  }
}
