import { lockTripHierarchy, tripActivity } from './trip-activity-guard.js';
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { legs, places, routeProposals, tripDays, trips, visits } from './schema.js';

function pairKey(fromId: string, toId: string): string {
  return fromId + ':' + toId;
}

// Callers hold the day lock and choose two disjoint position ranges so the
// immediate partial unique index never sees a transient duplicate.
async function setPositions(db: PostgresJsDatabase, positions: { id: string; position: number }[]) {
  if (!positions.length) return;
  await db.execute(sql`
    UPDATE visits AS v SET position = p.position
    FROM jsonb_to_recordset(${JSON.stringify(positions)}::jsonb) AS p(id uuid, position integer)
    WHERE v.id = p.id AND NOT v.is_archived
  `);
}

/**
 * Append a Visit and its optional draft Leg in one transaction.
 * Lock the parent day to serialize competing appends to that day's timeline.
 * Never infer a connection to a Visit on another day.
 */
export async function appendVisitToDay(
  db: PostgresJsDatabase,
  input: { tripId: string; tripDayId: string; placeId?: string | null },
) {
  return db.transaction(async (tx) => {
    await lockTripHierarchy(tx);
    const [trip] = await tx
      .select({ isArchived: trips.isArchived })
      .from(trips)
      .where(eq(trips.id, input.tripId))
      .for('share');
    if (!trip) throw new Error('Trip not found');
    if (trip.isArchived || (await tripActivity(tx, input.tripId)) === 'archived') {
      throw new Error('Trip is archived');
    }

    const [day] = await tx
      .select({ id: tripDays.id, tripId: tripDays.tripId, isArchived: tripDays.isArchived })
      .from(tripDays)
      .where(and(eq(tripDays.id, input.tripDayId), eq(tripDays.tripId, input.tripId)))
      .for('update');

    if (!day) {
      throw new Error('Trip day not found in the specified trip');
    }
    if (day.isArchived) throw new Error('Trip day is archived');

    const [previous] = await tx
      .select({ id: visits.id, position: visits.position })
      .from(visits)
      .where(
        and(
          eq(visits.tripId, input.tripId),
          eq(visits.tripDayId, day.id),
          eq(visits.isArchived, false),
        ),
      )
      .orderBy(desc(visits.position))
      .limit(1);

    if (previous) {
      const [outgoing] = await tx
        .select({ id: legs.id })
        .from(legs)
        .where(and(eq(legs.fromVisitId, previous.id), eq(legs.isCurrent, true)))
        .limit(1);
      if (outgoing) {
        throw new Error('Disconnect the current cross-day Leg before appending to this day');
      }
    }

    const [visit] = await tx
      .insert(visits)
      .values({
        tripId: day.tripId,
        tripDayId: day.id,
        placeId: input.placeId ?? null,
        position: previous ? previous.position + 1 : 0,
      })
      .returning();

    let draftLeg: typeof legs.$inferSelect | null = null;
    if (previous) {
      [draftLeg] = await tx
        .insert(legs)
        .values({
          tripId: day.tripId,
          fromVisitId: previous.id,
          toVisitId: visit.id,
        })
        .returning();
    }

    return { visit, draftLeg };
  });
}

/**
 * Reorder exactly the existing Visits of one day.
 * Historical Legs are retained (isCurrent=false). A unique previously recorded\n * directed adjacency is restored; genuinely new or ambiguous adjacency stays unknown.
 * Current cross-day connections are protected rather than silently rewritten.
 */
export async function reorderVisitsInDay(
  db: PostgresJsDatabase,
  input: { tripId: string; tripDayId: string; orderedVisitIds: readonly string[] },
) {
  return db.transaction(async (tx) => {
    await lockTripHierarchy(tx);
    const [trip] = await tx
      .select({ isArchived: trips.isArchived })
      .from(trips)
      .where(eq(trips.id, input.tripId))
      .for('share');
    if (!trip) throw new Error('Trip not found');
    if (trip.isArchived || (await tripActivity(tx, input.tripId)) === 'archived') {
      throw new Error('Trip is archived');
    }

    const [day] = await tx
      .select({ id: tripDays.id, isArchived: tripDays.isArchived })
      .from(tripDays)
      .where(and(eq(tripDays.id, input.tripDayId), eq(tripDays.tripId, input.tripId)))
      .for('update');
    if (!day) {
      throw new Error('Trip day not found in the specified trip');
    }
    if (day.isArchived) throw new Error('Trip day is archived');

    const existing = await tx
      .select({ id: visits.id, position: visits.position })
      .from(visits)
      .where(
        and(
          eq(visits.tripId, input.tripId),
          eq(visits.tripDayId, day.id),
          eq(visits.isArchived, false),
        ),
      )
      .orderBy(asc(visits.position));
    const ids = existing.map((visit) => visit.id);
    const owned = new Set(ids);
    const requested = input.orderedVisitIds;
    if (
      requested.length !== ids.length ||
      new Set(requested).size !== ids.length ||
      requested.some((id) => !owned.has(id))
    ) {
      throw new Error('Visit order must be an exact permutation of this day');
    }

    if (ids.every((id, index) => id === requested[index])) {
      return { changed: false, archivedLegCount: 0, newLegCount: 0 };
    }

    const current = await tx
      .select({
        id: legs.id,
        fromVisitId: legs.fromVisitId,
        toVisitId: legs.toVisitId,
      })
      .from(legs)
      .where(
        and(
          eq(legs.isCurrent, true),
          or(inArray(legs.fromVisitId, ids), inArray(legs.toVisitId, ids)),
        ),
      );

    if (current.some((leg) => !owned.has(leg.fromVisitId) || !owned.has(leg.toVisitId))) {
      throw new Error('Cannot reorder a day with a current cross-day connection');
    }

    // Keep the same Leg, route selection and evidence whenever its ordered endpoints survive.
    const desiredPairs = new Set(
      requested.slice(1).map((toId, index) => pairKey(requested[index], toId)),
    );
    const retainedPairs = new Set<string>();
    const retiredIds: string[] = [];
    for (const leg of current) {
      const key = pairKey(leg.fromVisitId, leg.toVisitId);
      if (desiredPairs.has(key)) {
        retainedPairs.add(key);
        continue;
      }
      retiredIds.push(leg.id);
    }
    if (retiredIds.length) {
      await tx.update(legs).set({ isCurrent: false }).where(inArray(legs.id, retiredIds));
      await tx
        .update(routeProposals)
        .set({ status: 'invalidated', reviewedAt: new Date() })
        .where(
          and(inArray(routeProposals.legId, retiredIds), eq(routeProposals.status, 'pending')),
        );
    }

    // Avoid transient unique-position conflicts while applying a permutation.
    const temporaryBase = Math.max(...existing.map((visit) => visit.position)) + 1;
    if (temporaryBase + ids.length > 2147483647) {
      throw new Error('Visit positions exceed the database integer range');
    }
    await setPositions(
      tx,
      requested.map((id, index) => ({ id, position: temporaryBase + index })),
    );
    await setPositions(
      tx,
      requested.map((id, position) => ({ id, position })),
    );

    // Reuse a historical Leg only when its directed Visit pair is unambiguous.
    // Selecting one of several historical records would silently assign possibly
    // unrelated travel data to the current journey.
    const historical = await tx
      .select({ id: legs.id, fromVisitId: legs.fromVisitId, toVisitId: legs.toVisitId })
      .from(legs)
      .where(
        and(
          eq(legs.tripId, input.tripId),
          eq(legs.isCurrent, false),
          inArray(legs.fromVisitId, ids),
          inArray(legs.toVisitId, ids),
        ),
      );
    const historicalByPair = new Map<string, string[]>();
    for (const leg of historical) {
      const key = pairKey(leg.fromVisitId, leg.toVisitId);
      historicalByPair.set(key, [...(historicalByPair.get(key) ?? []), leg.id]);
    }

    const restoredIds: string[] = [];
    const drafts: (typeof legs.$inferInsert)[] = [];
    for (let index = 1; index < requested.length; index += 1) {
      const fromVisitId = requested[index - 1];
      const toVisitId = requested[index];
      const key = pairKey(fromVisitId, toVisitId);
      if (retainedPairs.has(key)) continue;
      const candidates = historicalByPair.get(key) ?? [];
      if (candidates.length === 1) {
        // Keep the original Leg ID, recorded facts and selected RouteVersion.
        // Pending route proposals were invalidated when the Leg was retired.
        restoredIds.push(candidates[0]);
        continue;
      }
      drafts.push({ tripId: input.tripId, fromVisitId, toVisitId });
    }
    if (restoredIds.length) {
      await tx.update(legs).set({ isCurrent: true }).where(inArray(legs.id, restoredIds));
    }
    if (drafts.length) await tx.insert(legs).values(drafts);

    return { changed: true, archivedLegCount: retiredIds.length, newLegCount: drafts.length };
  });
}

/**
 * Archive one Visit without deleting its historic evidence or Leg references.
 * All affected current daily Legs are archived; surviving adjacent Visits gain
 * fresh draft connections. A current explicit cross-day link blocks the edit.
 */
export async function archiveVisitFromDay(
  db: PostgresJsDatabase,
  input: { tripId: string; tripDayId: string; visitId: string },
) {
  return db.transaction(async (tx) => {
    await lockTripHierarchy(tx);
    const [trip] = await tx
      .select({ isArchived: trips.isArchived })
      .from(trips)
      .where(eq(trips.id, input.tripId))
      .for('share');
    if (!trip) throw new Error('Trip not found');
    if (trip.isArchived || (await tripActivity(tx, input.tripId)) === 'archived') {
      throw new Error('Trip is archived');
    }

    const [day] = await tx
      .select({ id: tripDays.id, isArchived: tripDays.isArchived })
      .from(tripDays)
      .where(and(eq(tripDays.id, input.tripDayId), eq(tripDays.tripId, input.tripId)))
      .for('update');
    if (!day) {
      throw new Error('Trip day not found in the specified trip');
    }
    if (day.isArchived) throw new Error('Trip day is archived');
    const active = await tx
      .select({ id: visits.id, position: visits.position })
      .from(visits)
      .where(
        and(
          eq(visits.tripId, input.tripId),
          eq(visits.tripDayId, day.id),
          eq(visits.isArchived, false),
        ),
      )
      .orderBy(asc(visits.position));
    if (!active.some((visit) => visit.id === input.visitId)) {
      throw new Error('Visit not found in the active day');
    }
    const owned = new Set(active.map((visit) => visit.id));
    const current = await tx
      .select({
        id: legs.id,
        fromVisitId: legs.fromVisitId,
        toVisitId: legs.toVisitId,
      })
      .from(legs)
      .where(
        and(
          eq(legs.isCurrent, true),
          or(inArray(legs.fromVisitId, [...owned]), inArray(legs.toVisitId, [...owned])),
        ),
      );
    if (current.some((leg) => !owned.has(leg.fromVisitId) || !owned.has(leg.toVisitId))) {
      throw new Error('Cannot archive a Visit involved in a current cross-day connection');
    }

    const remaining = active.filter((visit) => visit.id !== input.visitId);
    const desiredPairs = new Set(
      remaining.slice(1).map((to, index) => pairKey(remaining[index].id, to.id)),
    );
    const retainedPairs = new Set<string>();
    let archivedLegCount = 0;
    for (const leg of current) {
      const key = pairKey(leg.fromVisitId, leg.toVisitId);
      if (desiredPairs.has(key)) {
        retainedPairs.add(key);
        continue;
      }
      await tx.update(legs).set({ isCurrent: false }).where(eq(legs.id, leg.id));
      await tx
        .update(routeProposals)
        .set({ status: 'invalidated', reviewedAt: new Date() })
        .where(and(eq(routeProposals.legId, leg.id), eq(routeProposals.status, 'pending')));
      archivedLegCount += 1;
    }
    await tx.update(visits).set({ isArchived: true }).where(eq(visits.id, input.visitId));
    const base = Math.max(...active.map((visit) => visit.position)) + 1;
    if (base + remaining.length > 2147483647) {
      throw new Error('Visit positions exceed the database integer range');
    }
    await setPositions(
      tx,
      remaining.map((visit, index) => ({ id: visit.id, position: base + index })),
    );
    await setPositions(
      tx,
      remaining.map((visit, position) => ({ id: visit.id, position })),
    );
    let newLegCount = 0;
    for (let index = 1; index < remaining.length; index += 1) {
      if (retainedPairs.has(pairKey(remaining[index - 1].id, remaining[index].id))) continue;
      await tx.insert(legs).values({
        tripId: input.tripId,
        fromVisitId: remaining[index - 1].id,
        toVisitId: remaining[index].id,
      });
      newLegCount += 1;
    }
    return { archivedVisitId: input.visitId, archivedLegCount, newLegCount };
  });
}

/**
 * Restore an archived Visit at its former (clamped) position.
 * Reconcile only intra-day links in one transaction. An explicit current
 * cross-day connection must be disconnected before changing the day boundary.
 */
export async function restoreVisitToDay(
  db: PostgresJsDatabase,
  input: { tripId: string; tripDayId: string; visitId: string },
) {
  return db.transaction(async (tx) => {
    await lockTripHierarchy(tx);
    const [trip] = await tx
      .select({ isArchived: trips.isArchived })
      .from(trips)
      .where(eq(trips.id, input.tripId))
      .for('share');
    if (!trip) throw new Error('Trip not found');
    if (trip.isArchived || (await tripActivity(tx, input.tripId)) === 'archived') {
      throw new Error('Trip is archived');
    }

    const [day] = await tx
      .select({ isArchived: tripDays.isArchived })
      .from(tripDays)
      .where(and(eq(tripDays.id, input.tripDayId), eq(tripDays.tripId, input.tripId)))
      .for('update');
    if (!day) throw new Error('Trip day not found');
    if (day.isArchived) throw new Error('Trip day is archived');

    const [archived] = await tx
      .select()
      .from(visits)
      .where(
        and(
          eq(visits.id, input.visitId),
          eq(visits.tripId, input.tripId),
          eq(visits.tripDayId, input.tripDayId),
          eq(visits.isArchived, true),
        ),
      )
      .for('update');
    if (!archived) throw new Error('Archived Visit not found');

    const active = await tx
      .select({ id: visits.id, position: visits.position })
      .from(visits)
      .where(and(eq(visits.tripDayId, input.tripDayId), eq(visits.isArchived, false)))
      .orderBy(asc(visits.position));
    const activeIds = active.map((visit) => visit.id);
    const current = activeIds.length
      ? await tx
          .select({ id: legs.id, fromVisitId: legs.fromVisitId, toVisitId: legs.toVisitId })
          .from(legs)
          .where(
            and(
              eq(legs.isCurrent, true),
              or(inArray(legs.fromVisitId, activeIds), inArray(legs.toVisitId, activeIds)),
            ),
          )
      : [];
    const owned = new Set(activeIds);
    if (current.some((leg) => !owned.has(leg.fromVisitId) || !owned.has(leg.toVisitId))) {
      throw new Error('Disconnect the current cross-day Leg before restoring a Visit');
    }

    const insertAt = Math.min(archived.position, active.length);
    const orderedIds = [...activeIds];
    orderedIds.splice(insertAt, 0, archived.id);
    const desired = new Set(orderedIds.slice(1).map((to, index) => pairKey(orderedIds[index], to)));
    const retained = new Set<string>();
    for (const leg of current) {
      const key = pairKey(leg.fromVisitId, leg.toVisitId);
      if (desired.has(key)) {
        retained.add(key);
      } else {
        await tx.update(legs).set({ isCurrent: false }).where(eq(legs.id, leg.id));
        await tx
          .update(routeProposals)
          .set({ status: 'invalidated', reviewedAt: new Date() })
          .where(and(eq(routeProposals.legId, leg.id), eq(routeProposals.status, 'pending')));
      }
    }

    // Temporarily move active Visits beyond the occupied positions to avoid
    // transient conflicts with the partial unique index.
    const temporaryBase = active.length
      ? Math.max(...active.map((visit) => visit.position)) + active.length + 2
      : 0;
    if (temporaryBase + active.length > 2147483647) {
      throw new Error('Visit positions exceed the database integer range');
    }
    await setPositions(
      tx,
      active.map((visit, index) => ({ id: visit.id, position: temporaryBase + index })),
    );
    // Archived Visits do not participate in the active-position unique index.
    await tx
      .update(visits)
      .set({ isArchived: false, position: insertAt, revision: archived.revision + 1 })
      .where(eq(visits.id, archived.id));
    await setPositions(
      tx,
      orderedIds
        .map((id, position) => ({ id, position }))
        .filter((item) => item.id !== archived.id),
    );

    const historical = await tx
      .select({ id: legs.id, fromVisitId: legs.fromVisitId, toVisitId: legs.toVisitId })
      .from(legs)
      .where(
        and(
          eq(legs.tripId, input.tripId),
          eq(legs.isCurrent, false),
          inArray(legs.fromVisitId, orderedIds),
          inArray(legs.toVisitId, orderedIds),
        ),
      );
    const historicalPairs = new Map<string, string[]>();
    for (const leg of historical) {
      const key = pairKey(leg.fromVisitId, leg.toVisitId);
      historicalPairs.set(key, [...(historicalPairs.get(key) ?? []), leg.id]);
    }
    for (let index = 1; index < orderedIds.length; index += 1) {
      const fromVisitId = orderedIds[index - 1];
      const toVisitId = orderedIds[index];
      const key = pairKey(fromVisitId, toVisitId);
      if (retained.has(key)) continue;
      const matches = historicalPairs.get(key) ?? [];
      if (matches.length === 1) {
        await tx.update(legs).set({ isCurrent: true }).where(eq(legs.id, matches[0]));
      } else {
        await tx.insert(legs).values({ tripId: input.tripId, fromVisitId, toVisitId });
      }
    }
    return { restoredVisitId: archived.id, position: insertAt };
  });
}

export type VisitPlaceEditResult =
  | { status: 'not_found' }
  | { status: 'place_not_found' }
  | { status: 'archived' }
  | { status: 'conflict'; currentRevision: number }
  | { status: 'updated'; visit: typeof visits.$inferSelect };

/**
 * Correct the reusable Place linked to an existing Visit without destroying
 * the Visit or any historical Leg, RouteVersion, evidence or confidence.
 * Invalidate pending route calculations whose endpoints now refer elsewhere.
 */
export async function reassignVisitPlace(
  db: PostgresJsDatabase,
  input: {
    tripId: string;
    tripDayId: string;
    visitId: string;
    expectedRevision: number;
    placeId: string | null;
  },
): Promise<VisitPlaceEditResult> {
  return db.transaction(async (tx) => {
    await lockTripHierarchy(tx);
    const [trip] = await tx
      .select({ isArchived: trips.isArchived })
      .from(trips)
      .where(eq(trips.id, input.tripId))
      .for('update');
    if (!trip) return { status: 'not_found' };

    const [day] = await tx
      .select({ isArchived: tripDays.isArchived })
      .from(tripDays)
      .where(and(eq(tripDays.id, input.tripDayId), eq(tripDays.tripId, input.tripId)))
      .for('update');
    if (!day) return { status: 'not_found' };
    if (
      trip.isArchived ||
      day.isArchived ||
      (await tripActivity(tx, input.tripId)) === 'archived'
    ) {
      return { status: 'archived' };
    }

    const [current] = await tx
      .select()
      .from(visits)
      .where(
        and(
          eq(visits.id, input.visitId),
          eq(visits.tripId, input.tripId),
          eq(visits.tripDayId, input.tripDayId),
          eq(visits.isArchived, false),
        ),
      )
      .for('update');
    if (!current) return { status: 'not_found' };
    if (current.revision !== input.expectedRevision) {
      return { status: 'conflict', currentRevision: current.revision };
    }
    if (current.placeId === input.placeId) return { status: 'updated', visit: current };

    if (input.placeId !== null) {
      const [place] = await tx
        .select({ id: places.id })
        .from(places)
        .where(eq(places.id, input.placeId));
      if (!place) return { status: 'place_not_found' };
    }

    const [visit] = await tx
      .update(visits)
      .set({ placeId: input.placeId, revision: current.revision + 1 })
      .where(eq(visits.id, current.id))
      .returning();

    const touching = await tx
      .select({ id: legs.id })
      .from(legs)
      .where(
        and(
          eq(legs.isCurrent, true),
          or(eq(legs.fromVisitId, input.visitId), eq(legs.toVisitId, input.visitId)),
        ),
      );
    const legIds = touching.map((leg) => leg.id);
    if (legIds.length > 0) {
      await tx
        .update(routeProposals)
        .set({ status: 'invalidated', reviewedAt: new Date() })
        .where(and(inArray(routeProposals.legId, legIds), eq(routeProposals.status, 'pending')));
    }
    return { status: 'updated', visit };
  });
}
