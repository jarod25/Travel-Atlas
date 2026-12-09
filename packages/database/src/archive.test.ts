import { describe, expect, it } from 'vitest';
import { archiveTables, digest, inspectArchive, validateArchive } from './archive.js';
import type { PortableArchive } from './archive.js';

function archive(): PortableArchive {
  const tables = Object.fromEntries(archiveTables.map((name) => [name, '[]']));
  return {
    manifest: {
      format: 'travel-atlas',
      version: 1,
      createdAt: '2026-12-09T00:00:00.000Z',
      media: 'no-files',
      tables: archiveTables.map((name) => ({ name, rows: 0, sha256: digest('[]') })),
    },
    tables: tables as PortableArchive['tables'],
  };
}

function replace(archive: PortableArchive, name: keyof PortableArchive['tables'], rows: unknown[]) {
  const data = JSON.stringify(rows);
  archive.tables[name] = data;
  const item = archive.manifest.tables.find((entry) => entry.name === name)!;
  item.rows = rows.length;
  item.sha256 = digest(data);
}

describe('Portable archive validation', () => {
  it('accepts only the complete versioned allowlist', () => {
    const valid = archive();
    expect(validateArchive(valid)).toEqual(valid);
    const invalid = { ...valid, tables: { ...valid.tables, app_settings: '[]' } };
    expect(() => validateArchive(invalid)).toThrow('manifest');
    expect(() =>
      validateArchive({ ...valid, manifest: { ...valid.manifest, version: 2 } }),
    ).toThrow('manifest');
  });

  it('rejects unknown envelope fields and summarizes only the manifest', () => {
    const valid = archive();
    expect(inspectArchive(valid)).toMatchObject({ format: 'travel-atlas', totalRows: 0 });
    expect(inspectArchive(valid)).not.toHaveProperty('tables.trips');
    expect(() => validateArchive({ ...valid, credentials: 'synthetic' })).toThrow('envelope');
    expect(() =>
      validateArchive({ ...valid, manifest: { ...valid.manifest, extra: true } }),
    ).toThrow('manifest');
  });

  it('rejects tampered table data and invalid row counts', () => {
    const bad = archive();
    bad.tables.trips = '[{}]';
    expect(() => validateArchive(bad)).toThrow('checksum');
    bad.manifest.tables[0].sha256 = digest(bad.tables.trips);
    expect(() => validateArchive(bad)).toThrow('Row count');
  });

  it('rejects cycles before hierarchy triggers and missing parent references', () => {
    const bad = archive();
    replace(bad, 'trips', [
      { id: 'a', parent_trip_id: 'b' },
      { id: 'b', parent_trip_id: 'a' },
    ]);
    expect(() => validateArchive(bad)).toThrow('Cyclic');
    replace(bad, 'trips', [{ id: 'a', parent_trip_id: 'missing' }]);
    expect(() => validateArchive(bad)).toThrow('Missing parent');
  });

  it('rejects malformed EWKB and duplicate Trip identities before SQL', () => {
    const bad = archive();
    replace(bad, 'places', [{ location: 'not-hex' }]);
    expect(() => validateArchive(bad)).toThrow('EWKB');
    replace(bad, 'places', [{ location: null }]);
    replace(bad, 'trips', [
      { id: 'same', parent_trip_id: null },
      { id: 'same', parent_trip_id: null },
    ]);
    expect(() => validateArchive(bad)).toThrow('duplicate Trip');
  });

  it('does not claim to preserve media files that cannot be included', () => {
    const bad = archive();
    replace(bad, 'media_assets', [{ id: 'a' }]);
    expect(() => validateArchive(bad)).toThrow('Media file storage');
  });
});
