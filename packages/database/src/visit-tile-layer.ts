import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

// Eight cells per tile axis: at most 64 point features for a 512 px map tile.
export const visitTileGridSize = 8;

/**
 * Append a point layer to the same MVT query/snapshot as the route layer.
 * A point on a shared edge belongs to exactly one tile (half-open bounds).
 * The outer edges of the Mercator world are inclusive.
 */
export function visitTileLayer(query: {
  z: number;
  x: number;
  y: number;
  fromDate?: string;
  toDate?: string;
  confidence?: string;
}): SQL {
  const { z, x, y, fromDate, toDate, confidence } = query;
  const grid = visitTileGridSize;
  return sql`
    , point_bounds AS (
      SELECT tile, ST_Transform(tile, 4326) AS geographic FROM bounds
    ), point_places AS MATERIALIZED (
      SELECT p.id, ST_Transform(p.location, 3857) AS projected
      FROM point_bounds b
      JOIN places p ON p.location && b.geographic
      WHERE ST_X(p.location) >= ST_XMin(b.geographic)
        AND ST_Y(p.location) >= ST_YMin(b.geographic)
        AND (
          ST_X(p.location) < ST_XMax(b.geographic)
          OR (${x === 2 ** z - 1} AND ST_X(p.location) <= ST_XMax(b.geographic))
        )
        AND (
          ST_Y(p.location) < ST_YMax(b.geographic)
          OR (${y === 0} AND ST_Y(p.location) <= ST_YMax(b.geographic))
        )
        ${confidence ? sql`AND p.location_confidence = ${confidence}` : sql``}
    ), visit_counts AS MATERIALIZED (
      SELECT v.place_id, count(*) AS point_count,
        min(v.id::text) AS singleton_id,
        min(v.trip_id::text) AS first_trip_id, max(v.trip_id::text) AS last_trip_id
      FROM point_places p
      JOIN visits v ON v.place_id = p.id
      JOIN trip_days td ON td.id = v.trip_day_id
      WHERE NOT v.is_archived AND NOT td.is_archived
        AND v.trip_id IN (SELECT id FROM scoped_trips)
        ${fromDate ? sql`AND td.local_date >= ${fromDate}::date` : sql``}
        ${toDate ? sql`AND td.local_date <= ${toDate}::date` : sql``}
      GROUP BY v.place_id
    ), visit_buckets AS (
      SELECT gx, gy, sum(point_count) AS point_count,
        sum(px * point_count) / sum(point_count)::double precision AS px,
        sum(py * point_count) / sum(point_count)::double precision AS py,
        min(singleton_id)::uuid AS singleton_id,
        CASE WHEN min(first_trip_id) = max(last_trip_id)
          THEN min(first_trip_id) ELSE NULL END AS trip_id
      FROM (
        SELECT c.point_count, c.singleton_id, c.first_trip_id, c.last_trip_id,
          ST_X(projected) AS px, ST_Y(projected) AS py,
          LEAST(${grid - 1}, GREATEST(0, FLOOR(
            (ST_X(projected) - ST_XMin(tile)) / (ST_XMax(tile) - ST_XMin(tile)) * ${grid}
          )))::int AS gx,
          LEAST(${grid - 1}, GREATEST(0, FLOOR(
            (ST_Y(projected) - ST_YMin(tile)) / (ST_YMax(tile) - ST_YMin(tile)) * ${grid}
          )))::int AS gy
        FROM point_places p JOIN visit_counts c ON c.place_id = p.id
        CROSS JOIN point_bounds
      ) mapped GROUP BY gx, gy
    ), visit_encoded AS (
      SELECT CASE WHEN a.point_count = 1 THEN 'visit' ELSE 'cluster' END AS kind,
        a.point_count::text AS "pointCount", a.trip_id AS "tripId",
        v.id::text AS "visitId", td.id::text AS "dayId", p.id::text AS "placeId",
        p.name, td.local_date::text AS "localDate", p.location_confidence AS "locationConfidence",
        ${z}::int AS "tileZoom",
        ST_AsMVTGeom(ST_SetSRID(ST_MakePoint(a.px, a.py), 3857), b.tile, 4096, 64, true) AS geom
      FROM visit_buckets a
      CROSS JOIN point_bounds b
      LEFT JOIN visits v ON a.point_count = 1 AND v.id = a.singleton_id
      LEFT JOIN places p ON p.id = v.place_id
      LEFT JOIN trip_days td ON td.id = v.trip_day_id
    ), visit_payload AS (
      SELECT COALESCE(ST_AsMVT(visit_encoded, 'visits', 4096, 'geom'), ''::bytea) AS data
      FROM visit_encoded WHERE geom IS NOT NULL AND NOT ST_IsEmpty(geom)
    )
  `;
}
