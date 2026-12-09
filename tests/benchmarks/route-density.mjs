import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import postgres from 'postgres';

// The density workload intentionally avoids the full, unbounded world export.
const url = process.env.DATABASE_URL;
if (
  process.env.ATLAS_BENCH_DISPOSABLE !== '1' ||
  !url ||
  new URL(url).pathname !== '/atlas_benchmark' ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)
) {
  throw new Error('Require a disposable local atlas_benchmark database');
}
const sql = postgres(url, { max: 1 });
const pointsPerRoute = 5556;
const combined = process.argv.includes('--combined');
const combinedVisits = 1000000;
const compareRuntime = process.argv.includes('--runtime-profiles');
const lowHeapOptions = '--max-old-space-size=256 --max-semi-space-size=4';

async function seed(from, to) {
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO trips (id, title)
      SELECT md5('dense-trip-' || i)::uuid, 'Synthetic dense trip ' || i
      FROM generate_series(${from}::int, ${to}::int) i
    `;
    await tx`
      INSERT INTO trip_days (id, trip_id, local_date, position)
      SELECT md5('dense-day-' || i)::uuid, md5('dense-trip-' || i)::uuid,
        DATE '2026-01-01' + (i % 365), 0
      FROM generate_series(${from}::int, ${to}::int) i
    `;
    await tx`
      INSERT INTO places (id, name, location, location_confidence)
      SELECT md5('dense-place-' || i || '-' || p)::uuid, 'Synthetic dense point ' || p,
        ST_SetSRID(ST_MakePoint(
          ((i * 37) % 340) - 170 + p * 0.1, ((i * 53) % 160) - 80
        ), 4326), 'estimated'
      FROM generate_series(${from}::int, ${to}::int) i CROSS JOIN generate_series(0, 9) p
    `;
    await tx`
      INSERT INTO visits (id, trip_id, trip_day_id, place_id, position)
      SELECT md5('dense-visit-' || i || '-' || p)::uuid, md5('dense-trip-' || i)::uuid,
        md5('dense-day-' || i)::uuid, md5('dense-place-' || i || '-' || p)::uuid, p
      FROM generate_series(${from}::int, ${to}::int) i CROSS JOIN generate_series(0, 9) p
    `;
    await tx`
      INSERT INTO legs (id, trip_id, from_visit_id, to_visit_id, transport_mode)
      SELECT md5('dense-leg-' || i || '-' || p)::uuid, md5('dense-trip-' || i)::uuid,
        md5('dense-visit-' || i || '-' || p)::uuid,
        md5('dense-visit-' || i || '-' || (p + 1))::uuid, 'walking'
      FROM generate_series(${from}::int, ${to}::int) i CROSS JOIN generate_series(0, 8) p
    `;
    await tx`
      WITH template AS (
        SELECT ST_SetSRID(ST_MakeLine(
          ST_MakePoint(
            0.1 * p / ${pointsPerRoute - 1},
            0.005 * sin(2 * pi() * 5 * p / ${pointsPerRoute - 1})
          ) ORDER BY p
        ), 4326) AS line
        FROM generate_series(0, ${pointsPerRoute - 1}::int) p
      )
      INSERT INTO route_versions (id, trip_id, leg_id, version_number, geometry, origin, confidence)
      SELECT md5('dense-route-' || i || '-' || p)::uuid, md5('dense-trip-' || i)::uuid,
        md5('dense-leg-' || i || '-' || p)::uuid, 1,
        ST_Translate(template.line, ((i * 37) % 340) - 170 + p * 0.1, ((i * 53) % 160) - 80),
        'calculated', 'estimated'
      FROM generate_series(${from}::int, ${to}::int) i
      CROSS JOIN generate_series(0, 8) p CROSS JOIN template
    `;
    await tx`
      UPDATE legs l SET selected_route_version_id = r.id
      FROM route_versions r WHERE r.leg_id = l.id AND l.selected_route_version_id IS NULL
    `;
  });
  await sql`ANALYZE`;
}

async function seedCombinedVisits() {
  const extra = combinedVisits - 10000;
  // 990k additional independent Places and Visits, separate from dense routes.
  // Commit each batch to avoid measuring a single giant seed transaction.
  for (let from = 1; from <= extra; from += 50000) {
    const to = Math.min(extra, from + 49999);
    await sql.begin(async (tx) => {
      await tx`
        INSERT INTO trips (id, title)
        SELECT md5('combined-trip-' || i)::uuid, 'Synthetic combined trip ' || i
        FROM generate_series(${Math.floor((from - 1) / 1000)}::int, ${Math.floor((to - 1) / 1000)}::int) i
        ON CONFLICT (id) DO NOTHING
      `;
      await tx`
        INSERT INTO trip_days (id, trip_id, local_date, position)
        SELECT md5('combined-day-' || i)::uuid, md5('combined-trip-' || i)::uuid,
          DATE '2026-01-01' + (i % 365), 0
        FROM generate_series(${Math.floor((from - 1) / 1000)}::int, ${Math.floor((to - 1) / 1000)}::int) i
        ON CONFLICT (id) DO NOTHING
      `;
      await tx`
        INSERT INTO places (id, name, location, location_confidence)
        SELECT md5('combined-place-' || i)::uuid, 'Synthetic combined place ' || i,
          ST_SetSRID(ST_MakePoint(
            ((i::bigint * 104729) % 3600000) / 10000.0 - 180,
            ((i::bigint * 130363) % 1800000) / 10000.0 - 90
          ), 4326), 'estimated'
        FROM generate_series(${from}::int, ${to}::int) i
      `;
      await tx`
        INSERT INTO visits (id, trip_id, trip_day_id, place_id, position)
        SELECT md5('combined-visit-' || i)::uuid, md5('combined-trip-' || ((i - 1) / 1000))::uuid,
          md5('combined-day-' || ((i - 1) / 1000))::uuid,
          md5('combined-place-' || i)::uuid, (i - 1) % 1000
        FROM generate_series(${from}::int, ${to}::int) i
      `;
    });
  }
  await sql`ANALYZE`;
  const [fixture] = await sql`
    SELECT count(*) AS visits, pg_database_size(current_database()) AS bytes FROM visits
  `;
  assert.equal(Number(fixture.visits), combinedVisits);
  console.log(
    JSON.stringify({
      mode: 'combined-fixture',
      visits: Number(fixture.visits),
      databaseMiB: Number(fixture.bytes) / 1048576,
    }),
  );
}

async function nextMessage(child) {
  const [message] = await once(child, 'message', { signal: AbortSignal.timeout(60000) });
  return message;
}

function launchApi(profile) {
  return fork('tests/benchmarks/workload-server.mjs', [], {
    stdio: 'inherit',
    env:
      profile === 'heap256-semi4' ? { ...process.env, NODE_OPTIONS: lowHeapOptions } : process.env,
  });
}

async function measure(path, trips, mode, expectedVisits = trips * 10, profile = 'baseline') {
  const child = launchApi(profile);
  try {
    const ready = await nextMessage(child);
    assert.equal(ready.type, 'ready');
    const start = performance.now();
    const response = await fetch(ready.address + path, { signal: AbortSignal.timeout(300000) });
    assert.equal(response.status, 200, path);
    const document = await response.text();
    const ms = performance.now() - start;
    const metric = nextMessage(child);
    child.send('metrics');
    const after = await metric;
    const result = JSON.parse(document);
    const routes = result.features.filter((feature) => feature.properties.kind === 'route');
    const visits = result.features.reduce((count, feature) => {
      if (feature.properties.kind === 'visit') return count + 1;
      if (feature.properties.kind === 'cluster')
        return count + Number(feature.properties.pointCount);
      return count;
    }, 0);
    assert.equal(routes.length, trips * 9);
    assert.equal(visits, expectedVisits);
    const displayedCoordinates = routes.reduce(
      (count, route) => count + route.geometry.coordinates.length,
      0,
    );
    if (mode === 'scoped') assert.equal(displayedCoordinates, 9 * pointsPerRoute);
    console.log(
      JSON.stringify({
        mode,
        profile,
        trips,
        displayedCoordinates,
        representedVisits: visits,
        bytes: Buffer.byteLength(document),
        ms,
        startupRssMiB: ready.rssMiB,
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

function tileIndex(lon, lat, z) {
  const n = 2 ** z;
  const radians = (lat * Math.PI) / 180;
  return [
    Math.floor(((lon + 180) / 360) * n),
    Math.floor(((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2) * n),
  ];
}

async function measureTile(tripCount, z, tripId, versionId, profile = 'baseline') {
  const [x, y] = tileIndex(-132.95, -27, z);
  const child = launchApi(profile);
  try {
    const ready = await nextMessage(child);
    assert.equal(ready.type, 'ready');
    const path = '/api/v1/explore/routes/tiles/' + z + '/' + x + '/' + y;
    const start = performance.now();
    const params = new URLSearchParams({ includeVisits: 'true' });
    if (tripId) params.set('tripId', tripId);
    const response = await fetch(ready.address + path + '?' + params, {
      signal: AbortSignal.timeout(30000),
    });
    assert.equal(response.status, 200);
    const data = Buffer.from(await response.arrayBuffer());
    assert.ok(data.includes(Buffer.from(versionId)), 'Expected route version is missing from tile');
    const ms = performance.now() - start;
    const metric = nextMessage(child);
    child.send('metrics');
    const after = await metric;
    console.log(
      JSON.stringify({
        mode: tripId ? 'tile-scoped' : 'tile-region',
        profile,
        tripCount,
        z,
        bytes: data.length,
        ms,
        startupRssMiB: ready.rssMiB,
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

async function measureStreamedRoute(tripId, profile) {
  const child = launchApi(profile);
  try {
    const ready = await nextMessage(child);
    assert.equal(ready.type, 'ready');
    const start = performance.now();
    const response = await fetch(
      ready.address + '/api/v1/explore/export.geojson?tripId=' + tripId,
      {
        signal: AbortSignal.timeout(30000),
      },
    );
    assert.equal(response.status, 200);
    const document = await response.text();
    const ms = performance.now() - start;
    const metric = nextMessage(child);
    child.send('metrics');
    const after = await metric;
    const parsed = JSON.parse(document);
    const routes = parsed.features.filter((feature) => feature.properties.kind === 'route');
    assert.equal(routes.length, 9);
    assert.equal(parsed.features.length, 19);
    assert.equal(
      routes.reduce((sum, feature) => sum + feature.geometry.coordinates.length, 0),
      9 * pointsPerRoute,
    );
    console.log(
      JSON.stringify({
        mode: 'stream-scoped',
        profile,
        bytes: Buffer.byteLength(document),
        ms,
        startupRssMiB: ready.rssMiB,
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
  for (const count of combined ? [1000] : [100, 200, 1000]) {
    const start = performance.now();
    // Limit the number of dense geometries generated in each transaction.
    for (let from = previous + 1; from <= count; from += 50) {
      await seed(from, Math.min(from + 49, count));
    }
    previous = count;
    const [fixture] = await sql`
      SELECT sum(ST_NPoints(geometry)) AS coordinates,
        pg_database_size(current_database()) AS bytes FROM route_versions
    `;
    const coordinates = Number(fixture.coordinates);
    assert.equal(coordinates, count * 9 * pointsPerRoute);
    console.log(
      JSON.stringify({
        trips: count,
        storedCoordinates: coordinates,
        databaseMiB: Number(fixture.bytes) / 1048576,
        seedMs: performance.now() - start,
      }),
    );
    const [first] = await sql`
      SELECT md5('dense-trip-1')::uuid AS id, md5('dense-route-1-0')::uuid AS version_id
    `;
    if (combined) {
      await seedCombinedVisits();
      await measure(
        '/api/v1/explore/geojson?overview=true',
        count,
        'combined-overview',
        combinedVisits,
      );
    } else {
      await measure('/api/v1/explore/geojson?overview=true', count, 'overview');
    }
    await measure('/api/v1/explore/geojson?tripId=' + first.id, 1, 'scoped');
    await measureTile(count, 8, undefined, first.version_id);
    await measureTile(count, 12, first.id, first.version_id);
    if (combined && compareRuntime) {
      const profile = 'heap256-semi4';
      await measure(
        '/api/v1/explore/geojson?overview=true',
        count,
        'combined-overview',
        combinedVisits,
        profile,
      );
      await measure('/api/v1/explore/geojson?tripId=' + first.id, 1, 'scoped', 10, profile);
      await measureTile(count, 8, undefined, first.version_id, profile);
      await measureTile(count, 12, first.id, first.version_id, profile);
      await measureStreamedRoute(first.id, 'baseline');
      await measureStreamedRoute(first.id, profile);
    }
  }
} finally {
  await sql.end();
}
