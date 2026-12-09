import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { randomUUID } from 'node:crypto';
import {
  digest,
  exportArchive,
  restoreArchive,
  snapshotArchiveTable,
} from '../../packages/database/src/archive';
import { setDayArchivedWithRevision } from '../../packages/database/src/day-archive';
import { connectTrips } from '../../packages/database/src/cross-trip-connection';
import {
  evidence,
  evidenceLinks,
  legs,
  places,
  placeExternalRefs,
  routeProposals,
  routeVersions,
  routeWaypoints,
  tripDays,
  trips,
  visits,
  visitTimeObservations,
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
      .values({ kind: 'document', description: 'Synthetic ticket 日本😀 "quoted" \\ path\nline' })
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

    await source.insert(placeExternalRefs).values({
      placeId: place.id,
      provider: 'synthetic',
      externalId: 'archive-roundtrip',
    });
    await source.insert(visitTimeObservations).values({
      visitId: points[0].id,
      kind: 'presence',
      localDate: '2026-12-09',
      localTime: '10:11:12.123456',
      timeZone: 'Asia/Tokyo',
      confidence: 'estimated',
      evidenceId: sourceEvidence.id,
    });
    const [historical] = await source
      .insert(routeVersions)
      .values({
        tripId: trip.id,
        legId: leg.id,
        versionNumber: 2,
        confidence: 'unknown',
        geometry: sql`ST_GeomFromText('MULTILINESTRING((0 0,1 1),(2 2,3 3))', 4326)`,
      })
      .returning();
    await source.insert(evidenceLinks).values({
      evidenceId: sourceEvidence.id,
      routeVersionId: historical.id,
      fieldName: 'geometry',
      confidence: 'unknown',
    });
    await source
      .update(legs)
      .set({
        departureTimePrecision: 'range',
        departureRangeStart: '2026-12-09 10:00:00',
        departureRangeEnd: '2026-12-09 10:30:00',
        departureTimeZone: 'Asia/Tokyo',
        departureTimeConfidence: 'estimated',
      })
      .where(eq(legs.id, leg.id));
    const [parentDay] = await source
      .insert(tripDays)
      .values({ tripId: parent.id, position: 0 })
      .returning();
    await source.insert(visits).values({
      tripId: parent.id,
      tripDayId: parentDay.id,
      placeId: place.id,
      position: 0,
    });
    const cross = await connectTrips(source, {
      fromTripId: trip.id,
      fromDayId: day.id,
      toTripId: parent.id,
      toDayId: parentDay.id,
    });
    expect(cross.status).toBe('connected');
    const archived = await setDayArchivedWithRevision(source, {
      tripId: trip.id,
      dayId: day.id,
      revision: day.revision,
      isArchived: true,
    });
    expect(archived.status).toBe('updated');

    const archive = await exportArchive(source);
    expect(JSON.parse(archive.tables.day_restore_legs)).toEqual([
      { day_id: day.id, leg_id: leg.id },
    ]);
    expect(JSON.parse(archive.tables.route_versions)).toHaveLength(2);
    expect(JSON.parse(archive.tables.place_external_refs)).toHaveLength(1);
    expect(JSON.parse(archive.tables.visit_time_observations)).toHaveLength(1);
    expect(Object.keys(archive.tables)).not.toContain('app_settings');
    expect(archive.tables.evidence).toContain('9007199254740993');

    // Byte accounting must match the pre-existing canonical JSONB text exactly,
    // including multibyte names, escaped strings, empty tables and EWKB.
    await source.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
      await tx.execute(sql`SET LOCAL DateStyle = 'ISO, YMD'`);
      for (const table of [
        'evidence',
        'route_versions',
        'day_restore_legs',
        'media_assets',
      ] as const) {
        const data = archive.tables[table];
        const bytes = Buffer.byteLength(data, 'utf8');
        expect((await snapshotArchiveTable(tx, table, bytes)).data).toBe(data);
        await expect(snapshotArchiveTable(tx, table, bytes - 1)).rejects.toThrow('64 MiB');
      }
      await expect(snapshotArchiveTable(tx, 'route_versions', 32)).rejects.toThrow('64 MiB');
      const [legacy] = await tx.execute(sql`
        SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id)::text AS data FROM evidence t
      `);
      expect(legacy.data).toBe(archive.tables.evidence);
      const [legacyRoutes] = await tx.execute(sql`
        SELECT jsonb_agg(
          to_jsonb(t) || jsonb_build_object('geometry', encode(ST_AsEWKB(t.geometry, 'NDR'), 'hex'))
          ORDER BY t.id
        )::text AS data FROM route_versions t
      `);
      expect(legacyRoutes.data).toBe(archive.tables.route_versions);
      const [legacyRestore] = await tx.execute(sql`
        SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.day_id, t.leg_id), '[]'::jsonb)::text AS data
        FROM day_restore_legs t
      `);
      expect(legacyRestore.data).toBe(archive.tables.day_restore_legs);
    });

    // A checksum is integrity, not authorization: a correctly rehashed malicious
    // foreign key must still fail atomically, including rows inserted earlier.
    const invalid = structuredClone(archive);
    const rows = JSON.parse(invalid.tables.legs);
    const selectedLeg = rows.find((row: { id: string }) => row.id === leg.id);
    selectedLeg.selected_route_version_id = randomUUID();
    invalid.tables.legs = JSON.stringify(rows);
    invalid.manifest.tables.find((entry) => entry.name === 'legs')!.sha256 = digest(
      invalid.tables.legs,
    );
    await expect(restoreArchive(target, invalid)).rejects.toThrow();
    expect(await target.select().from(trips)).toHaveLength(0);

    const invalidColumn = structuredClone(archive);
    const badEvidence = JSON.parse(invalidColumn.tables.evidence);
    badEvidence[0].extra_field = 'synthetic';
    invalidColumn.tables.evidence = JSON.stringify(badEvidence);
    invalidColumn.manifest.tables.find((entry) => entry.name === 'evidence')!.sha256 = digest(
      invalidColumn.tables.evidence,
    );
    await expect(restoreArchive(target, invalidColumn)).rejects.toThrow('columns');
    expect(await target.select().from(trips)).toHaveLength(0);
    await target.execute(sql`INSERT INTO app_settings (key, value) VALUES ('test', 'true')`);
    await expect(restoreArchive(target, archive)).rejects.toThrow('app_settings');
    await target.execute(sql`DELETE FROM app_settings WHERE key = 'test'`);

    await restoreArchive(target, archive);
    const restored = await exportArchive(target);
    expect(restored.tables).toEqual(archive.tables);
    expect(restored.manifest.tables).toEqual(archive.manifest.tables);
    await expect(restoreArchive(target, archive)).rejects.toThrow('not empty');
    // Restored archive must be operational, not merely byte-identical.
    const [restoredDay] = await target.select().from(tripDays).where(eq(tripDays.id, day.id));
    expect(restoredDay.isArchived).toBe(true);
    const reopened = await setDayArchivedWithRevision(target, {
      tripId: trip.id,
      dayId: day.id,
      revision: restoredDay.revision,
      isArchived: false,
    });
    expect(reopened.status).toBe('updated');
    const [recovered] = await target.select().from(legs).where(eq(legs.id, leg.id));
    expect(recovered.isCurrent).toBe(true);
    expect(recovered.selectedRouteVersionId).toBe(route.id);
    const allLegs = await target.select().from(legs);
    expect(allLegs.filter((item) => item.isCurrent)).toHaveLength(1);

    await source.execute(sql`INSERT INTO media_assets (filename) VALUES ('synthetic.jpg')`);
    await expect(exportArchive(source)).rejects.toThrow('media files');
  }, 60000);
});
