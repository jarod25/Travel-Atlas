import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  createGeographicBoundsCalculator,
  geographicBounds,
} from '../../apps/web/src/map-bounds.ts';

// Reference implementation before the optimized coordinate scan.
function baseline(data) {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  function readCoordinates(value) {
    if (!Array.isArray(value)) return;
    const pair = typeof value[0] === 'number' && typeof value[1] === 'number';
    if (!pair) {
      for (const item of value) readCoordinates(item);
      return;
    }
    const [longitude, latitude] = value;
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return;
    if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) return;
    west = Math.min(west, longitude);
    south = Math.min(south, latitude);
    east = Math.max(east, longitude);
    north = Math.max(north, latitude);
  }
  const supported = /^(Point|MultiPoint|LineString|MultiLineString|Polygon|MultiPolygon)$/;
  for (const feature of data.features) {
    if (supported.test(feature.geometry.type)) readCoordinates(feature.geometry.coordinates);
  }
  return west === Infinity
    ? null
    : [
        [west, south],
        [east, north],
      ];
}

function fixture(count, offset = 0) {
  const features = [];
  for (let i = 0; i < count; i += 100000) {
    const coordinates = Array.from({ length: Math.min(100000, count - i) }, (_, j) => {
      const k = i + j + offset;
      return [(k % 360000) / 1000 - 180, (k % 180000) / 1000 - 90];
    });
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates },
      properties: { tripId: String(i) },
    });
  }
  return { type: 'FeatureCollection', features };
}

function median(fn) {
  fn();
  fn();
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return samples.sort((a, b) => a - b)[2];
}

const mode = process.argv[2] ?? 'single';
const n = Number(process.argv[3] ?? 1000000);
if (!['single', 'batched'].includes(mode) || !Number.isSafeInteger(n) || n < 1) {
  throw new Error('Usage: map-bounds.mjs single|batched <coordinate count>');
}
if (mode === 'single') {
  const data = fixture(n);
  global.gc?.();
  const cached = createGeographicBoundsCalculator();
  const expected = baseline(data);
  assert.deepEqual(geographicBounds(data), expected);
  assert.deepEqual(cached(data), expected);
  const beforeMs = median(() => baseline(data));
  const afterMs = median(() => geographicBounds(data));
  const warmMs = median(() => cached({ ...data, features: [...data.features] }));
  console.log(
    JSON.stringify({
      n,
      beforeMs,
      afterMs,
      warmMs,
      peakMiB: process.resourceUsage().maxRSS / 1024,
    }),
  );
} else {
  const batchSize = 5000000;
  let scanned = 0;
  let oldMs = 0;
  let scanMs = 0;
  const start = performance.now();
  for (let offset = 0; offset < n; offset += batchSize) {
    const count = Math.min(batchSize, n - offset);
    const data = fixture(count, offset);
    let time = performance.now();
    const expected = baseline(data);
    oldMs += performance.now() - time;
    time = performance.now();
    const actual = geographicBounds(data);
    scanMs += performance.now() - time;
    assert.deepEqual(actual, expected);
    scanned += count;
    global.gc?.();
  }
  console.log(
    JSON.stringify({
      scanned,
      batchSize,
      oldMs,
      scanMs,
      totalMs: performance.now() - start,
      peakMiB: process.resourceUsage().maxRSS / 1024,
    }),
  );
}
