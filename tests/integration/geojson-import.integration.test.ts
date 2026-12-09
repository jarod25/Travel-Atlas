import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { randomUUID } from 'node:crypto';
import { analyzeGeoJson, confirmGeoJson } from '../../packages/database/src/geojson-import';
import {
  listRoutes,
  reviewCandidate,
  routeInput,
  saveCandidate,
  selectRouteVersion,
} from '../../packages/database/src/route-provider-repository';
import {
  evidence,
  evidenceLinks,
  legs,
  places,
  routeVersions,
  tripDays,
  trips,
  visits,
} from '../../packages/database/src/schema';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL must target the disposable integration database');
const admin = postgres(url, { max: 1 });
const name = 'atlas_import_test_' + randomUUID().replaceAll('-', '');
const target = new URL(url);
target.pathname = '/' + name;
const client = postgres(target.toString(), { max: 3 });
const db = drizzle(client);
let created = false;

beforeAll(async () => {
  await admin`CREATE DATABASE ${admin(name)}`;
  created = true;
  await migrate(db, { migrationsFolder: 'packages/database/drizzle' });
}, 60000);

afterAll(async () => {
  await client.end();
  if (created) await admin`DROP DATABASE ${admin(name)}`;
  await admin.end();
}, 60000);

function feature(type: string, coordinates: unknown, name: string) {
  return { type: 'Feature', properties: { name }, geometry: { type, coordinates } };
}

describe('GeoJSON import review and atomic confirmation', () => {
  it('requires duplicate review, preserves no invented Visits and skips exact repeats', async () => {
    const point = feature('Point', [10, 20], 'Synthetic shared place');
    const request = {
      sourceName: 'points.geojson',
      document: {
        type: 'FeatureCollection',
        features: [point, point, feature('Point', [10, 21], 'Synthetic shared place')],
      },
      pointIndexes: [0, 1, 2],
    };
    const plan = await analyzeGeoJson(db, request);
    expect(plan.createCount).toBe(1);
    expect(plan.duplicateCount).toBe(1);
    expect(plan.conflictCount).toBe(1);
    expect(await db.select().from(places)).toHaveLength(0);
    await expect(confirmGeoJson(db, request, plan.token)).rejects.toThrow('duplicates');

    const approved = { ...request, allowDistinct: true };
    const reviewed = await analyzeGeoJson(db, approved);
    const result = await confirmGeoJson(db, approved, reviewed.token);
    expect(result).toMatchObject({ placesCreated: 2, routesCreated: 0, duplicatesSkipped: 1 });
    expect(await db.select().from(visits)).toHaveLength(0);
    expect(await db.select().from(evidenceLinks)).toHaveLength(2);
    expect(
      (await db.select().from(places)).every((place) => place.locationConfidence === 'unknown'),
    ).toBe(true);
    const repeat = await analyzeGeoJson(db, approved);
    expect(repeat.createCount).toBe(0);
    expect(repeat.duplicateCount).toBe(3);
    await confirmGeoJson(db, approved, repeat.token);
    expect(await db.select().from(places)).toHaveLength(2);
  });

  it('reviews a maximum-size batch and handles null names and case conflicts', async () => {
    const points = Array.from({ length: 250 }, (_, index) =>
      feature('Point', [60 + index / 100, 30], 'Synthetic batch ' + index),
    );
    const request = {
      sourceName: 'batch.geojson',
      document: { type: 'FeatureCollection', features: points },
      pointIndexes: points.map((_, index) => index),
    };
    await db.insert(places).values([
      { name: 'Synthetic batch 0', location: [60, 30] },
      { name: 'SYNTHETIC BATCH 1', location: [65, 35] },
    ]);
    const plan = await analyzeGeoJson(db, request);
    expect(plan.items).toHaveLength(250);
    expect(plan.duplicateCount).toBe(1);
    expect(plan.conflictCount).toBe(1);
    expect(plan.createCount).toBe(248);
    const approved = { ...request, allowDistinct: true };
    const reviewed = await analyzeGeoJson(db, approved);
    const imported = await confirmGeoJson(db, approved, reviewed.token);
    expect(imported).toMatchObject({ placesCreated: 249, duplicatesSkipped: 1 });
    const rows = await db.execute(sql`
      SELECT p.name, e.metadata->>'featureIndex' AS feature_index, p.location_confidence
      FROM evidence e JOIN evidence_links l ON l.evidence_id = e.id
      JOIN places p ON p.id = l.place_id
      WHERE e.reference = 'batch.geojson'
    `);
    expect(rows).toHaveLength(249);
    for (const row of rows) {
      expect(row.name).toBe('Synthetic batch ' + row.feature_index);
      expect(row.location_confidence).toBe('unknown');
    }
    expect(await db.select().from(visits)).toHaveLength(0);
    const [unnamed] = await db
      .insert(places)
      .values({ name: null, location: [66, 36] })
      .returning();
    const unnamedPlan = await analyzeGeoJson(db, {
      sourceName: 'unnamed.geojson',
      document: {
        type: 'Feature',
        properties: null,
        geometry: { type: 'Point', coordinates: [66, 36] },
      },
      pointIndexes: [0],
    });
    expect(unnamedPlan.items[0]).toMatchObject({ status: 'duplicate', existingId: unnamed.id });
  });

  it('rejects stale duplicate reviews, including simultaneous confirmations', async () => {
    const request = {
      sourceName: 'concurrent.geojson',
      document: feature('Point', [12, 25], 'Synthetic concurrent point'),
      pointIndexes: [0],
    };
    const plan = await analyzeGeoJson(db, request);
    const results = await Promise.allSettled([
      confirmGeoJson(db, request, plan.token),
      confirmGeoJson(db, request, plan.token),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(
      await db.select().from(places).where(eq(places.name, 'Synthetic concurrent point')),
    ).toHaveLength(1);
  });

  it('rolls back mixed imports and preserves historical line versions with Unknown certainty', async () => {
    const [trip] = await db.insert(trips).values({ title: 'Synthetic line import' }).returning();
    const [day] = await db.insert(tripDays).values({ tripId: trip.id, position: 0 }).returning();
    const endpoints = await db
      .insert(places)
      .values([
        { name: 'Synthetic start', location: [30, 40] },
        { name: 'Synthetic end', location: [31, 41] },
      ])
      .returning();
    const stops = await db
      .insert(visits)
      .values(
        endpoints.map((place, position) => ({
          tripId: trip.id,
          tripDayId: day.id,
          placeId: place.id,
          position,
        })),
      )
      .returning();
    const [leg] = await db
      .insert(legs)
      .values({
        tripId: trip.id,
        fromVisitId: stops[0].id,
        toVisitId: stops[1].id,
        transportMode: 'train',
        transportConfidence: 'confirmed',
      })
      .returning();
    const document = {
      type: 'FeatureCollection',
      features: [
        feature('Point', [30, 42], 'Synthetic transactional point'),
        feature(
          'LineString',
          [
            [30, 40],
            [30.123456789123, 40.5],
            [31, 41],
          ],
          'Synthetic route',
        ),
      ],
    };
    const request = {
      sourceName: 'mixed.geojson',
      document,
      pointIndexes: [0],
      lineIndex: 1,
      legId: leg.id,
      legRevision: leg.revision,
    };
    const plan = await analyzeGeoJson(db, request);
    expect(plan.createCount).toBe(2);
    const evidenceBefore = await db.select().from(evidence);

    // Force a failure after the Point and its evidence have already been inserted.
    await db.execute(sql`
      CREATE FUNCTION reject_import_test() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'synthetic route insert failure'; END;
      $$ LANGUAGE plpgsql
    `);
    await db.execute(sql`
      CREATE TRIGGER reject_import_test BEFORE INSERT ON route_versions
      FOR EACH ROW EXECUTE FUNCTION reject_import_test()
    `);
    try {
      await expect(confirmGeoJson(db, request, plan.token)).rejects.toThrow();
      expect(await db.select().from(evidence)).toHaveLength(evidenceBefore.length);
      expect(
        await db.select().from(places).where(eq(places.name, 'Synthetic transactional point')),
      ).toHaveLength(0);
      expect(await db.select().from(routeVersions)).toHaveLength(0);
    } finally {
      await db.execute(sql`DROP TRIGGER reject_import_test ON route_versions`);
      await db.execute(sql`DROP FUNCTION reject_import_test()`);
    }

    const result = await confirmGeoJson(db, request, plan.token);
    expect(result).toMatchObject({ placesCreated: 1, routesCreated: 1 });
    const [saved] = await db.select().from(legs).where(eq(legs.id, leg.id));
    expect(saved.movementConfidence).toBe('unknown');
    expect(saved.transportConfidence).toBe('confirmed');
    const routes = await listRoutes(db, leg.id);
    expect(routes?.versions).toHaveLength(1);
    expect(routes?.versions[0].confidence).toBe('unknown');
    expect(routes?.versions[0].canSelect).toBe(true);
    expect(routes?.proposals).toHaveLength(0);
    expect(routes?.selectedVersionId).toBe(result.selectedVersionId);
    const [exact] = await db.execute(sql`
      SELECT ST_AsGeoJSON(geometry, 15)::json AS geometry FROM route_versions
      WHERE id = ${result.selectedVersionId}
    `);
    expect(exact.geometry).toEqual(document.features[1].geometry);
    await expect(confirmGeoJson(db, request, plan.token)).rejects.toThrow('Leg changed');
    const same = { ...request, legRevision: saved.revision };
    expect((await analyzeGeoJson(db, same)).duplicateCount).toBe(2);

    const next = {
      ...same,
      document: feature(
        'LineString',
        [
          [30, 40],
          [31, 41],
        ],
        'Second line',
      ),
      pointIndexes: [],
      lineIndex: 0,
    };
    const input = await routeInput(db, leg.id);
    if (!input) throw new Error('Expected route input');
    const pending = await saveCandidate(db, input, {
      provider: 'synthetic',
      profile: 'tgv_all',
      geometry: {
        type: 'LineString',
        coordinates: [
          [30, 40],
          [31, 41],
        ],
      },
    });
    if (pending.status !== 'ok') throw new Error('Expected pending proposal');
    const nextPlan = await analyzeGeoJson(db, next);
    const second = await confirmGeoJson(db, next, nextPlan.token);
    expect(second.routesCreated).toBe(1);
    expect(await reviewCandidate(db, leg.id, pending.id, 'accept')).toEqual({ status: 'stale' });
    const history = await listRoutes(db, leg.id);
    expect(history?.proposals[0].status).toBe('invalidated');
    expect(history?.selectedVersionId).toBe(second.selectedVersionId);
    const [updated] = await db.select().from(legs).where(eq(legs.id, leg.id));
    const selected = await selectRouteVersion(
      db,
      leg.id,
      result.selectedVersionId!,
      updated.revision,
    );
    expect(selected.status).toBe('ok');
    expect((await listRoutes(db, leg.id))?.selectedVersionId).toBe(result.selectedVersionId);
  });
});
