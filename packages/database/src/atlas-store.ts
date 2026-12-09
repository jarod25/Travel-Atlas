import { and, asc, eq, sql } from 'drizzle-orm';
import { updateTripWithRevision } from './trip-repository.js';
import { connectAdjacentDays, disconnectAdjacentDays } from './day-connection.js';
import { connectTrips, disconnectTrips } from './cross-trip-connection.js';
import type { CrossTripResult } from './cross-trip-connection.js';
import { setDayArchivedWithRevision } from './day-archive.js';
import type { DayArchiveResult } from './day-archive.js';
import type { DayConnectionResult, DayDisconnectionResult } from './day-connection.js';
import type { TripChanges, TripUpdateResult } from './trip-repository.js';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import {
  appendVisitToDay,
  archiveVisitFromDay,
  reassignVisitPlace,
  reorderVisitsInDay,
  restoreVisitToDay,
} from './visit-repository.js';
import type { VisitPlaceEditResult } from './visit-repository.js';
import { legs, placeExternalRefs, places, tripDays, trips, visits } from './schema.js';
import { updateLegWithRevision } from './leg-repository.js';
import type { LegChanges, LegUpdateResult } from './leg-repository.js';

import {
  listRoutes,
  reviewCandidate,
  routeInput,
  saveCandidate,
  selectRouteVersion,
} from './route-provider-repository.js';
import type { RouteCandidate, RouteInput } from './route-provider-repository.js';
import { analyzeGeoJson, confirmGeoJson } from './geojson-import.js';
import type { GeoJsonRequest } from './geojson-import.js';
import { exportArchive } from './archive.js';

export interface AtlasStore {
  exportArchive(): ReturnType<typeof exportArchive>;
  analyzeGeoJson(request: GeoJsonRequest): ReturnType<typeof analyzeGeoJson>;
  confirmGeoJson(request: GeoJsonRequest, token: string): ReturnType<typeof confirmGeoJson>;
  routeInput(id: string): ReturnType<typeof routeInput>;
  listRoutes(id: string): ReturnType<typeof listRoutes>;
  selectRouteVersion(
    id: string,
    versionId: string,
    revision: number,
  ): ReturnType<typeof selectRouteVersion>;
  saveCandidate(input: RouteInput, candidate: RouteCandidate): ReturnType<typeof saveCandidate>;
  reviewCandidate(
    id: string,
    proposalId: string,
    action: 'accept' | 'reject',
  ): ReturnType<typeof reviewCandidate>;
  listTrips(includeArchived?: boolean): Promise<unknown>;
  createTrip(title: string, parentTripId?: string | null): Promise<unknown | null>;
  getTrip(tripId: string): Promise<unknown | null>;
  editTrip(id: string, revision: number, changes: TripChanges): Promise<TripUpdateResult>;
  listDays(tripId: string): Promise<unknown[] | null>;
  listCombinedDays(tripId: string): Promise<unknown[]>;
  createDay(tripId: string, localDate: string | null): Promise<unknown | null>;
  archiveDay(
    tripId: string,
    dayId: string,
    revision: number,
    isArchived: boolean,
  ): Promise<DayArchiveResult>;
  editDay(
    tripId: string,
    dayId: string,
    revision: number,
    localDate: string | null,
  ): Promise<
    | { status: 'not_found' }
    | { status: 'archived' }
    | { status: 'conflict'; currentRevision: number }
    | { status: 'updated'; day: typeof tripDays.$inferSelect }
  >;
  getTimeline(tripId: string, dayId: string): Promise<unknown | null>;
  listPlaces(search: string): Promise<unknown[]>;
  createPlace(name: string): Promise<unknown>;
  createGeocodedPlace?(
    name: string,
    coordinates: [number, number],
    externalId?: string,
  ): Promise<unknown>;
  updatePlace(
    id: string,
    expectedRevision: number,
    coordinates: [number, number] | null,
    confidence: 'confirmed' | 'estimated' | 'unknown',
  ): Promise<
    | { status: 'not_found' }
    | { status: 'conflict'; currentRevision: number }
    | { status: 'updated'; place: typeof places.$inferSelect }
  >;
  addVisit(tripId: string, dayId: string, placeId: string | null): Promise<unknown>;
  reorderVisits(tripId: string, dayId: string, visitIds: string[]): Promise<unknown>;
  archiveVisit(tripId: string, dayId: string, visitId: string): Promise<unknown>;
  listArchivedVisits(tripId: string, dayId: string): Promise<unknown[]>;
  restoreVisit(tripId: string, dayId: string, visitId: string): Promise<unknown>;
  editVisitPlace(
    tripId: string,
    dayId: string,
    visitId: string,
    revision: number,
    placeId: string | null,
  ): Promise<VisitPlaceEditResult>;
  getExplore(): Promise<unknown>;
  getLegEndpointCoordinates(
    legId: string,
  ): Promise<{ from: [number, number] | null; to: [number, number] | null } | null>;
  connectDays(tripId: string, fromDayId: string, toDayId: string): Promise<DayConnectionResult>;
  connectTrips(
    fromTripId: string,
    fromDayId: string,
    toTripId: string,
    toDayId: string,
  ): Promise<CrossTripResult>;
  disconnectTrips(legId: string, revision: number): Promise<CrossTripResult>;
  disconnectDays(
    tripId: string,
    fromDayId: string,
    toDayId: string,
    legId: string,
    revision: number,
  ): Promise<DayDisconnectionResult>;
  updateLeg(id: string, revision: number, changes: LegChanges): Promise<LegUpdateResult>;
  close(): Promise<void>;
}

/** All geographic data stays behind the REST API; no routes are interpolated. */
export function createAtlasStore(databaseUrl: string): AtlasStore {
  const client = postgres(databaseUrl);
  const db = drizzle(client);

  return {
    exportArchive: () => exportArchive(db),
    analyzeGeoJson: (request) => analyzeGeoJson(db, request),
    confirmGeoJson: (request, token) => confirmGeoJson(db, request, token),
    routeInput: (id) => routeInput(db, id),
    listRoutes: (id) => listRoutes(db, id),
    selectRouteVersion: (id, versionId, revision) =>
      selectRouteVersion(db, id, versionId, revision),
    saveCandidate: (input, candidate) => saveCandidate(db, input, candidate),
    reviewCandidate: (id, proposalId, action) => reviewCandidate(db, id, proposalId, action),
    listTrips: async (includeArchived = false) => {
      // Aggregate activity without mutating the parent Trip from child-table
      // triggers, which could otherwise upgrade shared locks and deadlock.
      const activity = sql<string>`GREATEST(
        ${trips.updatedAt},
        COALESCE((SELECT MAX(updated_at) FROM trip_days WHERE trip_id = ${trips.id}), ${trips.updatedAt}),
        COALESCE((SELECT MAX(updated_at) FROM visits WHERE trip_id = ${trips.id}), ${trips.updatedAt}),
        COALESCE((SELECT MAX(updated_at) FROM legs WHERE trip_id = ${trips.id}), ${trips.updatedAt})
      )`;
      const rows = await db
        .select({
          id: trips.id,
          title: trips.title,
          parentTripId: trips.parentTripId,
          manualStartDate: trips.manualStartDate,
          manualEndDate: trips.manualEndDate,
          computedStartDate: sql<
            string | null
          >`(WITH RECURSIVE descendants AS (SELECT ${trips.id} AS id UNION ALL SELECT t.id FROM trips t JOIN descendants d ON t.parent_trip_id = d.id WHERE t.is_archived = false) SELECT MIN(local_date)::text FROM trip_days WHERE is_archived = false AND trip_id IN (SELECT id FROM descendants))`,
          computedEndDate: sql<
            string | null
          >`(WITH RECURSIVE descendants AS (SELECT ${trips.id} AS id UNION ALL SELECT t.id FROM trips t JOIN descendants d ON t.parent_trip_id = d.id WHERE t.is_archived = false) SELECT MAX(local_date)::text FROM trip_days WHERE is_archived = false AND trip_id IN (SELECT id FROM descendants))`,
          isArchived: trips.isArchived,
          revision: trips.revision,
          updatedAt: trips.updatedAt,
          lastActivityAt: activity,
        })
        .from(trips)
        .where(includeArchived ? undefined : eq(trips.isArchived, false))
        .orderBy(sql`${activity} DESC`, asc(trips.title));
      const hierarchy = await db
        .select({ id: trips.id, parentTripId: trips.parentTripId, archived: trips.isArchived })
        .from(trips);
      const byId = new Map(hierarchy.map((item) => [item.id, item]));
      const archivedByParent = (id: string): boolean => {
        const seen = new Set<string>([id]);
        let parent = byId.get(id)?.parentTripId;
        while (parent && !seen.has(parent)) {
          seen.add(parent);
          const node = byId.get(parent);
          if (node?.archived) return true;
          parent = node?.parentTripId;
        }
        return false;
      };
      return rows.map((row) => ({ ...row, archivedByParent: archivedByParent(row.id) }));
    },
    createTrip: async (title, parentTripId = null) => {
      if (parentTripId) {
        const [parent] = await db
          .select({ id: trips.id, isArchived: trips.isArchived })
          .from(trips)
          .where(eq(trips.id, parentTripId));
        if (!parent || parent.isArchived) return null;
        const archivedAncestors = await db.execute(sql`
          WITH RECURSIVE lineage AS (
            SELECT parent_trip_id, is_archived FROM trips WHERE id = ${parentTripId}
            UNION ALL
            SELECT t.parent_trip_id, t.is_archived FROM trips t
            JOIN lineage l ON t.id = l.parent_trip_id
          )
          SELECT 1 FROM lineage WHERE is_archived = true LIMIT 1
        `);
        if (archivedAncestors.length) return null;
      }
      const [trip] = await db.insert(trips).values({ title, parentTripId }).returning();
      return trip;
    },
    getTrip: async (id) => {
      const [trip] = await db.select().from(trips).where(eq(trips.id, id));
      if (!trip) return null;
      const dates = await db.execute(
        sql`WITH RECURSIVE descendants AS (SELECT id FROM trips WHERE id = ${id} UNION ALL SELECT child.id FROM trips child JOIN descendants d ON child.parent_trip_id = d.id WHERE child.is_archived = false) SELECT MIN(local_date)::text AS start_date, MAX(local_date)::text AS end_date FROM trip_days WHERE is_archived = false AND trip_id IN (SELECT id FROM descendants)`,
      );
      return {
        ...trip,
        computedStartDate: dates[0]?.start_date ?? null,
        computedEndDate: dates[0]?.end_date ?? null,
      };
    },
    editTrip: (id, revision, changes) => updateTripWithRevision(db, id, revision, changes),
    listDays: async (id) => {
      const [trip] = await db.select({ id: trips.id }).from(trips).where(eq(trips.id, id));
      if (!trip) return null;
      return db
        .select()
        .from(tripDays)
        .where(eq(tripDays.tripId, id))
        .orderBy(asc(tripDays.position));
    },
    listCombinedDays: async (tripId) => {
      const result = await db.execute(sql`
        WITH RECURSIVE tree AS (
          SELECT id, title, parent_trip_id, 0 AS depth
          FROM trips WHERE id = ${tripId} AND is_archived = false
          UNION ALL
          SELECT t.id, t.title, t.parent_trip_id, tree.depth + 1
          FROM trips t JOIN tree ON t.parent_trip_id = tree.id
          WHERE t.is_archived = false
        )
        SELECT d.id, d.trip_id AS "tripId", d.local_date::text AS "localDate",
          d.position, d.revision, d.is_archived AS "isArchived",
          tree.title AS "tripTitle", tree.depth
        FROM trip_days d JOIN tree ON tree.id = d.trip_id
        WHERE d.is_archived = false
        ORDER BY d.local_date ASC NULLS LAST, tree.depth, d.position, d.id
      `);
      return [...result];
    },
    createDay: async (id, localDate) =>
      db.transaction(async (tx) => {
        const [trip] = await tx
          .select({ id: trips.id, isArchived: trips.isArchived })
          .from(trips)
          .where(eq(trips.id, id))
          .for('update');
        if (!trip || trip.isArchived) return null;
        const [{ count }] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(tripDays)
          .where(eq(tripDays.tripId, id));
        const [day] = await tx
          .insert(tripDays)
          .values({ tripId: id, localDate, position: count })
          .returning();
        return day;
      }),
    archiveDay: (tripId, dayId, revision, archived) =>
      setDayArchivedWithRevision(db, {
        tripId,
        dayId,
        revision,
        isArchived: archived,
      }),
    editDay: (tripId, dayId, revision, localDate) =>
      db.transaction(async (tx) => {
        const [trip] = await tx
          .select({ isArchived: trips.isArchived })
          .from(trips)
          .where(eq(trips.id, tripId))
          .for('share');
        if (!trip) return { status: 'not_found' as const };
        if (trip.isArchived) return { status: 'archived' as const };

        const [day] = await tx
          .select()
          .from(tripDays)
          .where(and(eq(tripDays.tripId, tripId), eq(tripDays.id, dayId)))
          .for('update');
        if (!day) return { status: 'not_found' as const };
        if (day.isArchived) return { status: 'archived' as const };
        if (day.revision !== revision) {
          return { status: 'conflict' as const, currentRevision: day.revision };
        }
        const [saved] = await tx
          .update(tripDays)
          .set({
            localDate,
            revision: revision + 1,
          })
          .where(eq(tripDays.id, dayId))
          .returning();
        return { status: 'updated' as const, day: saved };
      }),
    getTimeline: async (tripId, dayId) =>
      db.transaction(
        async (tx) => {
          const [day] = await tx
            .select()
            .from(tripDays)
            .where(and(eq(tripDays.tripId, tripId), eq(tripDays.id, dayId)));
          if (!day) return null;
          const ordered = await tx
            .select({
              id: visits.id,
              position: visits.position,
              revision: visits.revision,
              placeId: visits.placeId,
              placeName: places.name,
              placeLocation: places.location,
            })
            .from(visits)
            .leftJoin(places, eq(visits.placeId, places.id))
            .where(and(eq(visits.tripDayId, dayId), eq(visits.isArchived, false)))
            .orderBy(asc(visits.position));
          const edges = await tx
            .select({
              id: legs.id,
              tripId: legs.tripId,
              toTripId: sql<string>`(SELECT v.trip_id FROM visits v WHERE v.id = ${legs.toVisitId})`,
              fromVisitId: legs.fromVisitId,
              toVisitId: legs.toVisitId,
              transportMode: legs.transportMode,
              revision: legs.revision,
              departureLocalDate: legs.departureLocalDate,
              departureLocalTime: legs.departureLocalTime,
              departureTimeZone: legs.departureTimeZone,
              departureTimePrecision: legs.departureTimePrecision,
              departureRangeStart: legs.departureRangeStart,
              departureRangeEnd: legs.departureRangeEnd,
              departureTimeConfidence: legs.departureTimeConfidence,
              arrivalLocalDate: legs.arrivalLocalDate,
              arrivalLocalTime: legs.arrivalLocalTime,
              arrivalTimeZone: legs.arrivalTimeZone,
              arrivalTimePrecision: legs.arrivalTimePrecision,
              arrivalRangeStart: legs.arrivalRangeStart,
              arrivalRangeEnd: legs.arrivalRangeEnd,
              arrivalTimeConfidence: legs.arrivalTimeConfidence,
              movementConfidence: legs.movementConfidence,
              transportConfidence: legs.transportConfidence,
              geometryConfidence: legs.geometryConfidence,
            })
            .from(legs)
            .where(
              and(
                eq(legs.isCurrent, true),
                sql`(
              ${legs.fromVisitId} IN (
                    SELECT id FROM visits WHERE trip_day_id = ${dayId} AND NOT is_archived
              ) OR ${legs.toVisitId} IN (
                    SELECT id FROM visits WHERE trip_day_id = ${dayId} AND NOT is_archived
              )
                )`,
              ),
            );
          const memberIds = new Set(ordered.map((visit) => visit.id));
          return {
            day,
            visits: ordered,
            legs: edges.filter(
              (edge) => memberIds.has(edge.fromVisitId) && memberIds.has(edge.toVisitId),
            ),
            crossDayLegs: edges.filter(
              (edge) => memberIds.has(edge.fromVisitId) !== memberIds.has(edge.toVisitId),
            ),
          };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    listPlaces: async (search) => {
      const term = search.trim();
      const columns = {
        id: places.id,
        revision: places.revision,
        name: places.name,
        location: places.location,
        locationConfidence: places.locationConfidence,
      };
      if (!term) return db.select(columns).from(places).orderBy(asc(places.name)).limit(30);

      // Normalize accents, spaces and punctuation while preserving non-Latin
      // letters (for example, Japanese Place names).
      const normalized = sql<string>`trim(regexp_replace(lower(unaccent(${places.name})), '[[:space:][:punct:]]+', ' ', 'g'))`;
      const input = sql<string>`trim(regexp_replace(lower(unaccent(${term})), '[[:space:][:punct:]]+', ' ', 'g'))`;
      const similarityScore = sql<number>`similarity(${normalized}, ${input})`;
      return db
        .select(columns)
        .from(places)
        .where(sql`${normalized} LIKE '%' || ${input} || '%' OR ${similarityScore} >= 0.3`)
        .orderBy(
          sql`CASE WHEN ${normalized} = ${input} THEN 0 WHEN ${normalized} LIKE ${input} || '%' THEN 1 ELSE 2 END`,
          sql`${similarityScore} DESC`,
          asc(places.name),
        )
        .limit(30);
    },
    createPlace: async (name) => {
      const [place] = await db.insert(places).values({ name }).returning();
      return place;
    },
    updatePlace: (id, expectedRevision, coordinates, confidence) =>
      db.transaction(async (tx) => {
        // Lock the shared Place so concurrent coordinate changes cannot interleave
        // with invalidation of route candidates derived from its previous location.
        const [current] = await tx.select().from(places).where(eq(places.id, id)).for('update');
        if (!current) return { status: 'not_found' as const };
        if (current.revision !== expectedRevision) {
          return { status: 'conflict' as const, currentRevision: current.revision };
        }
        const nextConfidence = coordinates ? confidence : 'unknown';
        const oldLongitude = current.location?.[0];
        const oldLatitude = current.location?.[1];
        const changed = oldLongitude !== coordinates?.[0] || oldLatitude !== coordinates?.[1];
        if (!changed && current.locationConfidence === nextConfidence) {
          return { status: 'updated' as const, place: current };
        }
        const [updated] = await tx
          .update(places)
          .set({
            location: coordinates,
            locationConfidence: nextConfidence,
            revision: current.revision + 1,
          })
          .where(eq(places.id, id))
          .returning();

        if (changed) {
          // Only pending proposals become stale. Accepted routes and historical
          // versions/evidence remain untouched, even for a shared Place.
          await tx.execute(sql`
            UPDATE route_proposals AS proposal
            SET status = 'invalidated', reviewed_at = NOW()
            FROM legs AS leg
            JOIN visits AS start_visit ON start_visit.id = leg.from_visit_id
            JOIN visits AS end_visit ON end_visit.id = leg.to_visit_id
            WHERE proposal.leg_id = leg.id
              AND proposal.status = 'pending'
              AND (start_visit.place_id = ${id} OR end_visit.place_id = ${id})
          `);
        }
        return { status: 'updated' as const, place: updated };
      }),
    createGeocodedPlace: (name, coordinates, externalId) =>
      db.transaction(async (tx) => {
        if (externalId) {
          await tx.execute(sql`
            SELECT pg_advisory_xact_lock(hashtextextended(${'photon:' + externalId}, 0))
          `);
          const [existing] = await tx
            .select({ place: places })
            .from(placeExternalRefs)
            .innerJoin(places, eq(placeExternalRefs.placeId, places.id))
            .where(
              and(
                eq(placeExternalRefs.provider, 'photon'),
                eq(placeExternalRefs.externalId, externalId),
              ),
            );
          // Never overwrite user-corrected location or name.
          if (existing) return existing.place;
        }
        const [place] = await tx
          .insert(places)
          .values({ name, location: coordinates, locationConfidence: 'estimated' })
          .returning();
        if (externalId) {
          await tx.insert(placeExternalRefs).values({
            placeId: place.id,
            provider: 'photon',
            externalId,
          });
        }
        return place;
      }),
    getLegEndpointCoordinates: async (legId) => {
      const [row] = await db.execute(sql`
        SELECT
          ST_X(p1.location) AS from_lon, ST_Y(p1.location) AS from_lat,
          ST_X(p2.location) AS to_lon, ST_Y(p2.location) AS to_lat
        FROM legs l
        JOIN visits v1 ON l.from_visit_id = v1.id
        JOIN visits v2 ON l.to_visit_id = v2.id
        LEFT JOIN places p1 ON p1.id = v1.place_id
        LEFT JOIN places p2 ON p2.id = v2.place_id
        WHERE l.id = ${legId} AND l.is_current = true
      `);
      if (!row) return null;
      return {
        from:
          row.from_lon === null || row.from_lat === null
            ? null
            : [Number(row.from_lon), Number(row.from_lat)],
        to:
          row.to_lon === null || row.to_lat === null
            ? null
            : [Number(row.to_lon), Number(row.to_lat)],
      };
    },
    addVisit: async (tripId, dayId, placeId) => {
      return appendVisitToDay(db, { tripId, tripDayId: dayId, placeId });
    },
    reorderVisits: async (tripId, dayId, visitIds) =>
      reorderVisitsInDay(db, {
        tripId,
        tripDayId: dayId,
        orderedVisitIds: visitIds,
      }),
    archiveVisit: async (tripId, dayId, visitId) =>
      archiveVisitFromDay(db, {
        tripId,
        tripDayId: dayId,
        visitId,
      }),
    listArchivedVisits: (tripId, dayId) =>
      db
        .select({
          id: visits.id,
          position: visits.position,
          revision: visits.revision,
          placeId: visits.placeId,
          placeName: places.name,
          placeLocation: places.location,
          isArchived: visits.isArchived,
        })
        .from(visits)
        .leftJoin(places, eq(visits.placeId, places.id))
        .where(
          and(eq(visits.tripId, tripId), eq(visits.tripDayId, dayId), eq(visits.isArchived, true)),
        )
        .orderBy(asc(visits.position)),
    restoreVisit: (tripId, dayId, visitId) =>
      restoreVisitToDay(db, { tripId, tripDayId: dayId, visitId }),
    editVisitPlace: (tripId, dayId, visitId, revision, placeId) =>
      reassignVisitPlace(db, {
        tripId,
        tripDayId: dayId,
        visitId,
        expectedRevision: revision,
        placeId,
      }),
    updateLeg: (id, revision, changes) => updateLegWithRevision(db, id, revision, changes),
    connectTrips: (fromTripId, fromDayId, toTripId, toDayId) =>
      connectTrips(db, { fromTripId, fromDayId, toTripId, toDayId }),
    disconnectTrips: (legId, revision) => disconnectTrips(db, legId, revision),
    connectDays: (tripId, fromDayId, toDayId) =>
      connectAdjacentDays(db, {
        tripId,
        fromDayId,
        toDayId,
      }),
    disconnectDays: (tripId, fromDayId, toDayId, legId, revision) =>
      disconnectAdjacentDays(db, { tripId, fromDayId, toDayId, legId, revision }),
    getExplore: async () =>
      db.transaction(
        async (tx) => {
          const points = await tx
            .select({
              visitId: visits.id,
              tripId: visits.tripId,
              dayId: visits.tripDayId,
              placeId: places.id,
              name: places.name,
              location: places.location,
              locationConfidence: places.locationConfidence,
              localDate: tripDays.localDate,
            })
            .from(visits)
            .innerJoin(places, eq(visits.placeId, places.id))
            .innerJoin(tripDays, eq(visits.tripDayId, tripDays.id))
            .innerJoin(trips, eq(visits.tripId, trips.id))
            .where(
              and(
                eq(visits.isArchived, false),
                eq(trips.isArchived, false),
                sql`NOT EXISTS (WITH RECURSIVE ancestors AS (SELECT parent_trip_id, is_archived FROM trips WHERE id = ${visits.tripId} UNION ALL SELECT t.parent_trip_id, t.is_archived FROM trips t JOIN ancestors a ON t.id = a.parent_trip_id) SELECT 1 FROM ancestors WHERE is_archived = true)`,
                eq(tripDays.isArchived, false),
                sql`${places.location} IS NOT NULL`,
              ),
            );
          const routes = await tx.execute(sql`
            SELECT l.trip_id, l.id AS leg_id, rv.id AS route_version_id,
          l.transport_mode, l.movement_confidence,
              td.id AS day_id, td.local_date::text AS local_date,
          ST_AsGeoJSON(rv.geometry, 15) AS geojson, rv.confidence
            FROM legs l JOIN route_versions rv ON rv.id = l.selected_route_version_id
          JOIN visits v ON v.id = l.from_visit_id
              JOIN trip_days td ON td.id = v.trip_day_id
          JOIN visits v2 ON v2.id = l.to_visit_id
              JOIN trip_days td2 ON td2.id = v2.trip_day_id
          JOIN trips t ON t.id = l.trip_id
            WHERE l.is_current = true AND t.is_archived = false
          AND NOT EXISTS (WITH RECURSIVE ancestors AS (SELECT parent_trip_id, is_archived FROM trips WHERE id = v.trip_id UNION ALL SELECT p.parent_trip_id, p.is_archived FROM trips p JOIN ancestors a ON p.id = a.parent_trip_id) SELECT 1 FROM ancestors WHERE is_archived)
              AND NOT EXISTS (WITH RECURSIVE ancestors AS (SELECT parent_trip_id, is_archived FROM trips WHERE id = v2.trip_id UNION ALL SELECT p.parent_trip_id, p.is_archived FROM trips p JOIN ancestors a ON p.id = a.parent_trip_id) SELECT 1 FROM ancestors WHERE is_archived)
          AND td.is_archived = false AND td2.is_archived = false
              AND v.is_archived = false AND v2.is_archived = false
          AND rv.geometry IS NOT NULL
          `);
          return {
            type: 'FeatureCollection',
            features: [
              ...points.map((point) => ({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: point.location },
                properties: {
                  visitId: point.visitId,
                  tripId: point.tripId,
                  dayId: point.dayId,
                  placeId: point.placeId,
                  name: point.name,
                  kind: 'visit',
                  localDate: point.localDate,
                  locationConfidence: point.locationConfidence,
                },
              })),
              ...routes.map((route) => ({
                type: 'Feature',
                geometry: JSON.parse(String(route.geojson)),
                properties: {
                  tripId: route.trip_id,
                  dayId: route.day_id,
                  legId: route.leg_id,
                  routeVersionId: route.route_version_id,
                  confidence: route.confidence,
                  transportMode: route.transport_mode,
                  movementConfidence: route.movement_confidence,
                  localDate: route.local_date,
                  kind: 'route',
                },
              })),
            ],
          };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    close: () => client.end().then(() => undefined),
  };
}
