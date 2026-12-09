import { expect, it } from 'vitest';
import postgres from 'postgres';
import { verifyDatabaseIdentity } from '../../packages/database/src/database-identity';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL must target a disposable integration database');

it('checks the actual connected database and effective role', async () => {
  const client = postgres(url, { max: 1 });
  try {
    const [row] = await client<{ database_name: string; role_name: string }[]>`
      SELECT current_database()::text AS database_name, current_user::text AS role_name
    `;
    const expected = { database: row.database_name, role: row.role_name };
    await expect(verifyDatabaseIdentity(url, expected)).resolves.toBeUndefined();
    await expect(
      verifyDatabaseIdentity(url, { ...expected, database: expected.database + '_wrong' }),
    ).rejects.toThrow('identity could not be verified');
    await expect(
      verifyDatabaseIdentity(url, { ...expected, role: expected.role + '_wrong' }),
    ).rejects.toThrow('identity could not be verified');
  } finally {
    await client.end();
  }
});
