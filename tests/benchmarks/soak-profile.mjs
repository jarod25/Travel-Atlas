import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import postgres from 'postgres';

const url = process.env.DATABASE_URL;
if (
  process.env.ATLAS_BENCH_DISPOSABLE !== '1' ||
  !url ||
  new URL(url).pathname !== '/atlas_benchmark' ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)
) {
  throw new Error('Require disposable local atlas_benchmark database');
}
const sql = postgres(url, { max: 1 });
const rounds = 20;
const perRound = 25;
const profiles = [
  'default',
  'heap256-semi4',
  'heap256-semi8',
  'heap256-semi16',
  'heap256-semi32',
];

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

async function sample(child) {
  const next = nextMessage(child);
  child.send('metrics');
  return next;
}

async function request(address, path) {
  const start = performance.now();
  const response = await fetch(address + path, { signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 200, path);
  let bytes = 0;
  for await (const chunk of response.body) bytes += chunk.byteLength;
  return { ms: performance.now() - start, bytes };
}

async function run(profile, ids) {
  const env = { ...process.env };
  if (profile === 'default') delete env.NODE_OPTIONS;
  else {
    const semi = profile.slice('heap256-semi'.length);
    env.NODE_OPTIONS = '--max-old-space-size=256 --max-semi-space-size=' + semi;
  }
  const child = fork('tests/benchmarks/workload-server.mjs', [], { stdio: 'inherit', env });
  try {
    const ready = await nextMessage(child);
    assert.equal(ready.type, 'ready');
    const paths = [
      '/api/v1/explore/geojson?overview=true',
      '/api/v1/trips',
      '/api/v1/explore/geojson?tripId=' + ids.trip,
      '/api/v1/trips/' + ids.trip + '/days/' + ids.day + '/timeline',
      '/api/v1/explore/routes/tiles/12/2048/2047?tripId=' + ids.trip + '&includeVisits=true',
    ];
    const latencies = paths.map(() => []);
    const start = performance.now();
    let totalBytes = 0;
    const measurements = [];
    for (let round = 0; round <= rounds; round++) {
      const before = await sample(child);
      for (let i = 0; i < perRound; i++) {
        const index = i % paths.length;
        const result = await request(ready.address, paths[index]);
        if (round > 0) {
          latencies[index].push(result.ms);
          totalBytes += result.bytes;
        }
      }
      const after = await sample(child);
      measurements.push(after.rssMiB);
      console.log(
        JSON.stringify({
          profile,
          phase: round === 0 ? 'warmup' : 'round',
          round,
          requests: (round + 1) * perRound,
          rssMiB: after.rssMiB,
          peakRssMiB: after.peakRssMiB,
          cpuMs: after.cpuMs - before.cpuMs,
        }),
      );
    }
    await setTimeout(3000);
    const idle = await sample(child);
    const sorted = latencies.map((values) => values.sort((a, b) => a - b));
    const percentile = (values, p) => values[Math.ceil(values.length * p) - 1];
    console.log(
      JSON.stringify({
        profile,
        phase: 'summary',
        requests: rounds * perRound,
        totalBytes,
        elapsedMs: performance.now() - start,
        startupRssMiB: ready.rssMiB,
        warmupRssMiB: measurements[0],
        minRssAfterWarmupMiB: Math.min(...measurements.slice(1)),
        maxRssAfterWarmupMiB: Math.max(...measurements.slice(1)),
        finalRssMiB: measurements.at(-1),
        idleRssMiB: idle.rssMiB,
        peakRssMiB: idle.peakRssMiB,
        cpuMs: idle.cpuMs - ready.cpuMs,
        endpoints: paths.map((path, i) => ({
          path,
          p50Ms: percentile(sorted[i], 0.5),
          p95Ms: percentile(sorted[i], 0.95),
          p99Ms: percentile(sorted[i], 0.99),
        })),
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
      (SELECT count(*) FROM evidence) + (SELECT count(*) FROM media_assets) +
      (SELECT count(*) FROM app_settings) AS existing
  `;
  assert.equal(guard.name, 'atlas_benchmark');
  assert.equal(Number(guard.existing), 0);
  await seed(1, 1000);
  const [ids] = await sql`
    SELECT md5('bench-trip-1')::uuid AS trip, md5('bench-day-1')::uuid AS day
  `;
  for (const profile of profiles) await run(profile, ids);
} finally {
  await sql.end();
}
