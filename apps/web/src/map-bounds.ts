import type { Feature, FeatureCollection } from './api';

export type MapBounds = [[number, number], [number, number]];
type Extent = [number, number, number, number];
const supported = /^(Point|MultiPoint|LineString|MultiLineString|Polygon|MultiPolygon)$/;

function emptyExtent(): Extent {
  return [Infinity, Infinity, -Infinity, -Infinity];
}

function scan(value: unknown, extent: Extent): void {
  if (!Array.isArray(value)) return;
  const longitude = value[0];
  const latitude = value[1];
  if (typeof longitude !== 'number' || typeof latitude !== 'number') {
    for (let index = 0; index < value.length; index++) scan(value[index], extent);
    return;
  }
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return;
  if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) return;
  extent[0] = Math.min(extent[0], longitude);
  extent[1] = Math.min(extent[1], latitude);
  extent[2] = Math.max(extent[2], longitude);
  extent[3] = Math.max(extent[3], latitude);
}

function calculate(data: FeatureCollection, cache?: WeakMap<Feature['geometry'], Extent>) {
  const extent = emptyExtent();
  for (const feature of data.features) {
    const geometry = feature.geometry;
    if (!supported.test(geometry.type)) continue;
    if (!cache || geometry.type === 'Point') {
      scan(geometry.coordinates, extent);
      continue;
    }
    let bounds = cache.get(geometry);
    if (!bounds) {
      bounds = emptyExtent();
      scan(geometry.coordinates, bounds);
      cache.set(geometry, bounds);
    }
    extent[0] = Math.min(extent[0], bounds[0]);
    extent[1] = Math.min(extent[1], bounds[1]);
    extent[2] = Math.max(extent[2], bounds[2]);
    extent[3] = Math.max(extent[3], bounds[3]);
  }
  return extent[0] === Infinity
    ? null
    : ([
        [extent[0], extent[1]],
        [extent[2], extent[3]],
      ] satisfies MapBounds);
}

export function geographicBounds(data: FeatureCollection): MapBounds | null {
  return calculate(data);
}

/** For immutable geometry objects; a replacement geometry gets a fresh extent. */
export function createGeographicBoundsCalculator() {
  const cache = new WeakMap<Feature['geometry'], Extent>();
  return (data: FeatureCollection) => calculate(data, cache);
}
