import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import postgres from 'postgres';
import { mvtLayerProperties } from '../helpers/mvt-inspect.ts';

const url = process.env.DATABASE_URL;
if (
  process.env.ATLAS_BENCH_DISPOSABLE !== '1' ||
  !url ||
  new URL(url).pathname !== '/atlas_benchmark' ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)
) {
  throw new Error('Require a disposable local atlas_benchmark database');
}
const tiers = process.argv.slice(2).map(Number);
if (
  !tiers.length ||
  tiers.some(
    (n, i) => !Number.isSafeInteger(n) || n < 1 || n > 1000000 || (i > 0 && n <= tiers[i - 1]),
  )
) {
  throw new Error('Provide increasing visit counts, 1–1000000');
}
const sql = postgres(url, { max: 1 });

async function seed(from, to) {
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO trips (id, title)
      SELECT md5('points-trip-' || i)::uuid, 'Synthetic points trip ' || i
      FROM generate_series(${Math.floor((from - 1) / 1000)}::int, ${Math.floor((to - 1) / 1000)}::int) i
      ON CONFLICT (id) DO NOTHING
    `;
    await tx`
      INSERT INTO trip_days (id, trip_id, local_date, position)
      SELECT md5('points-day-' || i)::uuid, md5('points-trip-' || i)::uuid,
        DATE '2026-01-01' + (i % 365), 0
      FROM generate_series(${Math.floor((from - 1) / 1000)}::int, ${Math.floor((to - 1) / 1000)}::int) i
      ON CONFLICT (id) DO NOTHING
    `;
    await tx`
      INSERT INTO places (id, name, location, location_confidence)
      SELECT md5('points-place-' || i)::uuid, 'Synthetic place ' || i,
        ST_SetSRID(ST_MakePoint(
          ((i::bigint * 104729) % 3600000) / 10000.0 - 180,
          ((i::bigint * 130363) % 1800000) / 10000.0 - 90
        ), 4326), 'estimated'
      FROM generate_series(${from}::int, ${to}::int) i
    `;
    await tx`
      INSERT INTO visits (id, trip_id, trip_day_id, place_id, position)
      SELECT md5('points-visit-' || i)::uuid, md5('points-trip-' || ((i - 1) / 1000))::uuid,
        md5('points-day-' || ((i - 1) / 1000))::uuid, md5('points-place-' || i)::uuid,
        (i - 1) % 1000
      FROM generate_series(${from}::int, ${to}::int) i
    `;
  });
  await sql`ANALYZE`;
}

async function nextMessage(child) {
  const [message] = await once(child, 'message', { signal: AbortSignal.timeout(60000) });
  return message;
}

async function metrics(child) {
  const next = nextMessage(child);
  child.send('metrics');
  return next;
}

async function request(address, path, allowBusy, expectedStatus = 200) {
  const start = performance.now();
  const response = await fetch(address + path, { signal: AbortSignal.timeout(120000) });
  if (allowBusy && response.status === 503) {
    assert.ok(response.headers.get('retry-after'), 'Busy response must provide Retry-After');
  } else {
    assert.equal(response.status, expectedStatus, path);
  }
  let bytes = 0;
  for await (const chunk of response.body) bytes += chunk.byteLength;
  return { status: response.status, ms: performance.now() - start, bytes };
}

async function isolated(count, mode, concurrency) {
  const child = fork('tests/benchmarks/workload-server.mjs', [], { stdio: 'inherit' });
  try {
    const ready = await nextMessage(child);
    assert.equal(ready.type, 'ready');
    const path =
      mode === 'stream'
        ? '/api/v1/explore/export.geojson'
        : '/api/v1/explore/geojson' + (mode === 'overview' ? '?overview=true' : '');
    const start = performance.now();
    // Exact refusals are bounded by the first 20,001 eligible visits, not the total corpus.
    const expectedStatus = mode === 'exact' && count > 20000 ? 413 : 200;
    const responses = await Promise.all(
      Array.from({ length: concurrency }, () =>
        request(ready.address, path, concurrency > 1, expectedStatus),
      ),
    );
    const wallMs = performance.now() - start;
    const accepted = responses.filter((response) => response.status === 200).length;
    if (expectedStatus === 200) assert.ok(accepted > 0, 'All overview requests were refused');
    const after = await metrics(child);
    console.log(
      JSON.stringify({
        count,
        mode,
        concurrency,
        accepted,
        busy: responses.filter((response) => response.status === 503).length,
        refused: responses.filter((response) => response.status === 413).length,
        wallMs,
        responses,
        startupRssMiB: ready.rssMiB,
        peakRssMiB: after.peakRssMiB,
        cpuMs: after.cpuMs - ready.cpuMs,
      }),
    );
    if (mode === 'overview' && concurrency === 1) {
      const response = await fetch(ready.address + path);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.ok(result.features.length <= 2592, 'World grid exceeds cell bound');
      const total = result.features.reduce((sum, feature) => {
        if (feature.properties.kind === 'visit') return sum + 1;
        assert.equal(feature.properties.kind, 'cluster');
        return sum + Number(feature.properties.pointCount);
      }, 0);
      assert.equal(total, count);
      console.log(JSON.stringify({ count, clustersAndSingletons: result.features.length, total }));
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      if (child.connected) child.send('stop');
      else child.kill('SIGTERM');
      await stopped;
    }
  }
}

async function measureVisitTile(count, hotSpot = false) {
  const child = fork('tests/benchmarks/workload-server.mjs', [], { stdio: 'inherit' });
  try {
    const ready = await nextMessage(child);
    assert.equal(ready.type, 'ready');
    const z = 6;
    const x = 32;
    const y = 31;
    const [expected] = await sql`
      WITH bounds AS (SELECT ST_Transform(ST_TileEnvelope(${z},${x},${y}),4326) AS area)
      SELECT count(*) AS visits
      FROM visits v JOIN places p ON p.id = v.place_id CROSS JOIN bounds
      WHERE p.location && area
        AND ST_X(p.location) >= ST_XMin(area) AND ST_X(p.location) < ST_XMax(area)
        AND ST_Y(p.location) >= ST_YMin(area) AND ST_Y(p.location) < ST_YMax(area)
    `;
    const start = performance.now();
    const response = await fetch(
      ready.address + '/api/v1/explore/routes/tiles/6/32/31?includeVisits=true',
      { signal: AbortSignal.timeout(30000) },
    );
    assert.equal(response.status, 200);
    const data = new Uint8Array(await response.arrayBuffer());
    const ms = performance.now() - start;
    const after = await metrics(child);
    const features = mvtLayerProperties(data, 'visits');
    const total = features.reduce((sum, item) => sum + Number(item.pointCount), 0);
    assert.ok(features.length <= 64);
    assert.equal(total, Number(expected.visits));
    if (hotSpot) assert.ok(total >= 300000);
    console.log(
      JSON.stringify({
        mode: hotSpot ? 'visit-tile-hotspot' : 'visit-tile',
        count,
        representedVisits: total,
        features: features.length,
        bytes: data.byteLength,
        ms,
        peakRssMiB: after.peakRssMiB,
        cpuMs: after.cpuMs - ready.cpuMs,
      }),
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      if (child.connected) child.send('stop');
      else child.kill('SIGTERM');
      await stopped;
    }
  }
}

async function seedHotSpot() {
  // 300k repeated visits in one place on one tile; same geographic point,
  // separate Visit identities. Do not change the existing distributed fixtures.
  await sql.begin(async (tx) => {
    await tx`INSERT INTO trips (id, title) VALUES (md5('hotspot-trip')::uuid, 'Synthetic hotspot')`;
    await tx`
      INSERT INTO trip_days (id, trip_id, local_date, position)
      VALUES (md5('hotspot-day')::uuid, md5('hotspot-trip')::uuid, DATE '2026-01-01', 0)
    `;
    await tx`
      INSERT INTO places (id, name, location, location_confidence)
      VALUES (md5('hotspot-place')::uuid, 'Synthetic hotspot',
        ST_SetSRID(ST_MakePoint(0.1, 0.1),4326), 'estimated')
    `;
    await tx`
      INSERT INTO visits (id, trip_id, trip_day_id, place_id, position)
      SELECT md5('hotspot-visit-' || i)::uuid, md5('hotspot-trip')::uuid,
        md5('hotspot-day')::uuid, md5('hotspot-place')::uuid, i
      FROM generate_series(0, 299999) i
    `;
  });
  await sql`ANALYZE`;
}

try {
  const [guard] = await sql`
    SELECT current_database() AS name,
      (SELECT count(*) FROM trips) + (SELECT count(*) FROM places) +
      (SELECT count(*) FROM app_settings) + (SELECT count(*) FROM evidence) +
      (SELECT count(*) FROM media_assets) AS existing
  `;
  assert.equal(guard.name, 'atlas_benchmark');
  assert.equal(Number(guard.existing), 0, 'Refusing nonempty benchmark database');
  let previous = 0;
  for (const count of tiers) {
    await seed(previous + 1, count);
    previous = count;
    const [fixture] = await sql`SELECT count(*) AS visits FROM visits`;
    assert.equal(Number(fixture.visits), count);
    await isolated(count, 'overview', 1);
    await measureVisitTile(count);
    // Oversized exact reads should refuse before geometry or points are materialized.
    await isolated(count, 'exact', 1);
    await isolated(count, 'stream', 1);
    if (count === tiers.at(-1)) {
      for (const concurrency of [2, 4, 8]) await isolated(count, 'overview', concurrency);
      await seedHotSpot();
      await measureVisitTile(count + 300000, true);
    }
  }
} finally {
  await sql.end();
}
