/** Bound the API's database concurrency on shared hosts. */
export function databasePoolSize(value: string | undefined): number {
  if (value === undefined) return 4;
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new Error('ATLAS_DB_POOL_MAX must be an integer from 1 to 32');
  }
  const size = Number(value);
  if (size > 32) {
    throw new Error('ATLAS_DB_POOL_MAX must be an integer from 1 to 32');
  }
  return size;
}

/** Separate explicit deployment identity from the connection string. */
export function deploymentIdentity(env: NodeJS.ProcessEnv) {
  const environment = env.ATLAS_ENVIRONMENT;
  const database = env.ATLAS_EXPECTED_DATABASE ?? '';
  const role = env.ATLAS_EXPECTED_ROLE ?? '';
  if (environment !== 'production' && environment !== 'staging') {
    throw new Error('ATLAS_ENVIRONMENT must be production or staging in owner mode');
  }
  const identifier = /^[a-z][a-z0-9_]{0,62}$/;
  if (!identifier.test(database) || !identifier.test(role)) {
    throw new Error('Explicit ATLAS_EXPECTED_DATABASE and ATLAS_EXPECTED_ROLE are required');
  }
  return { environment, database, role };
}
