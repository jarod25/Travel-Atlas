import postgres from 'postgres';

type ExpectedIdentity = { database: string; role: string };

/** Check the connected server, not merely the connection string. Never log credentials. */
export async function verifyDatabaseIdentity(url: string, expected: ExpectedIdentity) {
  const client = postgres(url, { max: 1, connect_timeout: 5 });
  try {
    const [row] = await client<{ database_name: string; role_name: string }[]>`
      SELECT current_database()::text AS database_name, current_user::text AS role_name
    `;
    if (row.database_name !== expected.database || row.role_name !== expected.role) {
      throw new Error('Database identity mismatch');
    }
  } catch {
    throw new Error('Deployment database identity could not be verified');
  } finally {
    await client.end({ timeout: 5 });
  }
}
