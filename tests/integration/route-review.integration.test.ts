import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { acceptRouteProposal } from '../../packages/database/src/route-review';
import {
  listRoutes,
  reviewCandidate,
  routeInput,
  saveCandidate,
  selectRouteVersion,
} from '../../packages/database/src/route-provider-repository';
import {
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
if (!url) {
  throw new Error('DATABASE_URL must point to a disposable integration-test database.');
}
const client = postgres(url, { max: 5 });
const db = drizzle(client);
const tripIds: string[] = [];
const placeIds: string[] = [];

beforeAll(async () => {
  await migrate(db, { migrationsFolder: 'packages/database/drizzle' });
});
afterAll(async () => {
  for (const id of tripIds) {
    await db.delete(routeProposals).where(eq(routeProposals.tripId, id));
    await db.update(legs).set({ selectedRouteVersionId: null }).where(eq(legs.tripId, id));
    const versions = await db
      .select({ id: routeVersions.id })
      .from(routeVersions)
      .where(eq(routeVersions.tripId, id));
    for (const version of versions) {
      await db.delete(routeWaypoints).where(eq(routeWaypoints.routeVersionId, version.id));
    }
    await db.delete(routeVersions).where(eq(routeVersions.tripId, id));
    await db.delete(legs).where(eq(legs.tripId, id));
    await db.delete(trips).where(eq(trips.id, id));
  }
  for (const id of placeIds) await db.delete(places).where(eq(places.id, id));
  await client.end();
});

async function fixture() {
  const [trip] = await db.insert(trips).values({ title: 'Synthetic route review' }).returning();
  tripIds.push(trip.id);
  const [day] = await db.insert(tripDays).values({ tripId: trip.id, position: 0 }).returning();
  const points = await db
    .insert(visits)
    .values([
      { tripId: trip.id, tripDayId: day.id, position: 0 },
      { tripId: trip.id, tripDayId: day.id, position: 1 },
    ])
    .returning();
  const [leg] = await db
    .insert(legs)
    .values({
      tripId: trip.id,
      fromVisitId: points[0].id,
      toVisitId: points[1].id,
      transportMode: 'train',
    })
    .returning();
  return { trip, leg, points };
}

const line = {
  type: 'LineString',
  coordinates: [
    [0, 0],
    [0, 1],
  ],
};
async function proposalFor(
  f: Awaited<ReturnType<typeof fixture>>,
  overrides: Record<string, unknown> = {},
) {
  const [candidate] = await db
    .insert(routeProposals)
    .values({
      tripId: f.trip.id,
      legId: f.leg.id,
      fromVisitId: f.points[0].id,
      toVisitId: f.points[1].id,
      transportMode: 'train',
      provider: 'synthetic',
      parameters: { profile: 'tgv' },
      geometry: sql`ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(line)}),4326)`,
      ...overrides,
    })
    .returning();
  return candidate;
}

describe('Transactional route proposal review', () => {
  it('accepts once, versions geometry and keeps actual-travel certainty unknown', async () => {
    const f = await fixture();
    const candidate = await proposalFor(f);
    const first = await acceptRouteProposal(db, { legId: f.leg.id, proposalId: candidate.id });
    expect(first.status).toBe('accepted');
    if (first.status !== 'accepted') throw new Error('Unexpected invalidation');
    expect(first.alreadyAccepted).toBe(false);
    const second = await acceptRouteProposal(db, { legId: f.leg.id, proposalId: candidate.id });
    expect(second).toEqual({
      status: 'accepted',
      versionId: first.versionId,
      alreadyAccepted: true,
    });
    const versions = await db.select().from(routeVersions).where(eq(routeVersions.legId, f.leg.id));
    expect(versions).toHaveLength(1);
    expect(versions[0].confidence).toBe('estimated');
    expect(versions[0].distanceMeters).toBeGreaterThan(0);
    const [leg] = await db.select().from(legs).where(eq(legs.id, f.leg.id));
    expect(leg.selectedRouteVersionId).toBe(first.versionId);
    expect(leg.geometryConfidence).toBe('unknown');
    const [proposal] = await db
      .select()
      .from(routeProposals)
      .where(eq(routeProposals.id, candidate.id));
    expect(proposal.status).toBe('accepted');
    expect(proposal.acceptedRouteVersionId).toBe(first.versionId);
  });

  it('invalidates a stale transport snapshot and creates no version', async () => {
    const f = await fixture();
    const candidate = await proposalFor(f);
    await db.update(legs).set({ transportMode: 'bus' }).where(eq(legs.id, f.leg.id));
    const result = await acceptRouteProposal(db, { legId: f.leg.id, proposalId: candidate.id });
    expect(result).toEqual({ status: 'invalidated' });
    const [proposal] = await db
      .select()
      .from(routeProposals)
      .where(eq(routeProposals.id, candidate.id));
    expect(proposal.status).toBe('invalidated');
    expect(proposal.reviewedAt).not.toBeNull();
    expect(
      await db.select().from(routeVersions).where(eq(routeVersions.legId, f.leg.id)),
    ).toHaveLength(0);
  });

  it('rolls back if geometry is missing', async () => {
    const f = await fixture();
    const candidate = await proposalFor(f, { geometry: null });
    await expect(
      acceptRouteProposal(db, {
        legId: f.leg.id,
        proposalId: candidate.id,
      }),
    ).rejects.toThrow('without route geometry');
    const [proposal] = await db
      .select()
      .from(routeProposals)
      .where(eq(routeProposals.id, candidate.id));
    expect(proposal.status).toBe('pending');
    expect(
      await db.select().from(routeVersions).where(eq(routeVersions.legId, f.leg.id)),
    ).toHaveLength(0);
  });

  it('serializes two concurrent accepts of the same proposal', async () => {
    const f = await fixture();
    const candidate = await proposalFor(f);
    const results = await Promise.all([
      acceptRouteProposal(db, { legId: f.leg.id, proposalId: candidate.id }),
      acceptRouteProposal(db, { legId: f.leg.id, proposalId: candidate.id }),
    ]);
    expect(results.every((result) => result.status === 'accepted')).toBe(true);
    expect(
      await db.select().from(routeVersions).where(eq(routeVersions.legId, f.leg.id)),
    ).toHaveLength(1);
  });

  it('rejects an unrelated leg and leaves proposal unchanged', async () => {
    const a = await fixture();
    const b = await fixture();
    const candidate = await proposalFor(a);
    await expect(
      acceptRouteProposal(db, {
        legId: b.leg.id,
        proposalId: candidate.id,
      }),
    ).rejects.toThrow('Proposal not found');
    const [saved] = await db
      .select()
      .from(routeProposals)
      .where(eq(routeProposals.id, candidate.id));
    expect(saved.status).toBe('pending');
  });
});

describe('Provider candidates', () => {
  async function providerFixture() {
    const f = await fixture();
    const endpoints = await db
      .insert(places)
      .values([
        { name: 'Synthetic start', location: [0, 0] },
        { name: 'Synthetic end', location: [0, 1] },
      ])
      .returning();
    placeIds.push(...endpoints.map((place) => place.id));
    await db.update(visits).set({ placeId: endpoints[0].id }).where(eq(visits.id, f.points[0].id));
    await db.update(visits).set({ placeId: endpoints[1].id }).where(eq(visits.id, f.points[1].id));
    const input = await routeInput(db, f.leg.id);
    if (!input) throw new Error('Expected saved endpoints');
    return { ...f, input, endpoints };
  }

  const candidate = {
    provider: 'synthetic',
    profile: 'tgv_all',
    geometry: {
      type: 'LineString' as const,
      coordinates: [
        [0, 0],
        [0.2, 0.5],
        [0, 1],
      ] as [number, number][],
    },
  };

  it('persists an idempotent pending proposal and accepts it into a single version', async () => {
    const f = await providerFixture();
    const first = await saveCandidate(db, f.input, candidate);
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('Expected proposal');
    expect(await saveCandidate(db, f.input, candidate)).toEqual(first);
    const pending = await listRoutes(db, f.leg.id);
    expect(pending?.proposals).toHaveLength(1);
    expect(pending?.versions).toHaveLength(0);
    const accepted = await reviewCandidate(db, f.leg.id, first.id, 'accept');
    expect(accepted.status).toBe('ok');
    expect(await reviewCandidate(db, f.leg.id, first.id, 'accept')).toEqual(accepted);
    const routes = await listRoutes(db, f.leg.id);
    expect(routes?.versions).toHaveLength(1);
    expect(routes?.versions[0].confidence).toBe('estimated');
    expect(routes?.selectedVersionId).toBe(routes?.versions[0].id);
    expect(routes?.proposals[0].acceptedRouteVersionId).toBe(routes?.selectedVersionId);
    const next = await saveCandidate(db, f.input, { ...candidate, waypoints: [[0.2, 0.5]] });
    expect(next.status).toBe('ok');
    const full = await listRoutes(db, f.leg.id);
    const summary = await listRoutes(db, f.leg.id, true);
    expect(summary).toEqual({
      selectedVersionId: full!.selectedVersionId,
      proposals: full!.proposals.map((proposal) =>
        proposal.status === 'pending'
          ? proposal
          : { ...proposal, geometry: null, distanceMeters: null },
      ),
      versions: full!.versions.map((version) => ({ ...version, geometry: null })),
    });
    expect(full!.versions[0].geometry).toEqual(candidate.geometry);
    expect(full!.proposals.every((proposal) => proposal.geometry !== null)).toBe(true);
    expect(summary!.proposals.find((proposal) => proposal.status === 'pending')?.geometry).toEqual(
      candidate.geometry,
    );
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(full)),
    );
  });

  it('restores a compatible historical version and rejects stale selection', async () => {
    const f = await providerFixture();
    const one = await saveCandidate(db, f.input, candidate);
    if (one.status !== 'ok') throw new Error('Expected proposal');
    const first = await reviewCandidate(db, f.leg.id, one.id, 'accept');
    if (first.status !== 'ok') throw new Error('Expected accepted version');
    const two = await saveCandidate(db, f.input, { ...candidate, waypoints: [[0.2, 0.5]] });
    if (two.status !== 'ok') throw new Error('Expected proposal');
    const second = await reviewCandidate(db, f.leg.id, two.id, 'accept');
    if (second.status !== 'ok') throw new Error('Expected accepted version');
    const [leg] = await db.select().from(legs).where(eq(legs.id, f.leg.id));
    expect(leg.selectedRouteVersionId).toBe(second.id);
    expect(await selectRouteVersion(db, leg.id, first.id, leg.revision - 1)).toEqual({
      status: 'conflict',
      currentRevision: leg.revision,
    });
    const pending = await saveCandidate(db, f.input, candidate);
    if (pending.status !== 'ok') throw new Error('Expected pending proposal');
    const selected = await selectRouteVersion(db, leg.id, first.id, leg.revision);
    expect(selected).toEqual({ status: 'ok', revision: leg.revision + 1 });
    const routes = await listRoutes(db, leg.id);
    expect(routes?.selectedVersionId).toBe(first.id);
    expect(routes?.versions).toHaveLength(2);
    expect(routes?.versions.every((version) => version.canSelect === true)).toBe(true);
    expect(await reviewCandidate(db, leg.id, pending.id, 'accept')).toEqual({ status: 'stale' });
    expect(routes?.proposals.find((proposal) => proposal.id === pending.id)?.status).toBe(
      'invalidated',
    );
    await db
      .update(places)
      .set({ location: [0.1, 0.1] })
      .where(eq(places.id, f.endpoints[0].id));
    expect(await selectRouteVersion(db, leg.id, second.id, leg.revision + 1)).toEqual({
      status: 'stale',
    });
    expect((await listRoutes(db, leg.id))?.selectedVersionId).toBe(first.id);
  });

  it('records intermediate waypoints with the accepted version', async () => {
    const f = await providerFixture();
    const saved = await saveCandidate(db, f.input, { ...candidate, waypoints: [[0.2, 0.5]] });
    if (saved.status !== 'ok') throw new Error('Expected proposal');
    const accepted = await reviewCandidate(db, f.leg.id, saved.id, 'accept');
    if (accepted.status !== 'ok') throw new Error('Expected accepted version');
    const stored = await db
      .select()
      .from(routeWaypoints)
      .where(eq(routeWaypoints.routeVersionId, accepted.id));
    expect(stored).toHaveLength(1);
    expect(stored[0].location).toEqual([0.2, 0.5]);
  });

  it('rejects a proposal without creating a route version', async () => {
    const f = await providerFixture();
    const result = await saveCandidate(db, f.input, candidate);
    if (result.status !== 'ok') throw new Error('Expected proposal');
    expect(await reviewCandidate(db, f.leg.id, result.id, 'reject')).toEqual(result);
    expect((await listRoutes(db, f.leg.id))?.versions).toHaveLength(0);
    expect((await listRoutes(db, f.leg.id))?.proposals[0].status).toBe('rejected');
  });

  it('refuses late provider responses and invalidates stale pending geometry', async () => {
    const f = await providerFixture();
    const saved = await saveCandidate(db, f.input, candidate);
    if (saved.status !== 'ok') throw new Error('Expected proposal');
    await db
      .update(places)
      .set({ location: [0.1, 0.1] })
      .where(eq(places.id, f.endpoints[0].id));
    expect(await saveCandidate(db, f.input, candidate)).toEqual({ status: 'stale' });
    expect(await reviewCandidate(db, f.leg.id, saved.id, 'accept')).toEqual({ status: 'stale' });
    expect((await listRoutes(db, f.leg.id))?.proposals[0].status).toBe('invalidated');
    expect((await listRoutes(db, f.leg.id))?.versions).toHaveLength(0);
  });
});
