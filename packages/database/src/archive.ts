import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { archiveExceedsSize } from './archive-size.js';
import { jsonRecordRows } from './archive-rows.js';

// Static allowlist: no settings, connection strings, migration ledger or PostGIS system tables.
export const archiveTables = [
  'trips',
  'trip_days',
  'places',
  'visits',
  'legs',
  'route_versions',
  'route_waypoints',
  'route_proposals',
  'day_restore_legs',
  'place_external_refs',
  'evidence',
  'media_assets',
  'evidence_links',
  'visit_time_observations',
] as const;
type ArchiveTable = (typeof archiveTables)[number];

const geometryColumns: Partial<Record<ArchiveTable, string>> = {
  places: 'location',
  route_versions: 'geometry',
  route_waypoints: 'location',
  route_proposals: 'geometry',
  media_assets: 'location',
};

export const archiveLimit = 64 * 1024 * 1024;
export class ArchiveError extends Error {}

type TableManifest = { name: ArchiveTable; rows: number; sha256: string };
export type PortableArchive = {
  manifest: {
    format: 'travel-atlas';
    version: 1;
    createdAt: string;
    media: 'no-files';
    tables: TableManifest[];
  };
  tables: Record<ArchiveTable, string>;
};

export function digest(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, names: string[]) {
  return (
    Object.keys(value).length === names.length && names.every((key) => Object.hasOwn(value, key))
  );
}

function qualified(table: ArchiveTable | 'app_settings') {
  return sql`public.${sql.identifier(table)}`;
}

function* archiveRows(data: string): Generator<Record<string, unknown>> {
  try {
    yield* jsonRecordRows(data);
  } catch {
    throw new ArchiveError('Invalid table JSON: expected an array of records');
  }
}

function parseRows(data: string): Record<string, unknown>[] {
  let rows: unknown;
  try {
    rows = JSON.parse(data);
  } catch {
    throw new ArchiveError('Invalid table JSON');
  }
  if (!Array.isArray(rows) || !rows.every(record)) {
    throw new ArchiveError('Expected an array of records');
  }
  return rows;
}

// Validate parent references before any SQL trigger can traverse an imported hierarchy.
function validateHierarchy(rows: Record<string, unknown>[]) {
  const parents = new Map<string, string | null>();
  for (const row of rows) {
    if (
      typeof row.id !== 'string' ||
      (row.parent_trip_id !== null && typeof row.parent_trip_id !== 'string') ||
      parents.has(row.id)
    ) {
      throw new ArchiveError('Invalid or duplicate Trip identity');
    }
    parents.set(row.id, row.parent_trip_id);
  }
  const done = new Set<string>();
  for (const id of parents.keys()) {
    const path = new Set<string>();
    let current: string | null = id;
    while (current !== null && !done.has(current)) {
      if (path.has(current)) throw new ArchiveError('Cyclic Trip hierarchy');
      if (!parents.has(current)) throw new ArchiveError('Missing parent Trip');
      path.add(current);
      current = parents.get(current) ?? null;
    }
    for (const item of path) done.add(item);
  }
}

export function validateArchive(value: unknown): PortableArchive {
  if (
    !record(value) ||
    !exactKeys(value, ['manifest', 'tables']) ||
    !record(value.manifest) ||
    !record(value.tables)
  ) {
    throw new ArchiveError('Invalid archive envelope');
  }
  const manifest = value.manifest;
  if (
    !exactKeys(manifest, ['format', 'version', 'createdAt', 'media', 'tables']) ||
    manifest.format !== 'travel-atlas' ||
    manifest.version !== 1 ||
    manifest.media !== 'no-files' ||
    typeof manifest.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(manifest.createdAt)) ||
    !Array.isArray(manifest.tables) ||
    manifest.tables.length !== archiveTables.length ||
    Object.keys(value.tables).length !== archiveTables.length
  ) {
    throw new ArchiveError('Unsupported or incomplete archive manifest');
  }
  for (const [index, table] of archiveTables.entries()) {
    const entry: unknown = manifest.tables[index];
    const data = value.tables[table];
    if (
      !record(entry) ||
      !exactKeys(entry, ['name', 'rows', 'sha256']) ||
      entry.name !== table ||
      typeof data !== 'string' ||
      !Number.isSafeInteger(entry.rows) ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(entry.sha256)
    ) {
      throw new ArchiveError('Invalid manifest or checksum for ' + table);
    }
  }
  const archive = value as PortableArchive;
  if (archiveExceedsSize(archive.manifest, archive.tables, archiveLimit)) {
    throw new ArchiveError('Archive exceeds the 64 MiB limit');
  }
  for (const [index, table] of archiveTables.entries()) {
    const entry = archive.manifest.tables[index];
    const data = archive.tables[table];
    if (entry.sha256 !== digest(data)) {
      throw new ArchiveError('Invalid manifest or checksum for ' + table);
    }
    if (table === 'trips') {
      const rows = parseRows(data);
      if (rows.length !== entry.rows) throw new ArchiveError('Row count mismatch for ' + table);
      validateHierarchy(rows);
      continue;
    }
    const column = geometryColumns[table];
    let count = 0;
    for (const row of archiveRows(data)) {
      count++;
      if (table === 'media_assets') {
        throw new ArchiveError('Media file storage is not supported by archive version 1');
      }
      if (column) {
        const geometry = row[column];
        if (
          geometry !== null &&
          (typeof geometry !== 'string' ||
            !/^[0-9a-f]+$/.test(geometry) ||
            geometry.length % 2 !== 0)
        ) {
          throw new ArchiveError('Invalid EWKB geometry in ' + table);
        }
      }
    }
    if (count !== entry.rows) throw new ArchiveError('Row count mismatch for ' + table);
  }
  return archive;
}

/** This checks the envelope and checksums, not relational restore compatibility. */
export function inspectArchive(value: unknown) {
  const archive = validateArchive(value);
  return {
    ...archive.manifest,
    totalRows: archive.manifest.tables.reduce((sum, table) => sum + table.rows, 0),
  };
}

async function configureTransaction(db: PostgresJsDatabase) {
  await db.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
  await db.execute(sql`SET LOCAL DateStyle = 'ISO, YMD'`);
  await db.execute(sql`SET LOCAL search_path = public`);
  await db.execute(sql`SET LOCAL statement_timeout = '60s'`);
  await db.execute(sql`SET LOCAL lock_timeout = '5s'`);
}

async function minimumGeometryBytes(db: PostgresJsDatabase, table: ArchiveTable) {
  const column = geometryColumns[table];
  if (!column) return 0;
  const [minimum] = await db.execute(sql`
    SELECT COALESCE(SUM(ST_NPoints(t.${sql.identifier(column)})::bigint), 0) * 32 AS bytes
    FROM ${qualified(table)} t
  `);
  return Number(minimum.bytes);
}

export async function snapshotArchiveTable(
  db: PostgresJsDatabase,
  table: ArchiveTable,
  maxBytes = archiveLimit,
  geometryMinimum?: number,
) {
  // Use PostgreSQL's own JSON text to preserve timestamp precision and arbitrary
  // JSONB numbers. Explicit little-endian EWKB preserves exact geometry and SRID.
  const column = geometryColumns[table];
  if (maxBytes < 2) throw new ArchiveError('Archive exceeds the 64 MiB limit');
  if (column) {
    // Two double coordinates require at least 16 EWKB bytes, encoded as 32 hex
    // characters. Reject giant geometries before allocating their hex/JSON forms.
    const minimum = geometryMinimum ?? (await minimumGeometryBytes(db, table));
    if (minimum > maxBytes) {
      throw new ArchiveError('Archive exceeds the 64 MiB limit');
    }
  }
  const row = column
    ? sql`to_jsonb(t) || jsonb_build_object(
        ${column}::text, encode(ST_AsEWKB(t.${sql.identifier(column)}, 'NDR'), 'hex')
      )`
    : sql`to_jsonb(t)`;
  const order = table === 'day_restore_legs' ? sql`t.day_id, t.leg_id` : sql`t.id`;
  // JSONB's array text consists of the individual canonical row texts joined
  // with comma-space, enclosed in brackets. Count bytes before jsonb_agg can
  // allocate an arbitrarily large aggregate. Both reads share the caller's
  // repeatable-read snapshot or the locked restore transaction.
  const [budget] = await db.execute(sql`
    SELECT count(*)::int AS rows,
      COALESCE(SUM(octet_length((${row})::text)::bigint), 0)
        + 2 + 2 * GREATEST(count(*) - 1, 0) AS bytes
    FROM ${qualified(table)} t
  `);
  if (Number(budget.bytes) > maxBytes) {
    throw new ArchiveError('Archive exceeds the 64 MiB limit');
  }
  const [result] = await db.execute(sql`
    SELECT COALESCE(jsonb_agg(${row} ORDER BY ${order}), '[]'::jsonb)::text AS data
    FROM ${qualified(table)} t
  `);
  if (typeof result.data !== 'string') throw new ArchiveError('Could not read ' + table);
  const bytes = Buffer.byteLength(result.data, 'utf8');
  if (bytes > maxBytes || bytes !== Number(budget.bytes)) {
    throw new ArchiveError('Archive size changed while reading ' + table);
  }
  return { rows: Number(budget.rows), data: result.data };
}

export async function exportArchive(db: PostgresJsDatabase): Promise<PortableArchive> {
  return db.transaction(
    async (tx) => {
      await configureTransaction(tx);
      // Fail before serializing any other table if the archive cannot include media.
      const [media] = await tx.execute(sql`
        SELECT EXISTS(SELECT 1 FROM public.media_assets) AS present
      `);
      if (media.present)
        throw new ArchiveError('Export refused: media files cannot yet be included');
      // Geometry alone can prove the archive cannot fit. Check the largest
      // likely contributors before materializing any table JSON. Reuse these
      // lower bounds within this same repeatable-read snapshot.
      const geometryMinimums = new Map<ArchiveTable, number>();
      let minimumTotal = 0;
      for (const table of [
        'route_versions',
        'route_proposals',
        'places',
        'route_waypoints',
      ] as const) {
        const minimum = await minimumGeometryBytes(tx, table);
        geometryMinimums.set(table, minimum);
        minimumTotal += minimum;
        if (minimumTotal > archiveLimit) throw new ArchiveError('Archive exceeds the 64 MiB limit');
      }
      const manifest: PortableArchive['manifest'] = {
        format: 'travel-atlas',
        version: 1,
        createdAt: new Date().toISOString(),
        media: 'no-files',
        tables: [],
      };
      const tables = {} as PortableArchive['tables'];
      let bytes = 0;
      for (const table of archiveTables) {
        const { rows, data } = await snapshotArchiveTable(
          tx,
          table,
          archiveLimit - bytes,
          geometryMinimums.get(table),
        );
        bytes += Buffer.byteLength(data, 'utf8');
        if (bytes > archiveLimit) throw new ArchiveError('Archive exceeds the 64 MiB limit');
        tables[table] = data;
        manifest.tables.push({ name: table, rows, sha256: digest(data) });
      }
      return validateArchive({ manifest, tables });
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export async function restoreArchive(db: PostgresJsDatabase, input: unknown): Promise<void> {
  const archive = validateArchive(input);
  await db.transaction(async (tx) => {
    await configureTransaction(tx);
    const [target] = await tx.execute(sql`SELECT current_database() AS name`);
    if (typeof target.name !== 'string' || !/^atlas_restore_[a-z0-9_]+$/.test(target.name)) {
      throw new ArchiveError('Restore requires a dedicated atlas_restore_* database');
    }

    // Keep normal application writes out of the target during the entire restore.
    const targets = [...archiveTables, 'app_settings'] as const;
    await tx.execute(sql`
      LOCK TABLE ${sql.join(targets.map(qualified), sql`, `)} IN ACCESS EXCLUSIVE MODE
    `);
    for (const table of targets) {
      const [existing] = await tx.execute(
        sql`SELECT EXISTS(SELECT 1 FROM ${qualified(table)}) AS present`,
      );
      if (existing.present) throw new ArchiveError('Restore target is not empty: ' + table);
    }

    // Only this FK is deferred; all other constraints and triggers remain enabled.
    await tx.execute(sql`SET CONSTRAINTS legs_selected_version_same_leg_fk DEFERRED`);
    const columns = await tx.execute(sql`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public'
    `);
    for (const table of archiveTables) {
      const data = archive.tables[table];
      const rows = parseRows(data);
      const names = columns
        .filter((column) => column.table_name === table)
        .map((column) => String(column.column_name));
      if (!names.length) throw new ArchiveError('Missing schema for ' + table);
      for (const row of rows) {
        if (
          Object.keys(row).length !== names.length ||
          !names.every((name) => Object.hasOwn(row, name))
        ) {
          throw new ArchiveError('Unexpected or missing columns in ' + table);
        }
      }
      if (rows.length) {
        await tx.execute(sql`
          INSERT INTO ${qualified(table)}
          SELECT * FROM jsonb_populate_recordset(NULL::${qualified(table)}, ${data}::jsonb)
        `);
      }
    }
    await tx.execute(sql`SET CONSTRAINTS legs_selected_version_same_leg_fk IMMEDIATE`);

    // Compare every restored table before commit, including all timestamps,
    // IDs, certainty, source links, and geometry bytes. Never silently normalize.
    for (const table of archiveTables) {
      const restored = await snapshotArchiveTable(tx, table);
      if (restored.data !== archive.tables[table]) {
        throw new ArchiveError('Round-trip mismatch for ' + table);
      }
    }
  });
}
