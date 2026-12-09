import type { Trip } from './api';

type TreeNode = Pick<Trip, 'id' | 'parentTripId'>;

/** Preserve sibling order and the existing orphan fallback without recursive scans. */
export function orderTrips<T extends TreeNode>(trips: readonly T[]) {
  const children = new Map<string | null, T[]>();
  for (const trip of trips) {
    const siblings = children.get(trip.parentTripId);
    if (siblings) siblings.push(trip);
    else children.set(trip.parentTripId, [trip]);
  }
  const ordered: Array<{ trip: T; depth: number }> = [];
  const visited = new Set<string>();
  const stack: Array<{ trip: T; depth: number }> = [];

  function pushChildren(parent: string | null, depth: number) {
    const siblings = children.get(parent);
    if (!siblings) return;
    for (let index = siblings.length - 1; index >= 0; index--) {
      stack.push({ trip: siblings[index], depth });
    }
  }
  function visit(parent: string | null) {
    pushChildren(parent, 0);
    while (stack.length) {
      const entry = stack.pop()!;
      if (visited.has(entry.trip.id)) continue;
      visited.add(entry.trip.id);
      ordered.push(entry);
      pushChildren(entry.trip.id, entry.depth + 1);
    }
  }
  visit(null);
  for (const trip of trips) if (!visited.has(trip.id)) visit(trip.parentTripId);
  return ordered;
}

/** Match Array.find semantics if an inconsistent response contains duplicate keys. */
export function indexFirstBy<T>(items: readonly T[], key: (item: T) => string) {
  const index = new Map<string, T>();
  for (const item of items) {
    const id = key(item);
    if (!index.has(id)) index.set(id, item);
  }
  return index;
}
