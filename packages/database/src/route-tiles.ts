import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { visitTileLayer } from './visit-tile-layer.js';

export type RouteTileQuery = {
  z: number;
  x: number;
  y: number;
  tripId?: string;
  fromDate?: string;
  toDate?: string;
  transportMode?: string;
  confidence?: string;
  includeVisits?: boolean;
};

export type RouteTileResult = { status: 'ok'; data: Buffer } | { status: 'too_large' };

export function validRouteTile(z: number, x: number, y: number): boolean {
  return (
    Number.isInteger(z) &&
    z >= 5 &&
    z <= 18 &&
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 &&
    y >= 0 &&
    x < 2 ** z &&
    y < 2 ** z
  );
}

const featureLimit = 5000;
const byteLimit = 2 * 1024 * 1024;

/** Display-only MVT route tile. Original versions and export never use this representation. */
export async function getRouteTile(
  db: PostgresJsDatabase,
  query: RouteTileQuery,
): Promise<RouteTileResult> {
  const { z, x, y, tripId, fromDate, toDate, transportMode, confidence } = query;
  const includeVisits = query.includeVisits && !transportMode;
  const data = includeVisits ? sql`payload.data || visit_payload.data` : sql`payload.data`;
  if (!validRouteTile(z, x, y)) throw new RangeError('Invalid route tile');
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
      // Small interactive spatial queries benefit from avoiding per-request JIT compilation.
      await tx.execute(sql`SET LOCAL jit = off`);
      const [row] = await tx.execute(sql`
        WITH RECURSIVE active_trips(id) AS (
          SELECT id FROM trips WHERE parent_trip_id IS NULL AND is_archived = false
          UNION ALL
          SELECT t.id FROM trips t JOIN active_trips a ON t.parent_trip_id = a.id
          WHERE t.is_archived = false
        ), scoped_trips(id) AS (
          ${
            tripId
              ? sql`SELECT id FROM active_trips WHERE id = ${tripId}::uuid
                    UNION ALL
                    SELECT t.id FROM trips t JOIN scoped_trips s ON t.parent_trip_id = s.id
                    WHERE t.is_archived = false`
              : sql`SELECT id FROM active_trips`
          }
        ), bounds AS (
          SELECT ST_TileEnvelope(${z}::int, ${x}::int, ${y}::int) AS tile,
            ST_Transform(ST_Intersection(
              ST_TileEnvelope(${z}::int, ${x}::int, ${y}::int, margin => 64.0 / 4096),
              ST_TileEnvelope(0, 0, 0)
            ), 4326) AS wgs84
        ), candidates AS MATERIALIZED (
          SELECT l.trip_id, l.id AS leg_id, rv.id AS version_id, td.id AS day_id,
            td.local_date, l.transport_mode, l.movement_confidence, rv.confidence
          FROM route_versions rv
          JOIN legs l ON l.selected_route_version_id = rv.id
          JOIN visits v ON v.id = l.from_visit_id
          JOIN visits v2 ON v2.id = l.to_visit_id
          JOIN trip_days td ON td.id = v.trip_day_id
          JOIN trip_days td2 ON td2.id = v2.trip_day_id
          CROSS JOIN bounds b
          WHERE l.is_current = true AND l.trip_id IN (SELECT id FROM scoped_trips)
            AND v.trip_id IN (SELECT id FROM active_trips)
            AND v2.trip_id IN (SELECT id FROM active_trips)
            AND NOT v.is_archived AND NOT v2.is_archived
            AND NOT td.is_archived AND NOT td2.is_archived
            AND rv.geometry && b.wgs84 AND ST_Intersects(rv.geometry, b.wgs84)
            ${fromDate ? sql`AND td.local_date >= ${fromDate}::date` : sql``}
            ${toDate ? sql`AND td.local_date <= ${toDate}::date` : sql``}
            ${transportMode ? sql`AND l.transport_mode = ${transportMode}` : sql``}
            ${confidence ? sql`AND rv.confidence = ${confidence}` : sql``}
          LIMIT ${featureLimit + 1}
        ), budget AS (
          SELECT count(*) AS count FROM candidates
        ), encoded AS (
          SELECT c.trip_id::text AS "tripId", c.day_id::text AS "dayId",
            c.leg_id::text AS "legId", c.version_id::text AS "routeVersionId",
            c.local_date::text AS "localDate", c.transport_mode AS "transportMode",
            c.movement_confidence AS "movementConfidence", c.confidence,
            ST_AsMVTGeom(
              ST_Transform(ST_CollectionExtract(
                ST_ClipByBox2D(rv.geometry, Box2D(b.wgs84)), 2
              ), 3857), b.tile, 4096, 64, true
            ) AS geom
          FROM candidates c
          JOIN route_versions rv ON rv.id = c.version_id
          CROSS JOIN bounds b CROSS JOIN budget
          WHERE budget.count <= ${featureLimit}
        ), payload AS (
          SELECT COALESCE(ST_AsMVT(encoded, 'routes', 4096, 'geom'), ''::bytea) AS data
          FROM encoded WHERE geom IS NOT NULL AND NOT ST_IsEmpty(geom)
            AND GeometryType(geom) IN ('LINESTRING', 'MULTILINESTRING')
        )
        ${includeVisits ? visitTileLayer(query) : sql``}
        SELECT CASE WHEN budget.count > ${featureLimit}
            OR octet_length(${data}) > ${byteLimit} THEN NULL
            ELSE ${data} END AS data
        FROM budget CROSS JOIN payload
        ${includeVisits ? sql`CROSS JOIN visit_payload` : sql``}
      `);
      if (row?.data === null) return { status: 'too_large' };
      if (!Buffer.isBuffer(row?.data)) throw new Error('Invalid tile result');
      return { status: 'ok', data: row.data };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
