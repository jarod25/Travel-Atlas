import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { descendantTripIds, visibleFeatures } from '../../apps/web/src/map-data.ts';

// Synthetic records only. The baseline reproduces the previous membership lookup.
const trips = Array.from({ length: 1000 }, (_, index) => ({
  id: `trip-${index}`,
  parentTripId: index === 0 ? null : `trip-${index - 1}`,
})).reverse();
const ids = descendantTripIds('trip-0', trips);
assert.equal(ids.length, trips.length);
const filters = { tripIds: ids };
const sizes = [10000, 100000, 500000];

function baseline(data) {
  return data.features.filter((feature) => {
    if (!['Point', 'LineString', 'MultiLineString'].includes(feature.geometry.type)) return false;
    return ids.includes(feature.properties.tripId ?? '');
  });
}

function medianMs(run) {
  for (let i = 0; i < 3; i++) run();
  const samples = Array.from({ length: 7 }, () => {
    const start = performance.now();
    run();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  return samples[3];
}

for (const size of sizes) {
  const data = {
    type: 'FeatureCollection',
    features: Array.from({ length: size }, (_, index) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [0, 0] },
      properties: { tripId: `trip-${index % 1200}`, kind: 'visit' },
    })),
  };
  const expected = baseline(data);
  const actual = visibleFeatures(data, filters).features;
  assert.equal(actual.length, expected.length);
  assert.ok(actual.every((feature, index) => feature === expected[index]));
  const previous = medianMs(() => baseline(data));
  const current = medianMs(() => visibleFeatures(data, filters));
  console.log(JSON.stringify({ size, baselineMs: previous, optimizedMs: current }));
}
