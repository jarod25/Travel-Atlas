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
    ), visit_positions AS (
      SELECT v.id AS visit_id, v.trip_id,
        ST_Transform(p.location, 3857) AS projected
      FROM point_bounds b
      JOIN places p ON p.location && b.geographic
      JOIN visits v ON v.place_id = p.id
      JOIN trip_days td ON td.id = v.trip_day_id
      WHERE NOT v.is_archived AND NOT td.is_archived
        AND v.trip_id IN (SELECT id FROM scoped_trips)
        AND ST_X(p.location) >= ST_XMin(b.geographic)
        AND ST_Y(p.location) >= ST_YMin(b.geographic)
        AND (
          ST_X(p.location) < ST_XMax(b.geographic)
          OR (${x === 2 ** z - 1} AND ST_X(p.location) <= ST_XMax(b.geographic))
        )
        AND (
          ST_Y(p.location) < ST_YMax(b.geographic)
          OR (${y === 0} AND ST_Y(p.location) <= ST_YMax(b.geographic))
        )
        ${fromDate ? sql`AND td.local_date >= ${fromDate}::date` : sql``}
        ${toDate ? sql`AND td.local_date <= ${toDate}::date` : sql``}
        ${confidence ? sql`AND p.location_confidence = ${confidence}` : sql``}
    ), visit_buckets AS (
      SELECT gx, gy, count(*) AS point_count,
        avg(px) AS px, avg(py) AS py, min(visit_id::text)::uuid AS singleton_id,
        CASE WHEN min(trip_id::text) = max(trip_id::text)
          THEN min(trip_id::text) ELSE NULL END AS trip_id
      FROM (
        SELECT visit_id, trip_id, ST_X(projected) AS px, ST_Y(projected) AS py,
          LEAST(${grid - 1}, GREATEST(0, FLOOR(
            (ST_X(projected) - ST_XMin(tile)) / (ST_XMax(tile) - ST_XMin(tile)) * ${grid}
          )))::int AS gx,
          LEAST(${grid - 1}, GREATEST(0, FLOOR(
            (ST_Y(projected) - ST_YMin(tile)) / (ST_YMax(tile) - ST_YMin(tile)) * ${grid}
          )))::int AS gy
        FROM visit_positions CROSS JOIN point_bounds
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
