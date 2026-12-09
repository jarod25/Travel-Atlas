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
