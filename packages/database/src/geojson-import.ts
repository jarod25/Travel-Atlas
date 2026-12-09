import { createHash, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { evidence, evidenceLinks, legs, places, routeProposals, routeVersions } from './schema.js';
import { lockEndpoints, routeInput } from './route-provider-repository.js';
import type { Position, RouteGeometry, RouteInput } from './route-provider-repository.js';

export const geoJsonLimit = 2 * 1024 * 1024;
const maxFeatures = 250;
const maxPositions = 100000;

export class GeoJsonError extends Error {
  constructor(
    message: string,
    readonly status: 422 | 409 = 422,
  ) {
    super(message);
  }
}

type GeoJsonGeometry = { type: 'Point'; coordinates: Position } | RouteGeometry;
export type ImportFeature = {
  index: number;
  name: string | null;
  kind: 'point' | 'route' | 'unsupported' | 'invalid';
  geometry: GeoJsonGeometry | null;
  coordinateCount: number;
  reason?: string;
};

export type GeoJsonRequest = {
  sourceName: string;
  document: unknown;
  pointIndexes: number[];
  lineIndex?: number;
  legId?: string;
  legRevision?: number;
  allowDistinct?: boolean;
};

type PlanItem = {
  index: number;
  kind: 'point' | 'route';
  status: 'create' | 'duplicate' | 'conflict';
  name: string | null;
  reason: string;
  existingId?: string;
};

export type GeoJsonPlan = {
  token: string;
  items: PlanItem[];
  createCount: number;
  duplicateCount: number;
  conflictCount: number;
  target: RouteInput | null;
};

export type GeoJsonResult = {
  placesCreated: number;
  routesCreated: number;
  duplicatesSkipped: number;
  selectedVersionId: string | null;
};

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function position(value: unknown): value is Position {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    Math.abs(value[0]) <= 180 &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1]) &&
    Math.abs(value[1]) <= 90
  );
}

function line(value: unknown): value is Position[] {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    value.every(position) &&
    value.some((point) => point[0] !== value[0][0] || point[1] !== value[0][1])
  );
}

export function inspectGeoJson(document: unknown): ImportFeature[] {
  const root = object(document);
  if (Buffer.byteLength(JSON.stringify(document ?? null), 'utf8') > geoJsonLimit) {
    throw new GeoJsonError('GeoJSON exceeds the 2 MiB limit');
  }
  if (root.crs !== undefined && root.crs !== null) {
    throw new GeoJsonError('Reproject legacy CRS data to RFC 7946 longitude/latitude first');
  }
  const features =
    root.type === 'FeatureCollection' && Array.isArray(root.features)
      ? root.features
      : root.type === 'Feature'
        ? [root]
        : null;
  if (!features || features.length > maxFeatures) {
    throw new GeoJsonError(
      'Expected a GeoJSON Feature or FeatureCollection (at most 250 features)',
    );
  }
  let total = 0;
  return features.map((value, index) => {
    const feature = object(value);
    const properties = object(feature.properties);
    const name = typeof properties.name === 'string' ? properties.name.trim() || null : null;
    const geometry = object(feature.geometry);
    const base = { index, name, coordinateCount: 0, geometry: null };
    if (
      feature.type !== 'Feature' ||
      (name !== null && (name.length > 200 || name.includes('\0'))) ||
      feature.crs !== undefined ||
      geometry.crs !== undefined
    ) {
      return { ...base, kind: 'invalid', reason: 'Invalid feature or name' };
    }
    let valid: GeoJsonGeometry | null = null;
    let count = 0;
    if (geometry.type === 'Point' && position(geometry.coordinates)) {
      valid = { type: 'Point', coordinates: geometry.coordinates };
      count = 1;
    } else if (geometry.type === 'LineString' && line(geometry.coordinates)) {
      valid = { type: 'LineString', coordinates: geometry.coordinates };
      count = geometry.coordinates.length;
    } else if (
      geometry.type === 'MultiLineString' &&
      Array.isArray(geometry.coordinates) &&
      geometry.coordinates.length > 0 &&
      geometry.coordinates.every(line)
    ) {
      valid = { type: 'MultiLineString', coordinates: geometry.coordinates };
      count = geometry.coordinates.reduce((sum, part) => sum + part.length, 0);
    }
    if (!valid) {
      const supported = ['Point', 'LineString', 'MultiLineString'].includes(String(geometry.type));
      return {
        ...base,
        kind: supported ? 'invalid' : 'unsupported',
        reason: supported
          ? 'Expected valid, nonempty 2D longitude/latitude geometry'
          : 'Only Point, LineString and MultiLineString are supported',
      };
    }
    total += count;
    if (total > maxPositions) throw new GeoJsonError('GeoJSON exceeds 100,000 coordinates');
    return {
      index,
      name,
      kind: valid.type === 'Point' ? 'point' : 'route',
      geometry: valid,
      coordinateCount: count,
    };
  });
}

function geoSql(geometry: GeoJsonGeometry) {
  return sql`ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(geometry)}), 4326)`;
}

async function buildPlan(db: PostgresJsDatabase, request: GeoJsonRequest) {
  const sourceName = typeof request.sourceName === 'string' ? request.sourceName.trim() : '';
  if (!sourceName || sourceName.length > 200 || sourceName.includes('\0')) {
    throw new GeoJsonError('Invalid source filename');
  }
  const features = inspectGeoJson(request.document);
  if (!Array.isArray(request.pointIndexes) || request.pointIndexes.length > maxFeatures) {
    throw new GeoJsonError('Invalid point selection');
  }
  if (
    request.lineIndex === undefined &&
    (request.legId !== undefined || request.legRevision !== undefined)
  ) {
    throw new GeoJsonError('Leg mapping requires a selected line');
  }
  const indexes = [...new Set(request.pointIndexes)].sort((a, b) => a - b);
  if (indexes.length !== request.pointIndexes.length) {
    throw new GeoJsonError('Select each point only once');
  }
  const items: PlanItem[] = [];
  const previous: { name: string | null; coordinates: Position }[] = [];
  const selectedPoints = indexes.map((index) => {
    const feature = features[index];
    if (!Number.isSafeInteger(index) || !feature || feature.geometry?.type !== 'Point') {
      throw new GeoJsonError('Selected feature is not a valid Point');
    }
    return { index, name: feature.name, geometry: feature.geometry };
  });
  // One round trip for the complete selection. Return only bounded summary rows,
  // not every candidate Place (many stored Places may share a name).
  const matches = selectedPoints.length
    ? await db.execute(sql`
        WITH inputs AS (
          SELECT idx, name, ST_SetSRID(ST_MakePoint(lon, lat), 4326) AS location
          FROM jsonb_to_recordset(${JSON.stringify(
            selectedPoints.map(({ index, name, geometry }) => ({
              idx: index,
              name,
              lon: geometry.coordinates[0],
              lat: geometry.coordinates[1],
            })),
          )}::jsonb) AS i(idx integer, name text, lon double precision, lat double precision)
        )
        SELECT i.idx, m.exact_id, m.possible
        FROM inputs i
        CROSS JOIN LATERAL (
          SELECT min(p.id::text) FILTER (
            WHERE p.name IS NOT DISTINCT FROM i.name AND ST_Equals(p.location, i.location)
          ) AS exact_id, count(*) > 0 AS possible
          FROM places p
          WHERE (p.name IS NOT NULL AND lower(btrim(p.name)) = lower(i.name))
            OR ST_Equals(p.location, i.location)
        ) m
      `)
    : [];
  const byIndex = new Map(matches.map((match) => [Number(match.idx), match]));
  for (const { index, name, geometry } of selectedPoints) {
    const [lon, lat] = geometry.coordinates;
    const repeated = previous.some(
      (point) =>
        point.name === name && point.coordinates[0] === lon && point.coordinates[1] === lat,
    );
    if (repeated) {
      items.push({ index, name, kind: 'point', status: 'duplicate', reason: 'Repeated in file' });
      continue;
    }
    const match = byIndex.get(index);
    if (match?.exact_id) {
      items.push({
        index,
        name,
        kind: 'point',
        status: 'duplicate',
        reason: 'Same name and coordinates already stored',
        existingId: String(match.exact_id),
      });
      continue;
    }
    const possible =
      match?.possible === true ||
      previous.some(
        (point) =>
          (name !== null && point.name?.toLowerCase() === name.toLowerCase()) ||
          (point.coordinates[0] === lon && point.coordinates[1] === lat),
      );
    const conflict = possible && !request.allowDistinct;
    items.push({
      index,
      name,
      kind: 'point',
      status: conflict ? 'conflict' : 'create',
      reason: possible
        ? 'Same name or coordinates; a distinct Place needs explicit permission'
        : 'Create a reusable Place with unknown certainty (not a Visit)',
    });
    if (!conflict) previous.push({ name, coordinates: geometry.coordinates });
  }

  let input: RouteInput | null = null;
  let revision: number | null = null;
  if (request.lineIndex !== undefined) {
    const feature = features[request.lineIndex];
    if (
      !Number.isSafeInteger(request.lineIndex) ||
      !feature ||
      !feature.geometry ||
      feature.geometry.type === 'Point'
    ) {
      throw new GeoJsonError('Select a valid line feature');
    }
    if (!request.legId || !Number.isSafeInteger(request.legRevision)) {
      throw new GeoJsonError('Select an existing Leg and revision for the line');
    }
    const [leg] = await db.select().from(legs).where(eq(legs.id, request.legId));
    if (!leg || !leg.isCurrent || leg.revision !== request.legRevision) {
      throw new GeoJsonError('Leg changed; reload before importing', 409);
    }
    input = await routeInput(db, leg.id);
    if (!input) {
      throw new GeoJsonError('Save active Leg transport and both endpoint coordinates first');
    }
    revision = leg.revision;
    const [existing] = await db.execute(sql`
      SELECT id FROM route_versions
      WHERE leg_id = ${leg.id}
        AND ST_AsEWKB(geometry, 'NDR') = ST_AsEWKB(${geoSql(feature.geometry)}, 'NDR')
      ORDER BY version_number LIMIT 1
    `);
    items.push({
      index: request.lineIndex,
      name: feature.name,
      kind: 'route',
      status: existing ? 'duplicate' : 'create',
      reason: existing
        ? 'Exact geometry already stored for this Leg; selection stays unchanged'
        : 'Save and select a new route version with unknown certainty',
      ...(existing ? { existingId: String(existing.id) } : {}),
    });
  }

  const documentSha256 = hash(request.document);
  const token = hash({
    documentSha256,
    sourceName,
    indexes,
    lineIndex: request.lineIndex ?? null,
    allowDistinct: Boolean(request.allowDistinct),
    input,
    revision,
    items,
  });
  const review: GeoJsonPlan = {
    token,
    items,
    createCount: items.filter((item) => item.status === 'create').length,
    duplicateCount: items.filter((item) => item.status === 'duplicate').length,
    conflictCount: items.filter((item) => item.status === 'conflict').length,
    target: input,
  };
  return { review, features, input, revision, sourceName, documentSha256 };
}

export async function analyzeGeoJson(db: PostgresJsDatabase, request: GeoJsonRequest) {
  return db.transaction(async (tx) => (await buildPlan(tx, request)).review, {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
}

export async function confirmGeoJson(
  db: PostgresJsDatabase,
  request: GeoJsonRequest,
  reviewToken: string,
): Promise<GeoJsonResult> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    // Serialize with hierarchy edits; lock Place writes before endpoint rows.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(20261105)`);
    if (request.pointIndexes.length) {
      await tx.execute(sql`LOCK TABLE places IN SHARE ROW EXCLUSIVE MODE`);
    }
    if (request.lineIndex !== undefined && request.legId) {
      await lockEndpoints(tx, request.legId);
    }
    const plan = await buildPlan(tx, request);
    if (plan.review.token !== reviewToken) {
      throw new GeoJsonError('Import review changed; analyze again before confirming', 409);
    }
    if (plan.review.conflictCount) {
      throw new GeoJsonError('Resolve possible duplicates before confirming');
    }
    const result: GeoJsonResult = {
      placesCreated: 0,
      routesCreated: 0,
      duplicatesSkipped: plan.review.duplicateCount,
      selectedVersionId: null,
    };
    // Assign identities before insertion so references never depend on SQL
    // RETURNING order. Keep all three batches inside the reviewed transaction.
    const pointWrites = plan.review.items.flatMap((item) => {
      if (item.status !== 'create' || item.kind !== 'point') return [];
      const feature = plan.features[item.index];
      if (feature.geometry?.type !== 'Point') throw new GeoJsonError('Missing reviewed Point');
      return [
        {
          placeId: randomUUID(),
          evidenceId: randomUUID(),
          index: item.index,
          name: feature.name,
          location: feature.geometry.coordinates,
        },
      ];
    });
    if (pointWrites.length) {
      await tx.insert(evidence).values(
        pointWrites.map((point) => ({
          id: point.evidenceId,
          kind: 'document' as const,
          description: 'Explicit GeoJSON import',
          reference: plan.sourceName,
          metadata: {
            format: 'GeoJSON',
            documentSha256: plan.documentSha256,
            featureIndex: point.index,
          },
        })),
      );
      await tx.insert(places).values(
        pointWrites.map((point) => ({
          id: point.placeId,
          name: point.name,
          location: point.location,
          locationConfidence: 'unknown' as const,
        })),
      );
      await tx.insert(evidenceLinks).values(
        pointWrites.map((point) => ({
          evidenceId: point.evidenceId,
          placeId: point.placeId,
          fieldName: 'location',
          confidence: 'unknown' as const,
        })),
      );
      result.placesCreated = pointWrites.length;
    }
    for (const item of plan.review.items) {
      if (item.status !== 'create' || item.kind !== 'route') continue;
      const feature = plan.features[item.index];
      if (!feature.geometry) throw new GeoJsonError('Missing reviewed geometry');
      const [source] = await tx
        .insert(evidence)
        .values({
          kind: 'document',
          description: 'Explicit GeoJSON import',
          reference: plan.sourceName,
          metadata: {
            format: 'GeoJSON',
            documentSha256: plan.documentSha256,
            featureIndex: item.index,
            ...(item.kind === 'route' ? { input: plan.input } : {}),
          },
        })
        .returning();
      if (feature.geometry.type === 'Point') throw new GeoJsonError('Missing reviewed Line');
      if (!plan.input || plan.revision === null) throw new GeoJsonError('Missing Leg mapping');
      const [leg] = await tx.select().from(legs).where(eq(legs.id, plan.input.legId));
      const [maximum] = await tx.execute(sql`
        SELECT COALESCE(MAX(version_number), 0)::int AS number
        FROM route_versions WHERE leg_id = ${leg.id}
      `);
      const geometry = geoSql(feature.geometry);
      const [version] = await tx
        .insert(routeVersions)
        .values({
          tripId: leg.tripId,
          legId: leg.id,
          versionNumber: Number(maximum.number) + 1,
          geometry,
          confidence: 'unknown',
          origin: null,
          distanceMeters: sql`ST_Length((${geometry})::geography)`,
          provider: 'geojson-import',
        })
        .returning();
      await tx.insert(evidenceLinks).values({
        evidenceId: source.id,
        routeVersionId: version.id,
        fieldName: 'geometry',
        confidence: 'unknown',
      });
      await tx
        .update(legs)
        .set({
          selectedRouteVersionId: version.id,
          geometryConfidence: 'unknown',
          revision: leg.revision + 1,
        })
        .where(eq(legs.id, leg.id));
      await tx
        .update(routeProposals)
        .set({ status: 'invalidated', reviewedAt: new Date() })
        .where(and(eq(routeProposals.legId, leg.id), eq(routeProposals.status, 'pending')));
      result.routesCreated++;
      result.selectedVersionId = version.id;
    }
    return result;
  });
}
