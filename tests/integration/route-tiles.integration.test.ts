import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { mvtLayerProperties } from '../helpers/mvt-inspect';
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

describe('Vector route tiles', () => {
  it('includes only visible, selected, active routes and preserves original geometry', async () => {
    const [parent] = await db.insert(trips).values({ title: 'Synthetic tile parent' }).returning();
    const [trip] = await db
      .insert(trips)
      .values({ title: 'Synthetic tile trip', parentTripId: parent.id })
      .returning();
    tripIds.push(trip.id, parent.id);
    const [day] = await db
      .insert(tripDays)
      .values({ tripId: trip.id, position: 0, localDate: '2026-09-12' })
      .returning();
    const points = await db
      .insert(places)
      .values([
        { name: 'Synthetic tile start', location: [0.1, 0.1], locationConfidence: 'confirmed' },
        { name: 'Synthetic tile end', location: [1, 1], locationConfidence: 'confirmed' },
      ])
      .returning();
    placeIds.push(...points.map((point) => point.id));
    const [first, second] = await db
      .insert(visits)
      .values([
        { tripId: trip.id, tripDayId: day.id, position: 0, placeId: points[0].id },
        { tripId: trip.id, tripDayId: day.id, position: 1, placeId: points[1].id },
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
        geometry: sql`ST_GeomFromText('LINESTRING(0.1 0.1,0.5 0.51,1 1)',4326)`,
      })
      .returning();
    await db.update(legs).set({ selectedRouteVersionId: version.id }).where(eq(legs.id, leg.id));

    const bounds = { z: 6, x: 32, y: 31, tripId: parent.id };
    const tile = await store.getRouteTile(bounds);
    expect(tile.status).toBe('ok');
    if (tile.status !== 'ok') throw new Error('Expected tile');
    expect(tile.data.includes(Buffer.from('routes'))).toBe(true);
    expect(tile.data.includes(Buffer.from(version.id))).toBe(true);
    expect(tile.data.includes(Buffer.from(leg.id))).toBe(true);
    expect(tile.data.includes(Buffer.from('estimated'))).toBe(true);

    const combined = await store.getRouteTile({ ...bounds, includeVisits: true });
    if (combined.status !== 'ok') throw new Error('Expected combined tile');
    expect(mvtLayerProperties(combined.data, 'routes')).toEqual(
      mvtLayerProperties(tile.data, 'routes'),
    );
    const mappedVisits = mvtLayerProperties(combined.data, 'visits');
    expect(mappedVisits).toHaveLength(2);
    expect(mappedVisits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'visit',
          visitId: first.id,
          tripId: trip.id,
          pointCount: '1',
        }),
        expect.objectContaining({
          kind: 'visit',
          visitId: second.id,
          tripId: trip.id,
          pointCount: '1',
        }),
      ]),
    );
    const transportOnly = await store.getRouteTile({
      ...bounds,
      includeVisits: true,
      transportMode: 'train',
    });
    if (transportOnly.status !== 'ok') throw new Error('Expected transport tile');
    expect(mvtLayerProperties(transportOnly.data, 'visits')).toEqual([]);
    const filtered = await store.getRouteTile({
      ...bounds,
      includeVisits: true,
      confidence: 'estimated',
    });
    if (filtered.status !== 'ok') throw new Error('Expected filtered tile');
    expect(mvtLayerProperties(filtered.data, 'visits')).toEqual([]);
    expect(mvtLayerProperties(filtered.data, 'routes')).toHaveLength(1);

    for (const filters of [
      { x: 0, y: 0 },
      { confidence: 'confirmed' },
      { transportMode: 'walking' },
      { fromDate: '2026-09-13' },
      { toDate: '2026-09-11' },
    ]) {
      const empty = await store.getRouteTile({ ...bounds, ...filters });
      expect(empty).toEqual({ status: 'ok', data: Buffer.alloc(0) });
    }
    await db.update(trips).set({ isArchived: true }).where(eq(trips.id, parent.id));
    expect(await store.getRouteTile(bounds)).toEqual({ status: 'ok', data: Buffer.alloc(0) });
    await db.update(trips).set({ isArchived: false }).where(eq(trips.id, parent.id));

    await db.update(visits).set({ isArchived: true }).where(eq(visits.id, second.id));
    expect(await store.getRouteTile(bounds)).toEqual({ status: 'ok', data: Buffer.alloc(0) });
    await db.update(visits).set({ isArchived: false }).where(eq(visits.id, second.id));
    const restored = await store.getRouteTile(bounds);
    expect(restored).toEqual(tile);

    const exact = await db.execute(sql`
      SELECT ST_AsText(geometry) AS geometry FROM route_versions WHERE id = ${version.id}::uuid
    `);
    expect(exact[0]?.geometry).toBe('LINESTRING(0.1 0.1,0.5 0.51,1 1)');
  });

  it('counts repeated visits once across shared tile edges and refines at higher zoom', async () => {
    const [trip] = await db.insert(trips).values({ title: 'Synthetic edge visits' }).returning();
    tripIds.push(trip.id);
    const [day] = await db.insert(tripDays).values({ tripId: trip.id, position: 0 }).returning();
    const points = await db
      .insert(places)
      .values([
        { name: 'Boundary', location: [0, 0], locationConfidence: 'confirmed' },
        { name: 'Nearby', location: [0.1, 0.1], locationConfidence: 'estimated' },
      ])
      .returning();
    placeIds.push(...points.map((point) => point.id));
    await db.insert(visits).values(
      [points[0], points[0], points[1]].map((point, position) => ({
        tripId: trip.id,
        tripDayId: day.id,
        placeId: point.id,
        position,
      })),
    );
    async function properties(z: number, x: number, y: number, confidence?: string) {
      const result = await store.getRouteTile({
        z,
        x,
        y,
        tripId: trip.id,
        includeVisits: true,
        confidence,
      });
      if (result.status !== 'ok') throw new Error('Expected visit tile');
      return mvtLayerProperties(result.data, 'visits');
    }
    const coarse = await properties(6, 32, 31);
    expect(coarse).toEqual([
      expect.objectContaining({ kind: 'cluster', pointCount: '3', tripId: trip.id }),
    ]);
    expect(await properties(6, 31, 31)).toEqual([]);
    expect(await properties(6, 32, 32)).toEqual([]);
    expect(await properties(6, 31, 32)).toEqual([]);
    const detailed = await properties(12, 2048, 2047);
    expect(detailed).toEqual([expect.objectContaining({ kind: 'cluster', pointCount: '2' })]);
    expect(await properties(6, 32, 31, 'estimated')).toEqual([
      expect.objectContaining({ kind: 'visit', pointCount: '1', name: 'Nearby' }),
    ]);
    await db.update(trips).set({ isArchived: true }).where(eq(trips.id, trip.id));
    expect(await properties(6, 32, 31)).toEqual([]);
  });
});
