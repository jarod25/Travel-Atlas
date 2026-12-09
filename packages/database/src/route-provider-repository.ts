import { and, eq, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { legs, routeProposals, routeVersions } from './schema.js';
import { acceptRouteProposal } from './route-review.js';

export type Position = [number, number];
export type RouteGeometry =
  | { type: 'LineString'; coordinates: Position[] }
  | { type: 'MultiLineString'; coordinates: Position[][] };
export type RouteInput = {
  legId: string;
  fromVisitId: string;
  toVisitId: string;
  fromPlaceId: string;
  toPlaceId: string;
  from: Position;
  to: Position;
  transportMode: NonNullable<typeof legs.$inferSelect.transportMode>;
};
export type RouteCandidate = {
  provider: string;
  profile: string;
  waypoints?: Position[];
  geometry: RouteGeometry;
};
type Result = { status: 'missing' | 'stale' } | { status: 'ok'; id: string };

export async function routeInput(db: PostgresJsDatabase, id: string): Promise<RouteInput | null> {
  const [row] = await db.execute(sql`
    SELECT l.id AS "legId", l.transport_mode AS "transportMode",
      v1.id AS "fromVisitId", v2.id AS "toVisitId",
      p1.id AS "fromPlaceId", p2.id AS "toPlaceId",
      ST_X(p1.location) AS x1, ST_Y(p1.location) AS y1,
      ST_X(p2.location) AS x2, ST_Y(p2.location) AS y2
    FROM legs l
    JOIN visits v1 ON v1.id = l.from_visit_id
    JOIN visits v2 ON v2.id = l.to_visit_id
    JOIN trip_days d1 ON d1.id = v1.trip_day_id
    JOIN trip_days d2 ON d2.id = v2.trip_day_id
    JOIN places p1 ON p1.id = v1.place_id
    JOIN places p2 ON p2.id = v2.place_id
    WHERE l.id = ${id} AND l.is_current AND l.transport_mode IS NOT NULL
      AND NOT v1.is_archived AND NOT v2.is_archived
      AND NOT d1.is_archived AND NOT d2.is_archived
      AND p1.location IS NOT NULL AND p2.location IS NOT NULL
      AND NOT EXISTS (
        WITH RECURSIVE ancestors AS (
          SELECT id, parent_trip_id, is_archived FROM trips WHERE id IN (v1.trip_id, v2.trip_id)
          UNION
          SELECT t.id, t.parent_trip_id, t.is_archived FROM trips t
          JOIN ancestors a ON a.parent_trip_id = t.id
        ) SELECT 1 FROM ancestors WHERE is_archived
      )
  `);
  if (!row) return null;
  return {
    legId: String(row.legId),
    fromVisitId: String(row.fromVisitId),
    toVisitId: String(row.toVisitId),
    fromPlaceId: String(row.fromPlaceId),
    toPlaceId: String(row.toPlaceId),
    from: [Number(row.x1), Number(row.y1)],
    to: [Number(row.x2), Number(row.y2)],
    transportMode: row.transportMode as RouteInput['transportMode'],
  };
}

export async function lockEndpoints(db: PostgresJsDatabase, id: string) {
  // Match the hierarchy/day/visit lock order used by timeline mutations.
  // Provider I/O is finished before taking any database locks.
  await db.execute(sql`
    SELECT pg_advisory_xact_lock_shared(20261105)
  `);
  await db.execute(sql`
    SELECT d.id FROM trip_days d WHERE d.id IN (
      SELECT v.trip_day_id FROM visits v JOIN legs l
      ON v.id IN (l.from_visit_id, l.to_visit_id) WHERE l.id = ${id}
    ) ORDER BY d.id FOR SHARE
  `);
  await db.execute(sql`
    SELECT v.id FROM visits v JOIN legs l
    ON v.id IN (l.from_visit_id, l.to_visit_id)
    WHERE l.id = ${id} ORDER BY v.id FOR SHARE OF v
  `);
  await db.execute(sql`
    SELECT p.id FROM places p WHERE p.id IN (
      SELECT v.place_id FROM visits v JOIN legs l
      ON v.id IN (l.from_visit_id, l.to_visit_id) WHERE l.id = ${id}
    ) ORDER BY p.id FOR SHARE
  `);
  await db.select({ id: legs.id }).from(legs).where(eq(legs.id, id)).for('update');
}

export async function saveCandidate(
  db: PostgresJsDatabase,
  input: RouteInput,
  candidate: RouteCandidate,
): Promise<Result> {
  return db.transaction(async (tx) => {
    await lockEndpoints(tx, input.legId);
    const current = await routeInput(tx, input.legId);
    if (!current || JSON.stringify(current) !== JSON.stringify(input)) {
      return { status: 'stale' };
    }
    const parameters = {
      input,
      profile: candidate.profile,
      waypoints: candidate.waypoints ?? [],
    };
    const [leg] = await tx.select().from(legs).where(eq(legs.id, input.legId));
    const [existing] = await tx
      .select({ id: routeProposals.id })
      .from(routeProposals)
      .where(
        and(
          eq(routeProposals.legId, input.legId),
          eq(routeProposals.status, 'pending'),
          eq(routeProposals.provider, candidate.provider),
          sql`${routeProposals.parameters} = ${JSON.stringify(parameters)}::jsonb`,
        ),
      );
    if (existing) return { status: 'ok', id: existing.id };
    await tx
      .update(routeProposals)
      .set({ status: 'invalidated', reviewedAt: new Date() })
      .where(and(eq(routeProposals.legId, input.legId), eq(routeProposals.status, 'pending')));
    const [proposal] = await tx
      .insert(routeProposals)
      .values({
        tripId: leg.tripId,
        legId: leg.id,
        fromVisitId: leg.fromVisitId,
        toVisitId: leg.toVisitId,
        transportMode: leg.transportMode,
        provider: candidate.provider,
        parameters,
        geometry: sql`ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(candidate.geometry)}),4326)`,
      })
      .returning({ id: routeProposals.id });
    return { status: 'ok', id: proposal.id };
  });
}

export async function listRoutes(db: PostgresJsDatabase, id: string, summary = false) {
  // The editor only previews pending proposals. Historical geometry remains in
  // the database and the full API/export; avoid decoding it on every Leg selection.
  const proposalGeometry = summary
    ? sql`CASE WHEN status = 'pending' THEN ST_AsGeoJSON(geometry, 15)::json END`
    : sql`ST_AsGeoJSON(geometry, 15)::json`;
  const proposalDistance = summary
    ? sql`CASE WHEN status = 'pending' THEN ST_Length(geometry::geography) END`
    : sql`ST_Length(geometry::geography)`;
  const versionGeometry = summary ? sql`NULL::json` : sql`ST_AsGeoJSON(rv.geometry, 15)::json`;
  return db.transaction(
    async (tx) => {
      const [leg] = await tx.select().from(legs).where(eq(legs.id, id));
      if (!leg) return null;
      const proposals = await tx.execute(sql`
    SELECT id, status, provider, parameters, created_at AS "createdAt",
      accepted_route_version_id AS "acceptedRouteVersionId",
      ${proposalGeometry} AS geometry,
      ${proposalDistance} AS "distanceMeters"
    FROM route_proposals WHERE leg_id = ${id} ORDER BY created_at DESC, id
  `);
      const input = await routeInput(tx, id);
      const versions = await tx.execute(sql`
    SELECT rv.id, rv.version_number AS "versionNumber", rv.provider, rv.confidence, rv.origin,
      rv.distance_meters AS "distanceMeters", ${versionGeometry} AS geometry,
      (rv.geometry IS NOT NULL AND ${input !== null} AND (
        EXISTS (
          SELECT 1 FROM route_proposals p
          WHERE p.leg_id = rv.leg_id AND p.accepted_route_version_id = rv.id
            AND p.status = 'accepted' AND p.parameters->'input' = ${JSON.stringify(input)}::jsonb
        ) OR (rv.provider = 'geojson-import' AND EXISTS (
          SELECT 1 FROM evidence_links el JOIN evidence e ON e.id = el.evidence_id
          WHERE el.route_version_id = rv.id AND el.field_name = 'geometry'
            AND e.metadata->>'format' = 'GeoJSON'
            AND e.metadata->'input' = ${JSON.stringify(input)}::jsonb
        ))
      )) AS "canSelect"
    FROM route_versions rv WHERE rv.leg_id = ${id} ORDER BY rv.version_number DESC
  `);
      return { selectedVersionId: leg.selectedRouteVersionId, proposals, versions };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export async function reviewCandidate(
  db: PostgresJsDatabase,
  id: string,
  proposalId: string,
  action: 'accept' | 'reject',
): Promise<Result> {
  return db.transaction(async (tx) => {
    await lockEndpoints(tx, id);
    const [proposal] = await tx
      .select()
      .from(routeProposals)
      .where(and(eq(routeProposals.id, proposalId), eq(routeProposals.legId, id)))
      .for('update');
    if (!proposal) return { status: 'missing' };
    if (action === 'accept' && proposal.status === 'accepted' && proposal.acceptedRouteVersionId) {
      return { status: 'ok', id: proposal.acceptedRouteVersionId };
    }
    if (action === 'reject' && proposal.status === 'rejected') {
      return { status: 'ok', id: proposalId };
    }
    if (proposal.status !== 'pending') return { status: 'stale' };
    const current = await routeInput(tx, id);
    const recorded = proposal.parameters.input;
    const [matches] = await tx.execute(sql`
      SELECT ${JSON.stringify(recorded ?? null)}::jsonb =
        ${JSON.stringify(current)}::jsonb AS same
    `);
    if (!current || !recorded || matches.same !== true) {
      await tx
        .update(routeProposals)
        .set({ status: 'invalidated', reviewedAt: new Date() })
        .where(eq(routeProposals.id, proposalId));
      return { status: 'stale' };
    }
    if (action === 'reject') {
      await tx
        .update(routeProposals)
        .set({ status: 'rejected', reviewedAt: new Date() })
        .where(eq(routeProposals.id, proposalId));
      return { status: 'ok', id: proposalId };
    }
    const result = await acceptRouteProposal(tx, { legId: id, proposalId });
    if (result.status !== 'accepted') return { status: 'stale' };
    return { status: 'ok', id: result.versionId };
  });
}

type SelectionResult =
  | { status: 'missing' | 'stale' }
  | { status: 'conflict'; currentRevision: number }
  | { status: 'ok'; revision: number };

/** Restore a previously accepted calculated version without copying or rewriting it. */
export async function selectRouteVersion(
  db: PostgresJsDatabase,
  id: string,
  versionId: string,
  expectedRevision: number,
): Promise<SelectionResult> {
  return db.transaction(async (tx) => {
    await lockEndpoints(tx, id);
    const [leg] = await tx.select().from(legs).where(eq(legs.id, id));
    if (!leg || !leg.isCurrent) return { status: 'missing' };
    if (leg.revision !== expectedRevision) {
      return { status: 'conflict', currentRevision: leg.revision };
    }
    const [version] = await tx
      .select({ id: routeVersions.id })
      .from(routeVersions)
      .where(and(eq(routeVersions.legId, id), eq(routeVersions.id, versionId)));
    if (!version) return { status: 'missing' };
    const input = await routeInput(tx, id);
    if (!input) return { status: 'stale' };
    const [compatible] = await tx.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM route_versions rv
        WHERE rv.leg_id = ${id} AND rv.id = ${versionId} AND rv.geometry IS NOT NULL
          AND (
            EXISTS (
              SELECT 1 FROM route_proposals p
              WHERE p.leg_id = rv.leg_id AND p.accepted_route_version_id = rv.id
                AND p.status = 'accepted' AND p.parameters->'input' = ${JSON.stringify(input)}::jsonb
            ) OR (rv.provider = 'geojson-import' AND EXISTS (
              SELECT 1 FROM evidence_links el JOIN evidence e ON e.id = el.evidence_id
              WHERE el.route_version_id = rv.id AND el.field_name = 'geometry'
                AND e.metadata->>'format' = 'GeoJSON'
                AND e.metadata->'input' = ${JSON.stringify(input)}::jsonb
            ))
          )
      ) AS matches
    `);
    if (compatible.matches !== true) return { status: 'stale' };
    if (leg.selectedRouteVersionId === versionId) return { status: 'ok', revision: leg.revision };
    await tx
      .update(legs)
      .set({ selectedRouteVersionId: versionId, revision: leg.revision + 1 })
      .where(eq(legs.id, id));
    await tx
      .update(routeProposals)
      .set({ status: 'invalidated', reviewedAt: new Date() })
      .where(and(eq(routeProposals.legId, id), eq(routeProposals.status, 'pending')));
    return { status: 'ok', revision: leg.revision + 1 };
  });
}
