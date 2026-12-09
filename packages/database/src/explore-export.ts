import type { Sql } from 'postgres';

export type ExploreExportQuery = {
  tripId?: string;
  fromDate?: string;
  toDate?: string;
  transportMode?: string;
  confidence?: string;
};

/**
 * One snapshot for both Points and routes, with bounded cursor batches.
 * The closing JSON delimiter is emitted only after a successful COMMIT.
 * No display simplification, aggregation or silent truncation.
 */
export async function* streamExploreExport(
  client: Sql,
  query: ExploreExportQuery,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  signal?.throwIfAborted();
  const connection = await client.reserve();
  let committed = false;
  let begun = false;
  try {
    signal?.throwIfAborted();
    await connection`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    begun = true;
    await connection`SET LOCAL statement_timeout = '30s'`;
    await connection`SET LOCAL idle_in_transaction_session_timeout = '30s'`;
    const { tripId, fromDate, toDate, transportMode, confidence } = query;
    const activeTrips = connection`
      WITH RECURSIVE active_trips(id) AS (
        SELECT id FROM trips WHERE parent_trip_id IS NULL AND NOT is_archived
        UNION ALL
        SELECT t.id FROM trips t JOIN active_trips a ON t.parent_trip_id = a.id
        WHERE NOT t.is_archived
      ), scoped_trips(id) AS (
        ${
          tripId
            ? connection`SELECT id FROM active_trips WHERE id = ${tripId}::uuid
                 UNION ALL SELECT t.id FROM trips t JOIN scoped_trips s ON t.parent_trip_id = s.id
                 WHERE NOT t.is_archived`
            : connection`SELECT id FROM active_trips`
        }
      )
    `;
    const dateFilter = connection`
      ${fromDate ? connection`AND td.local_date >= ${fromDate}::date` : connection``}
      ${toDate ? connection`AND td.local_date <= ${toDate}::date` : connection``}
    `;
    let first = true;
    yield '{"type":"FeatureCollection","features":[';
    if (!transportMode) {
      const points = connection<{ feature: string }[]>`
        ${activeTrips}
        SELECT json_build_object(
          'type', 'Feature',
          'geometry', json_build_object(
            'type', 'Point', 'coordinates', json_build_array(ST_X(p.location), ST_Y(p.location))
          ),
          'properties', json_build_object(
            'kind', 'visit', 'visitId', v.id, 'tripId', v.trip_id,
            'dayId', td.id, 'placeId', p.id, 'name', p.name,
            'localDate', td.local_date::text, 'locationConfidence', p.location_confidence
          )
        )::text AS feature
        FROM visits v JOIN places p ON p.id = v.place_id
        JOIN trip_days td ON td.id = v.trip_day_id
        WHERE NOT v.is_archived AND NOT td.is_archived
          AND v.trip_id IN (SELECT id FROM scoped_trips)
          AND p.location IS NOT NULL
          ${dateFilter}
          ${confidence ? connection`AND p.location_confidence = ${confidence}` : connection``}
      `;
      for await (const rows of points.cursor(128)) {
        for (const row of rows) {
          signal?.throwIfAborted();
          yield (first ? '' : ',') + row.feature;
          first = false;
        }
      }
    }
    const routes = connection<{ feature: string }[]>`
      ${activeTrips}
      SELECT json_build_object(
        'type', 'Feature', 'geometry', ST_AsGeoJSON(rv.geometry, 15)::json,
        'properties', json_build_object(
          'kind', 'route', 'tripId', l.trip_id, 'dayId', td.id, 'legId', l.id,
          'routeVersionId', rv.id, 'confidence', rv.confidence,
          'transportMode', l.transport_mode, 'movementConfidence', l.movement_confidence,
          'localDate', td.local_date::text
        )
      )::text AS feature
      FROM legs l JOIN route_versions rv ON rv.id = l.selected_route_version_id
      JOIN visits v ON v.id = l.from_visit_id JOIN visits v2 ON v2.id = l.to_visit_id
      JOIN trip_days td ON td.id = v.trip_day_id JOIN trip_days td2 ON td2.id = v2.trip_day_id
      WHERE l.is_current AND l.trip_id IN (SELECT id FROM scoped_trips)
        AND v.trip_id IN (SELECT id FROM active_trips)
        AND v2.trip_id IN (SELECT id FROM active_trips)
        AND NOT v.is_archived AND NOT v2.is_archived
        AND NOT td.is_archived AND NOT td2.is_archived
        AND GeometryType(rv.geometry) IN ('LINESTRING', 'MULTILINESTRING')
        ${dateFilter}
        ${transportMode ? connection`AND l.transport_mode = ${transportMode}` : connection``}
        ${confidence ? connection`AND rv.confidence = ${confidence}` : connection``}
    `;
    for await (const rows of routes.cursor(4)) {
      for (const row of rows) {
        signal?.throwIfAborted();
        yield (first ? '' : ',') + row.feature;
        first = false;
      }
    }
    signal?.throwIfAborted();
    await connection`COMMIT`;
    committed = true;
  } finally {
    try {
      if (begun && !committed) await connection`ROLLBACK`;
    } finally {
      await connection.release();
    }
  }
  yield ']}';
}
