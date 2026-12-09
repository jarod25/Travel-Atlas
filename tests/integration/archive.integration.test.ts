import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { randomUUID } from 'node:crypto';
import { digest, exportArchive, restoreArchive } from '../../packages/database/src/archive';
import {
  evidence,
  evidenceLinks,
  legs,
  places,
  routeProposals,
  routeVersions,
  routeWaypoints,
  tripDays,
  trips,
  visits,
} from '../../packages/database/src/schema';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL must target the disposable integration database');
const admin = postgres(url, { max: 1 });
const suffix = randomUUID().replaceAll('-', '');
const sourceName = 'atlas_restore_source_' + suffix;
const targetName = 'atlas_restore_target_' + suffix;
function connect(name: string) {
  const target = new URL(url!);
  target.pathname = '/' + name;
  return postgres(target.toString(), { max: 1 });
}
const sourceClient = connect(sourceName);
const targetClient = connect(targetName);
const source = drizzle(sourceClient);
const target = drizzle(targetClient);
const created: string[] = [];

beforeAll(async () => {
  for (const name of [sourceName, targetName]) {
    await admin`CREATE DATABASE ${admin(name)}`;
    created.push(name);
  }
  for (const db of [source, target]) {
    await migrate(db, { migrationsFolder: 'packages/database/drizzle' });
  }
}, 60000);

afterAll(async () => {
  await Promise.all([sourceClient.end(), targetClient.end()]);
  for (const name of created) await admin`DROP DATABASE ${admin(name)}`;
  await admin.end();
}, 60000);

describe('Portable archive in isolated PostgreSQL databases', () => {
  it('restores all business data exactly, rejects tampering and never overwrites', async () => {
    const [parent] = await source.insert(trips).values({ title: 'Synthetic parent' }).returning();
    const [trip] = await source
      .insert(trips)
      .values({ title: 'Synthetic child', parentTripId: parent.id })
      .returning();
    const [day] = await source
      .insert(tripDays)
      .values({ tripId: trip.id, position: 0 })
      .returning();
    const [place] = await source
      .insert(places)
      .values({ name: 'Synthetic station', location: [0, 0], locationConfidence: 'estimated' })
      .returning();
    const points = await source
      .insert(visits)
      .values([
        { tripId: trip.id, tripDayId: day.id, placeId: place.id, position: 0 },
        { tripId: trip.id, tripDayId: day.id, position: 1 },
      ])
      .returning();
    const [leg] = await source
      .insert(legs)
      .values({
        tripId: trip.id,
        fromVisitId: points[0].id,
        toVisitId: points[1].id,
        transportMode: 'train',
        transportConfidence: 'confirmed',
      })
      .returning();
    const [route] = await source
      .insert(routeVersions)
      .values({
        tripId: trip.id,
        legId: leg.id,
        versionNumber: 1,
        confidence: 'estimated',
        origin: 'calculated',
        geometry: sql`ST_GeomFromText('LINESTRING(0 0, 0.123456789123 0.987654321987)', 4326)`,
        distanceMeters: 123456.789,
        provider: 'synthetic',
      })
      .returning();
    await source.execute(sql`
      UPDATE legs SET selected_route_version_id = ${route.id}, revision = 7 WHERE id = ${leg.id}
    `);
    await source.insert(routeWaypoints).values({
      routeVersionId: route.id,
      position: 0,
      location: [0.1, 0.2],
    });
    await source.insert(routeProposals).values({
      tripId: trip.id,
      legId: leg.id,
      fromVisitId: points[0].id,
      toVisitId: points[1].id,
      transportMode: 'train',
      provider: 'synthetic',
      parameters: { profile: 'tgv_all', waypoints: [[0.1, 0.2]] },
      status: 'accepted',
      reviewedAt: new Date('2026-12-09T00:00:00Z'),
      acceptedRouteVersionId: route.id,
      geometry: sql`ST_GeomFromText('LINESTRING(0 0, 0.123456789123 0.987654321987)', 4326)`,
    });
    const [sourceEvidence] = await source
      .insert(evidence)
      .values({ kind: 'document', description: 'Synthetic ticket' })
      .returning();
    await source.insert(evidenceLinks).values({
      evidenceId: sourceEvidence.id,
      legId: leg.id,
      fieldName: 'transportMode',
      confidence: 'confirmed',
    });
    await source.execute(sql`
      UPDATE evidence SET metadata = '{"precise": 9007199254740993}'::jsonb
      WHERE id = ${sourceEvidence.id}
    `);
    await source.execute(
      sql`INSERT INTO app_settings (key, value) VALUES ('private', '"excluded"')`,
    );

    const archive = await exportArchive(source);
    expect(Object.keys(archive.tables)).not.toContain('app_settings');
    expect(archive.tables.evidence).toContain('9007199254740993');

    // A checksum is integrity, not authorization: a correctly rehashed malicious
    // foreign key must still fail atomically, including rows inserted earlier.
    const invalid = structuredClone(archive);
    const rows = JSON.parse(invalid.tables.legs);
    rows[0].selected_route_version_id = randomUUID();
    invalid.tables.legs = JSON.stringify(rows);
    invalid.manifest.tables.find((entry) => entry.name === 'legs')!.sha256 = digest(
      invalid.tables.legs,
    );
    await expect(restoreArchive(target, invalid)).rejects.toThrow();
    expect(await target.select().from(trips)).toHaveLength(0);

    await restoreArchive(target, archive);
    const restored = await exportArchive(target);
    expect(restored.tables).toEqual(archive.tables);
    expect(restored.manifest.tables).toEqual(archive.manifest.tables);
    await expect(restoreArchive(target, archive)).rejects.toThrow('not empty');

    await source.execute(sql`INSERT INTO media_assets (filename) VALUES ('synthetic.jpg')`);
    await expect(exportArchive(source)).rejects.toThrow('media files');
  }, 60000);
});
