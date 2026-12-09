import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createAtlasStore } from '../../packages/database/src/atlas-store';
import { legs, tripDays, trips, visits } from '../../packages/database/src/schema';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL must point to a disposable integration-test database.');
const client = postgres(url, { max: 2 });
const db = drizzle(client);
const store = createAtlasStore(url);
const tripIds: string[] = [];

beforeAll(async () => {
  await migrate(db, { migrationsFolder: 'packages/database/drizzle' });
});
afterAll(async () => {
  for (const id of tripIds) {
    await db.delete(legs).where(eq(legs.tripId, id));
    await db.delete(trips).where(eq(trips.id, id));
  }
  await store.close();
  await client.end();
});

describe('Trip activity ordering', () => {
  it('preserves empty trips and archived activity without including archived dates', async () => {
    const [empty] = await db
      .insert(trips)
      .values({ title: 'Synthetic empty activity' })
      .returning();
    const [trip] = await db.insert(trips).values({ title: 'Synthetic mixed activity' }).returning();
    tripIds.push(empty.id, trip.id);
    await db.insert(tripDays).values({
      tripId: trip.id,
      position: 0,
      localDate: '2026-02-01',
    });
    const [archived] = await db
      .insert(tripDays)
      .values({ tripId: trip.id, position: 1, localDate: '2026-01-01', isArchived: true })
      .returning();
    await db.update(tripDays).set({ localDate: '2025-01-01' }).where(eq(tripDays.id, archived.id));
    const expected = await client`
      SELECT t.id, GREATEST(t.updated_at,
        COALESCE((SELECT MAX(updated_at) FROM trip_days WHERE trip_id = t.id), t.updated_at),
        COALESCE((SELECT MAX(updated_at) FROM visits WHERE trip_id = t.id), t.updated_at),
        COALESCE((SELECT MAX(updated_at) FROM legs WHERE trip_id = t.id), t.updated_at)
      )::text AS activity
      FROM trips t WHERE t.id IN (${empty.id}, ${trip.id})
    `;
    const rows = (await store.listTrips(true)) as Array<{
      id: string;
      computedStartDate: string | null;
      computedEndDate: string | null;
      lastActivityAt: string;
    }>;
    expect(rows.find((row) => row.id === empty.id)).toMatchObject({
      computedStartDate: null,
      computedEndDate: null,
    });
    expect(rows.find((row) => row.id === trip.id)).toMatchObject({
      computedStartDate: '2026-02-01',
      computedEndDate: '2026-02-01',
    });
    for (const row of expected) {
      const actual = rows.find((item) => item.id === row.id);
      expect(new Date(actual!.lastActivityAt).getTime()).toBe(new Date(row.activity).getTime());
    }
  });

  it('counts a Leg edit as activity on its Trip without changing the Trip revision', async () => {
    const [first] = await db.insert(trips).values({ title: 'Synthetic active trip' }).returning();
    const [second] = await db.insert(trips).values({ title: 'Synthetic other trip' }).returning();
    tripIds.push(first.id, second.id);

    const [day] = await db.insert(tripDays).values({ tripId: first.id, position: 0 }).returning();
    const [from] = await db
      .insert(visits)
      .values({ tripId: first.id, tripDayId: day.id, position: 0 })
      .returning();
    const [to] = await db
      .insert(visits)
      .values({ tripId: first.id, tripDayId: day.id, position: 1 })
      .returning();
    const [leg] = await db
      .insert(legs)
      .values({ tripId: first.id, fromVisitId: from.id, toVisitId: to.id })
      .returning();

    await db.update(legs).set({ transportMode: 'train' }).where(eq(legs.id, leg.id));
    const rows = (await store.listTrips(true)) as Array<{
      id: string;
      revision: number;
      lastActivityAt: string;
    }>;
    const own = rows.filter((row) => row.id === first.id || row.id === second.id);
    expect(own[0].id).toBe(first.id);
    expect(typeof own[0].lastActivityAt).toBe('string');
    expect(own[0].revision).toBe(1);
    expect(own[1].id).toBe(second.id);
  });
});
