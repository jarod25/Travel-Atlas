import { describe, expect, it } from 'vitest';
import { databasePoolSize } from './runtime-config.js';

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
