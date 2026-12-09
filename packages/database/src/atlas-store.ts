import { lockTripHierarchy, tripActivity } from './trip-activity-guard.js';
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
import { rollupTripBounds } from './trip-rollup.js';
import { getRouteTile } from './route-tiles.js';
import { assertExactMapBudget, exactMapLimits, overviewRouteLimits } from './explore-budget.js';
import { streamExploreExport } from './explore-export.js';
import type { ExploreExportQuery } from './explore-export.js';
import type { RouteTileQuery, RouteTileResult } from './route-tiles.js';

type ExploreOverview = {
  fromDate?: string;
  toDate?: string;
  transportMode?: string;
  confidence?: string;
  cell?: { level: number; x: number; y: number };
};

export interface AtlasStore {
  exportArchive(): ReturnType<typeof exportArchive>;
  analyzeGeoJson(request: GeoJsonRequest): ReturnType<typeof analyzeGeoJson>;
  confirmGeoJson(request: GeoJsonRequest, token: string): ReturnType<typeof confirmGeoJson>;
  routeInput(id: string): ReturnType<typeof routeInput>;
  listRoutes(id: string, summary?: boolean): ReturnType<typeof listRoutes>;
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
  getExplore(tripId?: string, overview?: ExploreOverview): Promise<unknown>;
  getRouteTile(query: RouteTileQuery): Promise<RouteTileResult>;
  streamExploreExport(query: ExploreExportQuery, signal?: AbortSignal): AsyncIterable<string>;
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
export function createAtlasStore(databaseUrl: string, maxConnections?: number): AtlasStore {
  const client = postgres(databaseUrl, { max: maxConnections ?? 10, idle_timeout: 30 });
  const db = drizzle(client);

  return {
    exportArchive: () => exportArchive(db),
    analyzeGeoJson: (request) => analyzeGeoJson(db, request),
    confirmGeoJson: (request, token) => confirmGeoJson(db, request, token),
    routeInput: (id) => routeInput(db, id),
    listRoutes: (id, summary) => listRoutes(db, id, summary),
    selectRouteVersion: (id, versionId, revision) =>
      selectRouteVersion(db, id, versionId, revision),
    saveCandidate: (input, candidate) => saveCandidate(db, input, candidate),
    reviewCandidate: (id, proposalId, action) => reviewCandidate(db, id, proposalId, action),
    listTrips: async (includeArchived = false) => {
      // One grouped pass per child table, without mutating parent Trip revisions.
      // Archived rows still contribute activity; only active days contribute dates.
      const directDates = db
        .select({
          tripId: tripDays.tripId,
          start: sql<
            string | null
          >`(MIN(${tripDays.localDate}) FILTER (WHERE NOT ${tripDays.isArchived}))::text`.as(
            'start_date',
          ),
          end: sql<
            string | null
          >`(MAX(${tripDays.localDate}) FILTER (WHERE NOT ${tripDays.isArchived}))::text`.as(
            'end_date',
          ),
          activity: sql<string>`MAX(${tripDays.updatedAt})`.as('day_activity'),
        })
        .from(tripDays)
        .groupBy(tripDays.tripId)
        .as('direct_dates');
      const visitActivity = db
        .select({
          tripId: visits.tripId,
          activity: sql<string>`MAX(${visits.updatedAt})`.as('visit_activity'),
        })
        .from(visits)
        .groupBy(visits.tripId)
        .as('visit_activity');
      const legActivity = db
        .select({
          tripId: legs.tripId,
          activity: sql<string>`MAX(${legs.updatedAt})`.as('leg_activity'),
        })
        .from(legs)
        .groupBy(legs.tripId)
        .as('leg_activity');
      const activity = sql<string>`GREATEST(
        ${trips.updatedAt},
        ${directDates.activity},
        ${visitActivity.activity},
        ${legActivity.activity}
      )`;
      const rows = await db
        .select({
          id: trips.id,
          title: trips.title,
          parentTripId: trips.parentTripId,
          manualStartDate: trips.manualStartDate,
          manualEndDate: trips.manualEndDate,
          computedStartDate: directDates.start,
          computedEndDate: directDates.end,
          isArchived: trips.isArchived,
          revision: trips.revision,
          updatedAt: trips.updatedAt,
          lastActivityAt: activity,
        })
        .from(trips)
        .leftJoin(directDates, eq(trips.id, directDates.tripId))
        .leftJoin(visitActivity, eq(trips.id, visitActivity.tripId))
        .leftJoin(legActivity, eq(trips.id, legActivity.tripId))
        .orderBy(sql`${activity} DESC`, asc(trips.title));
      // Keep all hierarchy rows until date and archive propagation is complete.
      return rollupTripBounds(rows).filter((row) => includeArchived || !row.isArchived);
    },
    createTrip: async (title, parentTripId = null) =>
      db.transaction(async (tx) => {
        await lockTripHierarchy(tx);
        if (parentTripId && (await tripActivity(tx, parentTripId)) !== 'active') return null;
        const [trip] = await tx.insert(trips).values({ title, parentTripId }).returning();
        return trip;
      }),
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
        await lockTripHierarchy(tx);
        if ((await tripActivity(tx, id)) !== 'active') return null;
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
        await lockTripHierarchy(tx);
        if ((await tripActivity(tx, tripId)) === 'archived') {
          return { status: 'archived' as const };
        }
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
    getRouteTile: (query) => getRouteTile(db, query),
    streamExploreExport: (query, signal) => streamExploreExport(client, query, signal),
    getExplore: async (tripId, overview) =>
      db.transaction(
        async (tx) => {
          // Traverse the active hierarchy once per query, not once per Visit/Leg.
          // A child under any archived ancestor is unreachable from active roots.
          const activeTrips = sql`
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
            )
          `;
          // Each world overview cell is five degrees wide; drilling down refines by ten.
          // Only the display representation is aggregated, never stored or exported geometry.
          const cell = overview?.cell;
          const level = cell ? cell.level + 1 : 0;
          const scale = 0.2 * 10 ** level;
          const parentScale = scale / 10;
          const extent = cell
            ? sql`ST_MakeEnvelope(
                ${cell.x / parentScale - 180}, ${cell.y / parentScale - 90},
                ${(cell.x + 1) / parentScale - 180}, ${(cell.y + 1) / parentScale - 90}, 4326)`
            : null;
          const fromFilter = overview?.fromDate
            ? sql`AND td.local_date >= ${overview.fromDate}::date`
            : sql``;
          const toFilter = overview?.toDate
            ? sql`AND td.local_date <= ${overview.toDate}::date`
            : sql``;
          let pointFeatures;
          if (overview) {
            const buckets = overview.transportMode
              ? []
              : await tx.execute(sql`
                ${activeTrips}
                , buckets AS (
                  SELECT gx, gy, COUNT(*) AS point_count,
                    AVG(lon) AS lon, AVG(lat) AS lat,
                    MIN(visit_id::text)::uuid AS singleton_id,
                    CASE WHEN MIN(trip_id::text) = MAX(trip_id::text)
                      THEN MIN(trip_id::text) ELSE NULL END AS trip_id
                  FROM (
                    SELECT v.id AS visit_id, v.trip_id,
                      ST_X(p.location) AS lon, ST_Y(p.location) AS lat,
                      LEAST(FLOOR((ST_X(p.location) + 180) * ${scale}), ${360 * scale - 1})::int AS gx,
                      LEAST(FLOOR((ST_Y(p.location) + 90) * ${scale}), ${180 * scale - 1})::int AS gy
                    FROM visits v
                    JOIN places p ON p.id = v.place_id
                    JOIN trip_days td ON td.id = v.trip_day_id
                    WHERE v.is_archived = false AND td.is_archived = false
                      AND v.trip_id IN (SELECT id FROM scoped_trips)
                      AND p.location IS NOT NULL
                      ${fromFilter} ${toFilter}
                      ${overview.confidence ? sql`AND p.location_confidence = ${overview.confidence}` : sql``}
                      ${extent ? sql`AND p.location && ${extent}` : sql``}
                  ) mapped
                  ${cell ? sql`WHERE gx / 10 = ${cell.x} AND gy / 10 = ${cell.y}` : sql``}
                  GROUP BY gx, gy
                )
                SELECT b.gx, b.gy, b.point_count::text AS point_count, b.lon, b.lat,
                  b.trip_id, v.id::text AS visit_id, td.id::text AS day_id,
                  p.id::text AS place_id, p.name, td.local_date::text AS local_date,
                  p.location_confidence AS confidence
                FROM buckets b
                LEFT JOIN visits v ON b.point_count = 1 AND v.id = b.singleton_id
                LEFT JOIN places p ON p.id = v.place_id
                LEFT JOIN trip_days td ON td.id = v.trip_day_id
              `);
            pointFeatures = buckets.map((bucket) => {
              const single = Number(bucket.point_count) === 1;
              return {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [Number(bucket.lon), Number(bucket.lat)] },
                properties: single
                  ? {
                      kind: 'visit',
                      visitId: bucket.visit_id,
                      tripId: bucket.trip_id,
                      dayId: bucket.day_id,
                      placeId: bucket.place_id,
                      name: bucket.name,
                      localDate: bucket.local_date,
                      locationConfidence: bucket.confidence,
                    }
                  : {
                      kind: 'cluster',
                      pointCount: String(bucket.point_count),
                      tripId: bucket.trip_id,
                      clusterCell: level < 3 ? [level, bucket.gx, bucket.gy].join(':') : null,
                    },
              };
            });
          } else {
            // Preflight in the same repeatable-read snapshot, before fetching any
            // point metadata or serializing route geometry into JavaScript.
            const [budget] = await tx.execute(sql`
              ${activeTrips}
              SELECT count(*) AS visits, COALESCE(sum(name_bytes), 0) AS names
              FROM (
                SELECT octet_length(p.name) AS name_bytes
                FROM visits v JOIN places p ON p.id = v.place_id
                JOIN trip_days td ON td.id = v.trip_day_id
                WHERE NOT v.is_archived AND NOT td.is_archived
                  AND v.trip_id IN (SELECT id FROM scoped_trips) AND p.location IS NOT NULL
                LIMIT ${exactMapLimits.visits + 1}
              ) bounded_visits
            `);
            assertExactMapBudget(Number(budget.visits), 0, 0, Number(budget.names));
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
                  sql`${visits.tripId} IN (${activeTrips} SELECT id FROM scoped_trips)`,
                  eq(tripDays.isArchived, false),
                  sql`${places.location} IS NOT NULL`,
                ),
              );
            pointFeatures = points.map((point) => ({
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
            }));
          }
          const world = Boolean(overview && level === 0);
          const displayGeometry = world
            ? sql`COALESCE(display.geometry, rv.geometry)`
            : overview
              ? sql`ST_SimplifyPreserveTopology(rv.geometry, ${0.05 / 10 ** level})`
              : sql`rv.geometry`;
          const routeScope = sql`
            FROM legs l JOIN route_versions rv ON rv.id = l.selected_route_version_id
              ${world ? sql`LEFT JOIN route_display_overview display ON display.route_version_id = rv.id` : sql``}
          JOIN visits v ON v.id = l.from_visit_id
              JOIN trip_days td ON td.id = v.trip_day_id
          JOIN visits v2 ON v2.id = l.to_visit_id
              JOIN trip_days td2 ON td2.id = v2.trip_day_id
          JOIN trips t ON t.id = l.trip_id
            WHERE l.is_current = true AND t.is_archived = false
          AND l.trip_id IN (SELECT id FROM scoped_trips)
              AND v.trip_id IN (SELECT id FROM active_trips)
              AND v2.trip_id IN (SELECT id FROM active_trips)
          AND td.is_archived = false AND td2.is_archived = false
              AND v.is_archived = false AND v2.is_archived = false
          AND rv.geometry IS NOT NULL
              ${fromFilter} ${toFilter}
              ${overview?.transportMode ? sql`AND l.transport_mode = ${overview.transportMode}` : sql``}
              ${overview?.confidence ? sql`AND rv.confidence = ${overview.confidence}` : sql``}
              ${extent ? sql`AND ST_Intersects(rv.geometry, ${extent})` : sql``}
          `;
          const limits = overview ? overviewRouteLimits : exactMapLimits;
          // Regional simplification can only remove vertices. Count originals
          // conservatively, without doing the simplification twice.
          const countedGeometry = world ? displayGeometry : sql`rv.geometry`;
          const routeRows = await tx.execute(sql`
            ${activeTrips}
            , candidates AS MATERIALIZED (
              SELECT l.trip_id, l.id AS leg_id, rv.id AS route_version_id,
                l.transport_mode, l.movement_confidence,
                td.id AS day_id, td.local_date::text AS local_date, rv.confidence,
                ST_NPoints(${countedGeometry}) AS coordinates
              ${routeScope}
              LIMIT ${limits.routes + 1}
            ), budget AS (
              SELECT count(*) AS route_count,
                COALESCE(sum(coordinates), 0) AS coordinate_count
              FROM candidates
            ), allowed AS MATERIALIZED (
              SELECT c.* FROM candidates c CROSS JOIN budget b
              WHERE b.route_count <= ${limits.routes}
                AND b.coordinate_count <= ${limits.coordinates}
            )
            SELECT b.route_count, b.coordinate_count, c.trip_id, c.leg_id,
              c.route_version_id, c.transport_mode, c.movement_confidence,
              c.day_id, c.local_date, c.confidence,
              CASE WHEN c.route_version_id IS NOT NULL
                THEN ST_AsGeoJSON(${displayGeometry}, 15) ELSE NULL END AS geojson
            FROM budget b
            LEFT JOIN allowed c ON true
            LEFT JOIN route_versions rv ON rv.id = c.route_version_id
            ${world ? sql`LEFT JOIN route_display_overview display ON display.route_version_id = rv.id` : sql``}
          `);
          const routeCount = Number(routeRows[0].route_count);
          const coordinateCount = Number(routeRows[0].coordinate_count);
          if (!overview) {
            assertExactMapBudget(0, routeCount, coordinateCount, 0);
          } else if (routeCount > limits.routes || coordinateCount > limits.coordinates) {
            return {
              type: 'FeatureCollection',
              features: pointFeatures,
              routeDisplay: 'tiles-only',
            };
          }
          // The budget row is retained even when the collection is empty.
          const routes = routeRows.filter((route) => route.route_version_id !== null);
          return {
            type: 'FeatureCollection',
            features: [
              ...pointFeatures,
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
