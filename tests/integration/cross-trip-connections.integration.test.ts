import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createAtlasStore } from '../../packages/database/src/atlas-store';
import { connectTrips, disconnectTrips } from '../../packages/database/src/cross-trip-connection';
import { legs, routeProposals, tripDays, trips, visits } from '../../packages/database/src/schema';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a disposable integration-test database.');
const client = postgres(url, { max: 2 });
const db = drizzle(client);
const store = createAtlasStore(url);
const tripIds: string[] = [];
beforeAll(async () => {
  await migrate(db, { migrationsFolder: 'packages/database/drizzle' });
});
afterAll(async () => {
  if (tripIds.length) {
    await db.delete(routeProposals).where(inArray(routeProposals.tripId, tripIds));
    await db.delete(legs).where(inArray(legs.tripId, tripIds));
    for (const id of tripIds.reverse()) await db.delete(trips).where(eq(trips.id, id));
  }
  await store.close();
  await client.end();
});
describe('Cross-trip boundary connections', () => {
  it('scopes timeline reads to the requested day while preserving inbound and outbound edges', async () => {
    const [parent] = await db
      .insert(trips)
      .values({ title: 'Synthetic scoped parent' })
      .returning();
    const [child] = await db
      .insert(trips)
      .values({ title: 'Synthetic scoped child', parentTripId: parent.id })
      .returning();
    tripIds.push(parent.id, child.id);
    const days = await db
      .insert(tripDays)
      .values(Array.from({ length: 32 }, (_, position) => ({ tripId: child.id, position })))
      .returning();
    const ordered = await db
      .insert(visits)
      .values(
        days.flatMap((day) =>
          [0, 1, 2].map((position) => ({ tripId: child.id, tripDayId: day.id, position })),
        ),
      )
      .returning();
    await db.insert(legs).values(
      days.flatMap((_, index) =>
        [0, 1].map((offset) => ({
          tripId: child.id,
          fromVisitId: ordered[index * 3 + offset].id,
          toVisitId: ordered[index * 3 + offset + 1].id,
        })),
      ),
    );
    const [externalDay] = await db
      .insert(tripDays)
      .values({ tripId: parent.id, position: 0 })
      .returning();
    const [external] = await db
      .insert(visits)
      .values({ tripId: parent.id, tripDayId: externalDay.id, position: 0 })
      .returning();
    const [inbound, outbound] = await db
      .insert(legs)
      .values([
        { tripId: parent.id, fromVisitId: external.id, toVisitId: ordered[0].id },
        { tripId: child.id, fromVisitId: ordered[2].id, toVisitId: ordered[3].id },
      ])
      .returning();
    const first = (await store.getTimeline(child.id, days[0].id)) as {
      visits: { id: string }[];
      legs: { id: string }[];
      crossDayLegs: { id: string }[];
    };
    expect(first.visits.map((visit) => visit.id)).toEqual(ordered.slice(0, 3).map((v) => v.id));
    expect(first.legs).toHaveLength(2);
    expect(first.crossDayLegs.map((leg) => leg.id).sort()).toEqual(
      [inbound.id, outbound.id].sort(),
    );
    const unrelated = (await store.getTimeline(child.id, days[31].id)) as typeof first;
    expect(unrelated.legs).toHaveLength(2);
    expect(unrelated.crossDayLegs).toHaveLength(0);
    expect(await store.getTimeline(parent.id, days[0].id)).toBeNull();
  });

  it('records, reconnects and archives an explicit Leg within one trip family', async () => {
    const [parent] = await db.insert(trips).values({ title: 'Synthetic Japan trip' }).returning();
    const [child] = await db
      .insert(trips)
      .values({ title: 'Synthetic weekend', parentTripId: parent.id })
      .returning();
    const [unrelated] = await db
      .insert(trips)
      .values({ title: 'Synthetic unrelated trip' })
      .returning();
    tripIds.push(parent.id, child.id, unrelated.id);
    const sourceDay = (await store.createDay(parent.id, '2026-11-01')) as { id: string };
    const destinationDay = (await store.createDay(child.id, '2026-11-02')) as { id: string };
    const unrelatedDay = (await store.createDay(unrelated.id, '2026-11-03')) as { id: string };
    const start = await store.addVisit(parent.id, sourceDay.id, null);
    const end = await store.addVisit(child.id, destinationDay.id, null);
    await store.addVisit(unrelated.id, unrelatedDay.id, null);
    expect(start).toBeDefined();
    expect(end).toBeDefined();
    const forbidden = await connectTrips(db, {
      fromTripId: parent.id,
      fromDayId: sourceDay.id,
      toTripId: unrelated.id,
      toDayId: unrelatedDay.id,
    });
    expect(forbidden.status).toBe('invalid');
    const result = await connectTrips(db, {
      fromTripId: parent.id,
      fromDayId: sourceDay.id,
      toTripId: child.id,
      toDayId: destinationDay.id,
    });
    expect(result.status).toBe('connected');
    if (result.status !== 'connected') throw new Error('Cross-trip Leg was not created');
    expect(result.created).toBe(true);
    expect(result.leg.tripId).toBe(parent.id);
    expect(result.leg.transportMode).toBeNull();
    const inbound = (await store.getTimeline(child.id, destinationDay.id)) as {
      crossDayLegs: Array<{ id: string }>;
    };
    expect(inbound.crossDayLegs.some((leg) => leg.id === result.leg.id)).toBe(true);
    const conflict = await disconnectTrips(db, result.leg.id, 999);
    expect(conflict.status).toBe('conflict');
    const removed = await disconnectTrips(db, result.leg.id, result.leg.revision);
    expect(removed.status).toBe('disconnected');
    const again = await connectTrips(db, {
      fromTripId: parent.id,
      fromDayId: sourceDay.id,
      toTripId: child.id,
      toDayId: destinationDay.id,
    });
    expect(again.status).toBe('connected');
    if (again.status !== 'connected') throw new Error('Cross-trip Leg was not restored');
    expect(again.created).toBe(false);
    expect(again.leg.id).toBe(result.leg.id);
    const archived = await store.archiveDay(child.id, destinationDay.id, 1, true);
    expect(archived.status).toBe('updated');
    const [edge] = await db.select().from(legs).where(eq(legs.id, result.leg.id));
    expect(edge.isCurrent).toBe(false);
  });
  it('preserves intra-trip draft Legs when a parent Trip is archived and restored', async () => {
    const [parent] = await db
      .insert(trips)
      .values({ title: 'Synthetic archive parent' })
      .returning();
    const [child] = await db
      .insert(trips)
      .values({ title: 'Synthetic archive child', parentTripId: parent.id })
      .returning();
    tripIds.push(parent.id, child.id);
    const day = (await store.createDay(child.id, '2026-11-03')) as { id: string };
    await store.addVisit(child.id, day.id, null);
    await store.addVisit(child.id, day.id, null);
    const before = await db.select().from(legs).where(eq(legs.tripId, child.id));
    expect(before).toHaveLength(1);
    expect(before[0].isCurrent).toBe(true);
    const [proposal] = await db
      .insert(routeProposals)
      .values({
        tripId: child.id,
        legId: before[0].id,
        fromVisitId: before[0].fromVisitId,
        toVisitId: before[0].toVisitId,
      })
      .returning();
    const archived = await store.editTrip(parent.id, 1, { isArchived: true });
    expect(archived.status).toBe('updated');
    expect(await store.createDay(child.id, null)).toBeNull();
    expect(await store.createTrip('Synthetic forbidden grandchild', child.id)).toBeNull();
    await expect(store.addVisit(child.id, day.id, null)).rejects.toThrow('Trip is archived');
    expect((await store.editDay(child.id, day.id, 1, '2026-11-04')).status).toBe('archived');
    expect((await store.archiveDay(child.id, day.id, 1, true)).status).toBe('archived');
    expect(
      (await store.updateLeg(before[0].id, before[0].revision, { transportMode: 'train' })).status,
    ).toBe('not_found');
    const [invalidated] = await db
      .select()
      .from(routeProposals)
      .where(eq(routeProposals.id, proposal.id));
    expect(invalidated.status).toBe('invalidated');
    const hidden = await db.select().from(legs).where(eq(legs.id, before[0].id));
    expect(hidden[0].isCurrent).toBe(true);
    const restored = await store.editTrip(parent.id, 2, { isArchived: false });
    expect(restored.status).toBe('updated');
    const after = await db.select().from(legs).where(eq(legs.id, before[0].id));
    expect(after[0].isCurrent).toBe(true);
    expect(after[0].id).toBe(before[0].id);
    expect(
      (await store.updateLeg(before[0].id, before[0].revision, { transportMode: 'train' })).status,
    ).toBe('updated');
  });
});
