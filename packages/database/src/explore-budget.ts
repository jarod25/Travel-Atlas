/**
 * Interactive exact collections are materialized by the driver, API serializer
 * and browser. These conservative limits do not apply to the streaming export.
 * They bound work, not total process RSS.
 */
export const exactMapLimits = {
  visits: 20000,
  routes: 10000,
  coordinates: 250000,
  nameBytes: 4 * 1024 * 1024,
} as const;

/** Bounds for the display-only overview. The vector tile endpoint stays available. */
export const overviewRouteLimits = { routes: 10000, coordinates: 250000 } as const;

export class ExploreBudgetError extends Error {
  constructor() {
    super('Exact map is too large. Select a smaller trip or download the original GeoJSON export.');
  }
}

export function assertExactMapBudget(
  visits: number,
  routes: number,
  coordinates: number,
  nameBytes: number,
) {
  if (
    visits > exactMapLimits.visits ||
    routes > exactMapLimits.routes ||
    coordinates > exactMapLimits.coordinates ||
    nameBytes > exactMapLimits.nameBytes
  ) {
    throw new ExploreBudgetError();
  }
}
