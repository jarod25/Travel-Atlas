import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { ExploreBudgetError } from '../../packages/database/src/explore-budget';
import { createAtlasStore } from '../../packages/database/src/atlas-store';
import {
  legs,
  places,
  routeVersions,
  tripDays,
  trips,
  visits,
} from '../../packages/database/src/schema';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL must point to a disposable integration-test database.');
const client = postgres(url, { max: 1 });
const db = drizzle(client);
const store = createAtlasStore(url);
const tripIds: string[] = [];
const placeIds: string[] = [];
beforeAll(async () => {
  await migrate(db, { migrationsFolder: 'packages/database/drizzle' });
});
afterAll(async () => {
  for (const id of tripIds) {
    await db.update(legs).set({ selectedRouteVersionId: null }).where(eq(legs.tripId, id));
    await db.delete(routeVersions).where(eq(routeVersions.tripId, id));
    await db.delete(legs).where(eq(legs.tripId, id));
    await db.delete(trips).where(eq(trips.id, id));
  }
  for (const id of placeIds) await db.delete(places).where(eq(places.id, id));
  await store.close();
  await client.end();
});

describe('Explore GeoJSON metadata', () => {
  it('includes stored local dates, confidence, and transport without fabricating coordinates', async () => {
    const [parent] = await db.insert(trips).values({ title: 'Synthetic map parent' }).returning();
    const [child] = await db
      .insert(trips)
      .values({ title: 'Synthetic map child', parentTripId: parent.id })
      .returning();
    const [trip] = await db
      .insert(trips)
      .values({ title: 'Synthetic mapped trip', parentTripId: child.id })
      .returning();
    tripIds.push(trip.id, child.id, parent.id);
    const [day] = await db
      .insert(tripDays)
      .values({
        tripId: trip.id,
        position: 0,
        localDate: '2026-09-12',
      })
      .returning();
    const [point] = await db
      .insert(places)
      .values({
        name: 'Synthetic point',
        location: [0, 0],
        locationConfidence: 'confirmed',
      })
      .returning();
    const [unknown] = await db.insert(places).values({ name: 'Unknown location' }).returning();
    placeIds.push(point.id, unknown.id);
    const [first, second] = await db
      .insert(visits)
      .values([
        { tripId: trip.id, tripDayId: day.id, position: 0, placeId: point.id },
        { tripId: trip.id, tripDayId: day.id, position: 1, placeId: unknown.id },
      ])
      .returning();
    const [leg] = await db
      .insert(legs)
      .values({
        tripId: trip.id,
        fromVisitId: first.id,
        toVisitId: second.id,
        transportMode: 'train',
        movementConfidence: 'confirmed',
      })
      .returning();
    const [version] = await db
      .insert(routeVersions)
      .values({
        tripId: trip.id,
        legId: leg.id,
        versionNumber: 1,
        confidence: 'estimated',
        geometry: sql`ST_SetSRID(ST_GeomFromGeoJSON('{"type":"LineString","coordinates":[[0,0],[0.001,0.5],[0,1]]}'),4326)`,
      })
      .returning();
    await db.update(legs).set({ selectedRouteVersionId: version.id }).where(eq(legs.id, leg.id));
    const [unrelated] = await db.insert(trips).values({ title: 'Synthetic other map' }).returning();
    tripIds.push(unrelated.id);
    const [otherDay] = await db
      .insert(tripDays)
      .values({ tripId: unrelated.id, position: 0 })
      .returning();
    await db.insert(visits).values({
      tripId: unrelated.id,
      tripDayId: otherDay.id,
      position: 0,
      placeId: point.id,
    });
    const data = await store.getExplore();
    const collection = data as {
      type: string;
      features: Array<{
        geometry: { type: string; coordinates: unknown };
        properties: Record<string, string | null>;
      }>;
    };
    expect(collection.type).toBe('FeatureCollection');
    const features = collection.features.filter((feature) => feature.properties.tripId === trip.id);
    expect(features).toHaveLength(2);
    expect(collection.features.some((feature) => feature.properties.tripId === unrelated.id)).toBe(
      true,
    );
    for (const scope of [parent.id, child.id, trip.id]) {
      const scoped = (await store.getExplore(scope)) as typeof collection;
      expect(scoped.features).toHaveLength(2);
      expect(scoped.features).toEqual(expect.arrayContaining(features));
    }
    const pointFeature = features.find((feature) => feature.properties.kind === 'visit');
    expect(pointFeature?.geometry.coordinates).toEqual([0, 0]);
    expect(pointFeature?.properties.locationConfidence).toBe('confirmed');
    expect(pointFeature?.properties.localDate).toBe('2026-09-12');
    expect(pointFeature?.properties.dayId).toBe(day.id);
    const route = features.find((feature) => feature.properties.kind === 'route');
    expect(route?.geometry.type).toBe('LineString');
    expect(route?.properties.transportMode).toBe('train');
    expect(route?.properties.confidence).toBe('estimated');
    expect(route?.properties.localDate).toBe('2026-09-12');
    expect(route?.properties.dayId).toBe(day.id);

    // A stale current flag must never expose an archived Visit's route in Explore.
    await db.update(visits).set({ isArchived: true }).where(eq(visits.id, second.id));
    const afterArchive = (await store.getExplore()) as typeof collection;
    const visible = afterArchive.features.filter(
      (feature) => feature.properties.tripId === trip.id,
    );
    expect(visible).toHaveLength(1);
    expect(visible[0].properties.kind).toBe('visit');
    await db.update(visits).set({ isArchived: false }).where(eq(visits.id, second.id));

    // A distant archived ancestor hides both recorded Points and selected routes.
    await db.update(trips).set({ isArchived: true }).where(eq(trips.id, parent.id));
    const hidden = (await store.getExplore()) as typeof collection;
    const hiddenScope = (await store.getExplore(child.id)) as typeof collection;
    expect(hiddenScope.features).toEqual([]);
    expect(hidden.features.filter((feature) => feature.properties.tripId === trip.id)).toEqual([]);
    await db.update(trips).set({ isArchived: false }).where(eq(trips.id, parent.id));
    const restored = (await store.getExplore()) as typeof collection;
    expect(restored.features.filter((feature) => feature.properties.tripId === trip.id)).toEqual(
      expect.arrayContaining(features),
    );

    // The overview preserves counts and exact singleton metadata.
    const overview = (await store.getExplore(trip.id, {})) as typeof collection;
    const single = overview.features.find((feature) => feature.properties.kind === 'visit');
    expect(single).toEqual(pointFeature);
    const simplified = overview.features.find((feature) => feature.properties.kind === 'route');
    expect(simplified?.geometry.coordinates).toEqual([
      [0, 0],
      [0, 1],
    ]);
    expect(route?.geometry.coordinates).toEqual([
      [0, 0],
      [0.001, 0.5],
      [0, 1],
    ]);

    await db.update(visits).set({ placeId: point.id }).where(eq(visits.id, second.id));
    const clustered = (await store.getExplore(trip.id, {
      confidence: 'confirmed',
    })) as typeof collection;
    expect(clustered.features).toHaveLength(1);
    expect(clustered.features[0].properties).toMatchObject({
      kind: 'cluster',
      pointCount: '2',
      clusterCell: '0:36:18',
      tripId: trip.id,
    });
    const refined = (await store.getExplore(trip.id, {
      confidence: 'confirmed',
      cell: { level: 0, x: 36, y: 18 },
    })) as typeof collection;
    expect(refined.features[0].properties).toMatchObject({
      pointCount: '2',
      clusterCell: '1:360:180',
    });
    const excluded = (await store.getExplore(trip.id, {
      fromDate: '2026-09-13',
    })) as typeof collection;
    expect(excluded.features).toEqual([]);
    const exact = (await store.getExplore(trip.id)) as typeof collection;
    expect(exact.features.filter((feature) => feature.properties.kind === 'visit')).toHaveLength(2);
    expect(exact.features.find((feature) => feature.properties.kind === 'route')).toEqual(route);

    const exportStore = createAtlasStore(url, 1);
    async function collect(query: Parameters<typeof exportStore.streamExploreExport>[0]) {
      let json = '';
      for await (const chunk of exportStore.streamExploreExport(query)) json += chunk;
      return JSON.parse(json) as typeof collection;
    }
    try {
      const streamed = await collect({ tripId: trip.id });
      expect(streamed.features).toHaveLength(exact.features.length);
      expect(streamed.features).toEqual(expect.arrayContaining(exact.features));
      expect((await collect({ tripId: trip.id, confidence: 'confirmed' })).features).toEqual(
        expect.arrayContaining(
          exact.features.filter((feature) => feature.properties.kind === 'visit'),
        ),
      );
      expect((await collect({ tripId: trip.id, transportMode: 'train' })).features).toEqual([
        route,
      ]);
      expect((await collect({ tripId: trip.id, fromDate: '2026-09-13' })).features).toEqual([]);

      // Snapshot established by the first Point batch; a concurrent write must not leak into routes.
      const cursor = exportStore.streamExploreExport({ tripId: trip.id })[Symbol.asyncIterator]();
      let json = (await cursor.next()).value as string;
      json += (await cursor.next()).value;
      try {
        await db.execute(sql`
          UPDATE route_versions SET geometry = ST_GeomFromText('LINESTRING(0 0,0.2 0.5,0 1)',4326)
          WHERE id = ${version.id}::uuid
        `);
        for (let part = await cursor.next(); !part.done; part = await cursor.next()) {
          json += part.value;
        }
        expect((JSON.parse(json) as typeof collection).features).toEqual(
          expect.arrayContaining(exact.features),
        );
      } finally {
        await cursor.return?.();
        await db.execute(sql`
          UPDATE route_versions SET geometry = ST_GeomFromText('LINESTRING(0 0,0.001 0.5,0 1)',4326)
          WHERE id = ${version.id}::uuid
        `);
      }

      const abandonedStream = exportStore.streamExploreExport({ tripId: trip.id });
      const abandoned = abandonedStream[Symbol.asyncIterator]();
      await abandoned.next();
      await abandoned.next();
      await abandoned.return?.();
      // Only one connection: successful read proves the abandoned cursor released it.
      expect((await collect({ tripId: trip.id })).features).toHaveLength(exact.features.length);
    } finally {
      await exportStore.close();
    }

    const cacheRows = await db.execute(sql`
      SELECT ST_NPoints(geometry)::int AS points FROM route_display_overview
      WHERE route_version_id = ${version.id}::uuid
    `);
    expect(cacheRows[0]?.points).toBe(2);
    // Direct geometry updates must refresh the derived representation transactionally.
    await db.execute(sql`
      UPDATE route_versions SET geometry = ST_GeomFromText('LINESTRING(0 0,0.2 0.5,0 1)',4326)
      WHERE id = ${version.id}::uuid
    `);
    const refreshed = (await store.getExplore(trip.id, {})) as typeof collection;
    expect(
      refreshed.features.find((feature) => feature.properties.kind === 'route')?.geometry,
    ).toEqual({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [0.2, 0.5],
        [0, 1],
      ],
    });
    const notReduced = await db.execute(sql`
      SELECT 1 FROM route_display_overview WHERE route_version_id = ${version.id}::uuid
    `);
    expect(notReduced).toHaveLength(0);
    await db.execute(sql`
      UPDATE route_versions SET geometry = NULL WHERE id = ${version.id}::uuid
    `);
    const missing = (await store.getExplore(trip.id, {})) as typeof collection;
    expect(missing.features.some((feature) => feature.properties.kind === 'route')).toBe(false);
  });

  it('refuses oversized exact point collections but keeps their overview and export available', async () => {
    const [trip] = await db
      .insert(trips)
      .values({ title: 'Synthetic large exact map' })
      .returning();
    tripIds.push(trip.id);
    const [day] = await db.insert(tripDays).values({ tripId: trip.id, position: 0 }).returning();
    const [point] = await db
      .insert(places)
      .values({
        name: 'Repeated visit',
        location: [1, 1],
        locationConfidence: 'confirmed',
      })
      .returning();
    placeIds.push(point.id);
    await db.execute(sql`
      INSERT INTO visits (trip_id, trip_day_id, place_id, position)
      SELECT ${trip.id}::uuid, ${day.id}::uuid, ${point.id}::uuid, i
      FROM generate_series(0, 20000) i
    `);
    await expect(store.getExplore(trip.id)).rejects.toBeInstanceOf(ExploreBudgetError);
    const overview = (await store.getExplore(trip.id, {})) as {
      features: Array<{ properties: { pointCount: string } }>;
    };
    expect(overview.features).toHaveLength(1);
    expect(overview.features[0].properties.pointCount).toBe('20001');
    const stream = store.streamExploreExport({ tripId: trip.id })[Symbol.asyncIterator]();
    try {
      expect((await stream.next()).value).toContain('FeatureCollection');
      expect((await stream.next()).value).toContain('Repeated visit');
    } finally {
      await stream.return?.();
    }
  });
});
