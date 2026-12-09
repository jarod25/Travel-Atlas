import type { FeatureCollection, Trip } from './api';

export const emptyFeatures: FeatureCollection = { type: 'FeatureCollection', features: [] };

export interface ExploreFilters {
  tripId?: string | null;
  tripIds?: readonly string[];
  fromDate?: string;
  toDate?: string;
  transportMode?: string;
  confidence?: 'confirmed' | 'estimated' | 'unknown' | 'all';
}

/**
 * Unknown dates are excluded only when a date filter is active. A transport
 * filter shows routes, not unrelated visits. Never synthesize line segments.
 */
export function visibleFeatures(
  data: FeatureCollection,
  filters: ExploreFilters | string | null,
): FeatureCollection {
  const options: ExploreFilters =
    typeof filters === 'object' && filters !== null ? filters : { tripId: filters };
  const tripIds = options.tripIds ? new Set(options.tripIds) : null;
  return {
    type: 'FeatureCollection',
    features: data.features.filter((feature) => {
      const { geometry, properties } = feature;
      if (
        geometry.type !== 'Point' &&
        geometry.type !== 'LineString' &&
        geometry.type !== 'MultiLineString'
      )
        return false;
      if (
        tripIds
          ? !tripIds.has(properties.tripId ?? '')
          : options.tripId && properties.tripId !== options.tripId
      )
        return false;
      if (options.fromDate || options.toDate) {
        if (!properties.localDate) return false;
        if (options.fromDate && properties.localDate < options.fromDate) return false;
        if (options.toDate && properties.localDate > options.toDate) return false;
      }
      if (
        options.transportMode &&
        (properties.kind !== 'route' || properties.transportMode !== options.transportMode)
      ) {
        return false;
      }
      if (options.confidence && options.confidence !== 'all') {
        const certainty =
          properties.kind === 'visit' ? properties.locationConfidence : properties.confidence;
        if (certainty !== options.confidence) return false;
      }
      return true;
    }),
  };
}

/** Traverse each hierarchy edge at most once, even for out-of-order or cyclic input. */
export function descendantTripIds(
  rootId: string,
  trips: readonly Pick<Trip, 'id' | 'parentTripId'>[],
): string[] {
  const children = new Map<string, string[]>();
  for (const trip of trips) {
    if (!trip.parentTripId) continue;
    const siblings = children.get(trip.parentTripId);
    if (siblings) siblings.push(trip.id);
    else children.set(trip.parentTripId, [trip.id]);
  }
  const seen = new Set([rootId]);
  const pending = [rootId];
  for (let index = 0; index < pending.length; index++) {
    for (const child of children.get(pending[index]) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      pending.push(child);
    }
  }
  return pending;
}
