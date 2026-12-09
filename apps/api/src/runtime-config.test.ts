import { describe, expect, it } from 'vitest';
import { databasePoolSize, deploymentIdentity } from './runtime-config.js';

describe('database pool configuration', () => {
  it('uses a conservative default on a shared server', () => {
    expect(databasePoolSize(undefined)).toBe(4);
  });

  it.each(['1', '4', '16', '32'])('accepts %s connections', (value) => {
    expect(databasePoolSize(value)).toBe(Number(value));
  });

  it.each(['', '0', '-1', '33', '1.5', '1e1', ' 4', 'NaN', '99999999999999999999'])(
    'rejects invalid pool size %s',
    (value) => {
      expect(() => databasePoolSize(value)).toThrow('ATLAS_DB_POOL_MAX');
    },
  );
});

describe('deployment database identity', () => {
  const env = {
    ATLAS_ENVIRONMENT: 'staging',
    ATLAS_EXPECTED_DATABASE: 'atlas_staging_example',
    ATLAS_EXPECTED_ROLE: 'atlas_staging_runtime',
  };

  it('requires the independently configured database and role', () => {
    expect(deploymentIdentity(env)).toEqual({
      environment: 'staging',
      database: env.ATLAS_EXPECTED_DATABASE,
      role: env.ATLAS_EXPECTED_ROLE,
    });
    expect(() => deploymentIdentity({})).toThrow('ATLAS_ENVIRONMENT');
    expect(() => deploymentIdentity({ ...env, ATLAS_EXPECTED_ROLE: '' })).toThrow(
      'ATLAS_EXPECTED_ROLE',
    );
    expect(() => deploymentIdentity({ ...env, ATLAS_EXPECTED_DATABASE: 'unsafe/name' })).toThrow(
      'ATLAS_EXPECTED_DATABASE',
    );
  });
});
