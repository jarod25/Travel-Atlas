import { afterAll, beforeAll, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import {
  preparePublicSelection,
  streamPublicProjection,
} from '../../packages/database/src/public-projection';
import {
  legs,
  places,
  routeVersions,
  tripDays,
  trips,
  visits,
} from '../../packages/database/src/schema';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL must target a disposable integration database');
const client = postgres(url, { max: 1 });
const db = drizzle(client);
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
  }
  for (const id of [...tripIds].reverse()) await db.delete(trips).where(eq(trips.id, id));
  for (const id of placeIds) await db.delete(places).where(eq(places.id, id));
  await client.end();
});

async function draft(input: unknown) {
  let json = '';
  for await (const chunk of streamPublicProjection(client, input)) json += chunk;
  return JSON.parse(json) as {
    type: string;
    features: { properties: Record<string, unknown>; geometry: unknown }[];
  };
}

it('requires explicit selection and rejects duplicate or malformed entries', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  expect(() => preparePublicSelection([])).toThrow('Select');
  expect(() => preparePublicSelection([{ tripId: id, label: ' ' }])).toThrow('Invalid');
  expect(() => preparePublicSelection([{ tripId: id, label: 'Public', private: true }])).toThrow(
    'Invalid',
  );
  expect(() =>
    preparePublicSelection([
      { tripId: id, label: 'First' },
      { tripId: id, label: 'Second' },
    ]),
  ).toThrow('Duplicate');
});

it('does not publish descendants or cross-trip routes by implication', async () => {
  const [parent] = await db.insert(trips).values({ title: 'Private parent title' }).returning();
  const [child] = await db
    .insert(trips)
    .values({ title: 'Private child title', parentTripId: parent.id })
    .returning();
  tripIds.push(parent.id, child.id);
  const [a, b] = await db
    .insert(places)
    .values([
      { name: 'Private start name', location: [1, 2], locationConfidence: 'confirmed' },
      { name: 'Private end name', location: [3, 4], locationConfidence: 'estimated' },
    ])
    .returning();
  placeIds.push(a.id, b.id);
  const [d1, d2] = await db
    .insert(tripDays)
    .values([
      { tripId: parent.id, position: 0, localDate: '2026-01-01' },
      { tripId: child.id, position: 0, localDate: '2026-01-02' },
    ])
    .returning();
  const [v1, v2] = await db
    .insert(visits)
    .values([
      { tripId: parent.id, tripDayId: d1.id, placeId: a.id, position: 0 },
      { tripId: child.id, tripDayId: d2.id, placeId: b.id, position: 0 },
    ])
    .returning();
  const [leg] = await db
    .insert(legs)
    .values({ tripId: parent.id, fromVisitId: v1.id, toVisitId: v2.id, transportMode: 'train' })
    .returning();
  const [version] = await db
    .insert(routeVersions)
    .values({
      tripId: parent.id,
      legId: leg.id,
      versionNumber: 1,
      confidence: 'estimated',
      geometry: sql`ST_GeomFromText('LINESTRING(1 2,3 4)',4326)`,
    })
    .returning();
  await db.update(legs).set({ selectedRouteVersionId: version.id }).where(eq(legs.id, leg.id));
  const parentSelection = { tripId: parent.id, label: 'Public journey A' };
  const childSelection = { tripId: child.id, label: 'Public journey B' };
  const single = await draft([parentSelection]);
  expect(single.features).toEqual([
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [1, 2] },
      properties: {
        kind: 'visit',
        tripId: 'trip-1',
        tripLabel: 'Public journey A',
        locationConfidence: 'confirmed',
      },
    },
  ]);
  const both = await draft([parentSelection, childSelection]);
  expect(both.features).toHaveLength(3);
  const route = both.features.find((feature) => feature.properties.kind === 'route');
  expect(route?.geometry).toEqual({
    type: 'LineString',
    coordinates: [
      [1, 2],
      [3, 4],
    ],
  });
  expect(route?.properties).toEqual({
    kind: 'route',
    tripId: 'trip-1',
    tripLabel: 'Public journey A',
    confidence: 'estimated',
    transportMode: 'train',
  });
  const serialized = JSON.stringify(both);
  for (const secret of [
    parent.id,
    child.id,
    a.id,
    b.id,
    leg.id,
    version.id,
    'Private',
    '2026-01-01',
    '2026-01-02',
  ]) {
    expect(serialized).not.toContain(secret);
  }
  await db.update(visits).set({ isArchived: true }).where(eq(visits.id, v2.id));
  expect((await draft([parentSelection, childSelection])).features).toHaveLength(1);
  await db.update(trips).set({ isArchived: true }).where(eq(trips.id, parent.id));
  await expect(draft([childSelection])).rejects.toThrow('must exist and be active');
});
