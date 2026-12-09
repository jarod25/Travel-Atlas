import type { Sql } from 'postgres';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const publicProjectionLimit = 16 * 1024 * 1024;

export class PublicProjectionError extends Error {}

type Selection = Map<string, { alias: string; label: string }>;

export function preparePublicSelection(input: unknown): Selection {
  if (!Array.isArray(input) || input.length < 1 || input.length > 1000) {
    throw new PublicProjectionError('Select 1 to 1000 explicit Trip IDs and public labels');
  }
  const selection: Selection = new Map();
  for (const item of input) {
    if (
      typeof item !== 'object' ||
      item === null ||
      Object.keys(item).length !== 2 ||
      typeof item.tripId !== 'string' ||
      !uuid.test(item.tripId) ||
      typeof item.label !== 'string' ||
      !item.label.trim() ||
      item.label.length > 100 ||
      [...item.label].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    ) {
      throw new PublicProjectionError('Invalid public selection entry');
    }
    const id = item.tripId.toLowerCase();
    if (selection.has(id)) throw new PublicProjectionError('Duplicate Trip selection');
    selection.set(id, { alias: 'trip-' + (selection.size + 1), label: item.label.trim() });
  }
  return selection;
}

type ProjectionRow = {
  trip_id: string;
  geometry: string;
  certainty: string;
  transport_mode?: string | null;
};

function encodeFeature(row: ProjectionRow, kind: 'visit' | 'route', selection: Selection) {
  const trip = selection.get(row.trip_id);
  if (!trip) throw new PublicProjectionError('Unexpected Trip outside public selection');
  // Construct a fresh allowlisted object. Never serialize DB rows or private properties.
  const properties = {
    kind,
    tripId: trip.alias,
    tripLabel: trip.label,
    ...(kind === 'visit'
      ? { locationConfidence: row.certainty }
      : { confidence: row.certainty, transportMode: row.transport_mode ?? null }),
  };
  return (
    '{"type":"Feature","geometry":' +
    row.geometry +
    ',"properties":' +
    JSON.stringify(properties) +
    '}'
  );
}

/**
 * Draft only: explicit Trip selection, no recursive publication, no private IDs,
 * dates, place names, evidence, proposals or unselected endpoints.
 */
export async function* streamPublicProjection(client: Sql, input: unknown): AsyncGenerator<string> {
  const selection = preparePublicSelection(input);
  const connection = await client.reserve();
  let begun = false;
  let committed = false;
  let bytes = 0;
  let first = true;
  function bounded(chunk: string) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > publicProjectionLimit) {
      throw new PublicProjectionError('Public draft exceeds 16 MiB; reduce selection');
    }
    return chunk;
  }
  try {
    await connection`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    begun = true;
    await connection`SET LOCAL statement_timeout = '30s'`;
    await connection`SET LOCAL idle_in_transaction_session_timeout = '30s'`;
    const ids = connection.array([...selection.keys()]);
    const scope = connection`
      WITH RECURSIVE active_trips(id) AS (
        SELECT id FROM trips WHERE parent_trip_id IS NULL AND NOT is_archived
        UNION ALL
        SELECT t.id FROM trips t JOIN active_trips a ON t.parent_trip_id = a.id
        WHERE NOT t.is_archived
      ), approved(id) AS (
        SELECT id FROM active_trips WHERE id = ANY(${ids}::uuid[])
      )
    `;
    const [guard] = await connection`${scope} SELECT count(*)::int AS count FROM approved`;
    if (guard.count !== selection.size) {
      throw new PublicProjectionError('All selected Trips must exist and be active');
    }
    yield bounded('{"type":"FeatureCollection","features":[');
    const points = connection<ProjectionRow[]>`
      ${scope}
      SELECT v.trip_id::text, ST_AsGeoJSON(p.location, 15) AS geometry,
        p.location_confidence AS certainty
      FROM visits v JOIN trip_days d ON d.id = v.trip_day_id
      JOIN places p ON p.id = v.place_id
      WHERE v.trip_id IN (SELECT id FROM approved)
        AND NOT v.is_archived AND NOT d.is_archived AND p.location IS NOT NULL
    `;
    for await (const rows of points.cursor(128)) {
      for (const row of rows) {
        yield bounded((first ? '' : ',') + encodeFeature(row, 'visit', selection));
        first = false;
      }
    }
    const routes = connection<ProjectionRow[]>`
      ${scope}
      SELECT l.trip_id::text, ST_AsGeoJSON(rv.geometry, 15) AS geometry,
        rv.confidence AS certainty, l.transport_mode
      FROM legs l JOIN route_versions rv ON rv.id = l.selected_route_version_id
      JOIN visits v ON v.id = l.from_visit_id JOIN visits v2 ON v2.id = l.to_visit_id
      JOIN trip_days d ON d.id = v.trip_day_id JOIN trip_days d2 ON d2.id = v2.trip_day_id
      WHERE l.is_current AND l.trip_id IN (SELECT id FROM approved)
        AND v.trip_id IN (SELECT id FROM approved)
        AND v2.trip_id IN (SELECT id FROM approved)
        AND NOT v.is_archived AND NOT v2.is_archived
        AND NOT d.is_archived AND NOT d2.is_archived
        AND GeometryType(rv.geometry) IN ('LINESTRING', 'MULTILINESTRING')
    `;
    for await (const rows of routes.cursor(4)) {
      for (const row of rows) {
        yield bounded((first ? '' : ',') + encodeFeature(row, 'route', selection));
        first = false;
      }
    }
    await connection`COMMIT`;
    committed = true;
  } finally {
    try {
      if (begun && !committed) await connection`ROLLBACK`;
    } finally {
      await connection.release();
    }
  }
  yield bounded(']}');
}
