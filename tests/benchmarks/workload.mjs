import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import postgres from 'postgres';

// Never point this write-heavy workload at a personal or shared database.
const url = process.env.DATABASE_URL;
if (
  process.env.ATLAS_BENCH_DISPOSABLE !== '1' ||
  !url ||
  new URL(url).pathname !== '/atlas_benchmark' ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)
) {
  throw new Error('Require ATLAS_BENCH_DISPOSABLE=1 and local atlas_benchmark database');
}
const archiveProfiles = process.argv.includes('--archive-profiles');
const tiers = process.argv
  .slice(2)
  .filter((arg) => arg !== '--archive-profiles')
  .map(Number);
if (
  !tiers.length ||
  tiers.some(
    (n, i) => !Number.isSafeInteger(n) || n < 1 || n > 10000 || (i > 0 && n <= tiers[i - 1]),
  )
) {
  throw new Error('Provide increasing trip counts, 1–10000');
}
const sql = postgres(url, { max: 1 });
const pointsPerRoute = 100;

async function seed(from, to) {
  // Deterministic synthetic UUIDs and positions, no real travel records.
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO trips (id, title)
      SELECT md5('bench-trip-' || i)::uuid, 'Synthetic benchmark ' || i
      FROM generate_series(${from}::int, ${to}::int) i
    `;
    await tx`
      INSERT INTO trip_days (id, trip_id, local_date, position)
      SELECT md5('bench-day-' || i)::uuid, md5('bench-trip-' || i)::uuid,
        DATE '2026-01-01' + (i % 365), 0
      FROM generate_series(${from}::int, ${to}::int) i
    `;
    await tx`
      INSERT INTO places (id, name, location, location_confidence)
      SELECT md5('bench-place-' || i || '-' || p)::uuid,
        'Synthetic Place ' || i || '-' || p,
        ST_SetSRID(ST_MakePoint((i % 1000) * 0.001 + p * 0.001, (i % 500) * 0.001), 4326),
        'estimated'
      FROM generate_series(${from}::int, ${to}::int) i CROSS JOIN generate_series(0, 9) p
    `;
    await tx`
      INSERT INTO visits (id, trip_id, trip_day_id, place_id, position)
      SELECT md5('bench-visit-' || i || '-' || p)::uuid, md5('bench-trip-' || i)::uuid,
        md5('bench-day-' || i)::uuid, md5('bench-place-' || i || '-' || p)::uuid, p
      FROM generate_series(${from}::int, ${to}::int) i CROSS JOIN generate_series(0, 9) p
    `;
    await tx`
      INSERT INTO legs (id, trip_id, from_visit_id, to_visit_id, transport_mode)
      SELECT md5('bench-leg-' || i || '-' || p)::uuid, md5('bench-trip-' || i)::uuid,
        md5('bench-visit-' || i || '-' || p)::uuid,
        md5('bench-visit-' || i || '-' || (p + 1))::uuid, 'walking'
      FROM generate_series(${from}::int, ${to}::int) i CROSS JOIN generate_series(0, 8) p
    `;
    await tx`
      WITH template AS (
        SELECT ST_SetSRID(ST_MakeLine(ST_MakePoint(p * 0.001 / 99, 0) ORDER BY p), 4326) AS line
        FROM generate_series(0, 99) p
      )
      INSERT INTO route_versions (id, trip_id, leg_id, version_number, geometry, origin, confidence)
      SELECT md5('bench-route-' || i || '-' || p)::uuid, md5('bench-trip-' || i)::uuid,
        md5('bench-leg-' || i || '-' || p)::uuid, 1,
        ST_Translate(template.line, (i % 1000) * 0.001 + p * 0.001, (i % 500) * 0.001),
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

async function nextMessage(child) {
  const [message] = await once(child, 'message', { signal: AbortSignal.timeout(60000) });
  return message;
}

async function fetchBytes(address, path) {
  const start = performance.now();
  const response = await fetch(address + path, { signal: AbortSignal.timeout(120000) });
  let bytes = 0;
  for await (const chunk of response.body) bytes += chunk.byteLength;
  return { status: response.status, ms: performance.now() - start, bytes };
}

async function measure(child, address, path, repeats, expectedStatus = 200) {
  const samples = [];
  for (let i = 0; i < repeats; i++) {
    const beforePromise = nextMessage(child);
    child.send('metrics');
    const before = await beforePromise;
    const response = await fetchBytes(address, path);
    assert.equal(response.status, expectedStatus, path);
    const afterPromise = nextMessage(child);
    child.send('metrics');
    const after = await afterPromise;
    samples.push({
      ...response,
      cpuMs: after.cpuMs - before.cpuMs,
      rssMiB: after.rssMiB,
      heapUsedMiB: after.heapUsedMiB,
      heapTotalMiB: after.heapTotalMiB,
      externalMiB: after.externalMiB,
      arrayBuffersMiB: after.arrayBuffersMiB,
      peakRssMiB: after.peakRssMiB,
    });
  }
  return {
    path,
    samples,
    medianMs: [...samples].sort((a, b) => a.ms - b.ms)[Math.floor(samples.length / 2)].ms,
  };
}

async function measureArchiveIsolated(count) {
  const child = fork('tests/benchmarks/workload-server.mjs', [], { stdio: 'inherit' });
  try {
    const ready = await nextMessage(child);
    assert.equal(ready.type, 'ready');
    const response = await fetchBytes(ready.address, '/api/v1/archives/native');
    assert.ok([200, 422].includes(response.status), 'Unexpected archive status');
    if (count === 100 || count === 1000) assert.equal(response.status, 200);
    if (count >= 5000) assert.equal(response.status, 422);
    const metric = nextMessage(child);
    child.send('metrics');
    const after = await metric;
    console.log(
      JSON.stringify({
        mode: 'archive-isolated',
        trips: count,
        ...response,
        startupRssMiB: ready.rssMiB,
        heapUsedMiB: after.heapUsedMiB,
        heapTotalMiB: after.heapTotalMiB,
        externalMiB: after.externalMiB,
        arrayBuffersMiB: after.arrayBuffersMiB,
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

async function archiveProfileRequest(profile, count, operation, filename) {
  const env = { ...process.env };
  if (profile === 'heap256-semi4') {
    env.NODE_OPTIONS = '--max-old-space-size=256 --max-semi-space-size=4';
  } else {
    delete env.NODE_OPTIONS;
  }
  const child = fork('tests/benchmarks/workload-server.mjs', [], { stdio: 'inherit', env });
  try {
    const ready = await nextMessage(child);
    assert.equal(ready.type, 'ready');
    const start = performance.now();
    const response =
      operation === 'export'
        ? await fetch(ready.address + '/api/v1/archives/native', {
            signal: AbortSignal.timeout(120000),
          })
        : await fetch(ready.address + '/api/v1/archives/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: await openAsBlob(filename),
            signal: AbortSignal.timeout(120000),
          });
    let bytes;
    if (operation === 'export' && response.status === 200) {
      await pipeline(Readable.fromWeb(response.body), createWriteStream(filename, { mode: 0o600 }));
      bytes = (await stat(filename)).size;
    } else {
      const text = await response.text();
      bytes = Buffer.byteLength(text);
      if (operation === 'verify') {
        assert.equal(response.status, 200);
        const manifest = JSON.parse(text);
        assert.equal(manifest.tables.find((table) => table.name === 'trips').rows, count);
        assert.equal(
          manifest.tables.find((table) => table.name === 'route_versions').rows,
          count * 9,
        );
      }
    }
    const ms = performance.now() - start;
    assert.equal(response.status, operation === 'export' && count >= 5000 ? 422 : 200);
    const metric = nextMessage(child);
    child.send('metrics');
    const after = await metric;
    console.log(
      JSON.stringify({
        mode: 'archive-runtime',
        operation,
        profile,
        trips: count,
        status: response.status,
        bytes,
        ms,
        startupRssMiB: ready.rssMiB,
        heapUsedMiB: after.heapUsedMiB,
        heapTotalMiB: after.heapTotalMiB,
        externalMiB: after.externalMiB,
        arrayBuffersMiB: after.arrayBuffersMiB,
        peakRssMiB: after.peakRssMiB,
        cpuMs: after.cpuMs - ready.cpuMs,
      }),
    );
    return response.status;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      if (child.connected) child.send('stop');
      else child.kill('SIGTERM');
      await stopped;
    }
  }
}

async function measureArchiveProfiles(count) {
  const directory = await mkdtemp(join(tmpdir(), 'atlas-archive-profile-'));
  try {
    for (const profile of ['default', 'heap256-semi4']) {
      const filename = join(directory, profile + '.json');
      const status = await archiveProfileRequest(profile, count, 'export', filename);
      if (status === 200) await archiveProfileRequest(profile, count, 'verify', filename);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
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
  for (const count of tiers) {
    const start = performance.now();
    await seed(previous + 1, count);
    const seedMs = performance.now() - start;
    previous = count;
    const [fixture] = await sql`
      SELECT (SELECT count(*) FROM visits) AS visits,
        (SELECT count(*) FROM legs) AS legs,
        (SELECT sum(ST_NPoints(geometry)) FROM route_versions) AS coordinates,
        pg_database_size(current_database()) AS bytes
    `;
    assert.equal(Number(fixture.visits), count * 10);
    assert.equal(Number(fixture.legs), count * 9);
    assert.equal(Number(fixture.coordinates), count * 9 * pointsPerRoute);
    if (archiveProfiles) {
      await measureArchiveProfiles(count);
      continue;
    }
    await measureArchiveIsolated(count);
    const [ids] = await sql`
      SELECT md5('bench-trip-1')::uuid AS trip, md5('bench-day-1')::uuid AS day,
        md5('bench-leg-1-0')::uuid AS leg
    `;
    const child = fork('tests/benchmarks/workload-server.mjs', [], { stdio: 'inherit' });
    try {
      const ready = await nextMessage(child);
      assert.equal(ready.type, 'ready');
      const paths = [
        '/api/v1/trips',
        '/api/v1/trips/' + ids.trip + '/days/' + ids.day + '/timeline',
        '/api/v1/legs/' + ids.leg + '/routes',
        '/api/v1/explore/geojson?overview=true',
        '/api/v1/explore/geojson?tripId=' + ids.trip,
        '/api/v1/explore/geojson',
      ];
      // Validate actual response contents at the smallest tier.
      if (count === tiers[0]) {
        const response = await fetch(ready.address + '/api/v1/explore/geojson');
        assert.equal(response.status, 200);
        const collection = await response.json();
        assert.equal(collection.features.length, count * 19);
        const overviewResponse = await fetch(
          ready.address + '/api/v1/explore/geojson?overview=true',
        );
        assert.equal(overviewResponse.status, 200);
        const overview = await overviewResponse.json();
        assert.equal(
          overview.features.reduce((sum, feature) => {
            if (feature.properties.kind === 'visit') return sum + 1;
            if (feature.properties.kind === 'cluster')
              return sum + Number(feature.properties.pointCount);
            return sum;
          }, 0),
          count * 10,
        );
      }
      if (count >= 5000) {
        const response = await fetch(ready.address + '/api/v1/explore/geojson?overview=true');
        assert.equal(response.status, 200);
        const overview = await response.json();
        assert.equal(overview.routeDisplay, 'tiles-only');
        assert.ok(overview.features.every((feature) => feature.properties.kind !== 'route'));
        assert.equal(
          overview.features.reduce(
            (sum, feature) => sum + Number(feature.properties.pointCount ?? 1),
            0,
          ),
          count * 10,
        );
      }
      // Record the same allowed and refused overview tiers for candidate reuse comparisons.
      const results = [];
      for (const path of paths) {
        const oversized =
          path === '/api/v1/explore/geojson' &&
          (Number(fixture.visits) > 20000 ||
            Number(fixture.legs) > 10000 ||
            Number(fixture.coordinates) > 250000);
        results.push(await measure(child, ready.address, path, 3, oversized ? 413 : 200));
      }
      // Archive v1 is deliberately capped at 64 MiB. Measure accepted and refused exports.
      const archive = await fetchBytes(ready.address, '/api/v1/archives/native');
      assert.ok([200, 422, 413].includes(archive.status), 'Unexpected archive status');
      const metricsPromise = nextMessage(child);
      child.send('metrics');
      const final = await metricsPromise;
      console.log(
        JSON.stringify({
          trips: count,
          visits: Number(fixture.visits),
          legs: Number(fixture.legs),
          coordinates: Number(fixture.coordinates),
          databaseMiB: Number(fixture.bytes) / 1048576,
          seedMs,
          startup: ready,
          requests: results,
          archive,
          final,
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
} finally {
  await sql.end();
}
