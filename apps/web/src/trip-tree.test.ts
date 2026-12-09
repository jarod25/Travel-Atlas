import { describe, expect, it } from 'vitest';
import { indexFirstBy, orderTrips } from './trip-tree';

describe('Trip hierarchy ordering', () => {
  it('preserves sibling order, depth and the orphan fallback', () => {
    const trips = [
      { id: 'child-b', parentTripId: 'root' },
      { id: 'orphan', parentTripId: 'missing' },
      { id: 'root', parentTripId: null },
      { id: 'child-a', parentTripId: 'root' },
      { id: 'grandchild', parentTripId: 'child-b' },
      { id: 'another-root', parentTripId: null },
    ];
    expect(orderTrips(trips).map(({ trip, depth }) => [trip.id, depth])).toEqual([
      ['root', 0],
      ['child-b', 1],
      ['grandchild', 2],
      ['child-a', 1],
      ['another-root', 0],
      ['orphan', 0],
    ]);
  });

  it('terminates on cycles and preserves the existing fallback order', () => {
    const trips = [
      { id: 'a', parentTripId: 'b' },
      { id: 'b', parentTripId: 'a' },
      { id: 'c', parentTripId: 'b' },
    ];
    expect(orderTrips(trips).map(({ trip, depth }) => [trip.id, depth])).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ]);
  });

  it('handles a deep hierarchy without recursion or lost references', () => {
    const trips = Array.from({ length: 10000 }, (_, index) => ({
      id: String(index),
      parentTripId: index === 0 ? null : String(index - 1),
    })).reverse();
    const ordered = orderTrips(trips);
    expect(ordered).toHaveLength(trips.length);
    expect(ordered[0]).toEqual({ trip: trips[9999], depth: 0 });
    expect(ordered[9999]).toEqual({ trip: trips[0], depth: 9999 });
    expect(ordered[9999].trip).toBe(trips[0]);
  });
});

describe('Timeline lookup index', () => {
  it('returns the same first matching Leg as a linear find', () => {
    const legs = [
      { id: 'first', toVisitId: 'a' },
      { id: 'duplicate', toVisitId: 'a' },
      { id: 'last', toVisitId: 'b' },
    ];
    const index = indexFirstBy(legs, (leg) => leg.toVisitId);
    for (const id of ['a', 'b', 'unknown']) {
      expect(index.get(id)).toBe(legs.find((leg) => leg.toVisitId === id));
    }
  });
});
