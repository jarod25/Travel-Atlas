import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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
const limit = 384;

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

async function run(semiSpace) {
  const profile = 'heap256-semi' + semiSpace;
  const name = 'atlas-api-budget-' + process.pid;
  const directory = await mkdtemp(join(tmpdir(), 'atlas-cgroup-'));
  const file = join(directory, 'archive.json');
  const child = spawn(
    'docker',
    [
      'run',
      '--name',
      name,
      '--network',
      'host',
      '--memory',
      limit + 'm',
      '--memory-swap',
      limit + 'm',
      '--cpus',
      '1',
      '--interactive',
      '--mount',
      'type=bind,source=' + process.cwd() + ',target=/workspace,readonly',
      '--workdir',
      '/workspace',
      '--env',
      'DATABASE_URL',
      '--env',
      'ATLAS_BENCH_DISPOSABLE',
      '--env',
      'NODE_OPTIONS=--max-old-space-size=256 --max-semi-space-size=' + semiSpace,
      'node:24-bookworm',
      'node',
      'tests/benchmarks/cgroup-server.mjs',
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function readMetric(type) {
    const timer = AbortSignal.timeout(120000);
    const next = await Promise.race([
      lines.next(),
      once(timer, 'abort').then(() => {
        throw new Error('Timed out reading container metrics');
      }),
    ]);
    assert.ok(!next.done, 'API container stopped before returning metrics');
    const metric = JSON.parse(next.value);
    assert.equal(metric.type, type);
    assert.equal(metric.cgroupLimitMiB, limit);
    assert.equal(metric.memoryEvents.oom, 0);
    assert.equal(metric.memoryEvents.oom_kill, 0);
    return metric;
  }
  async function sample(phase, started, bytes = 0) {
    child.stdin.write('metrics\n');
    const metric = await readMetric('metrics');
    console.log(
      JSON.stringify({ profile, phase, bytes, ms: performance.now() - started, ...metric }),
    );
    return metric;
  }
  try {
    const ready = await readMetric('ready');
    console.log(JSON.stringify({ profile, phase: 'startup', ...ready }));
    const [ids] = await sql`
      SELECT md5('bench-trip-1')::uuid AS trip, md5('bench-day-1')::uuid AS day
    `;
    const paths = [
      '/api/v1/explore/geojson?overview=true',
      '/api/v1/trips',
      '/api/v1/explore/geojson?tripId=' + ids.trip,
      '/api/v1/trips/' + ids.trip + '/days/' + ids.day + '/timeline',
      '/api/v1/explore/routes/tiles/12/2048/2047?tripId=' + ids.trip + '&includeVisits=true',
    ];
    let bytes = 0;
    const started = performance.now();
    for (let i = 0; i < 50; i++) {
      const response = await fetch(ready.address + paths[i % paths.length], {
        signal: AbortSignal.timeout(30000),
      });
      assert.equal(response.status, 200);
      for await (const chunk of response.body) bytes += chunk.byteLength;
    }
    await sample('consultation', started, bytes);
    const exportStart = performance.now();
    const archive = await fetch(ready.address + '/api/v1/archives/native', {
      signal: AbortSignal.timeout(120000),
    });
    assert.equal(archive.status, 200);
    await pipeline(Readable.fromWeb(archive.body), createWriteStream(file, { mode: 0o600 }));
    const size = (await stat(file)).size;
    await sample('archive-export', exportStart, size);
    const verifyStart = performance.now();
    const verified = await fetch(ready.address + '/api/v1/archives/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: await openAsBlob(file),
      signal: AbortSignal.timeout(120000),
    });
    assert.equal(verified.status, 200);
    const manifest = await verified.json();
    assert.equal(manifest.tables.find((table) => table.name === 'trips').rows, 1000);
    assert.equal(manifest.tables.find((table) => table.name === 'route_versions').rows, 9000);
    await sample('archive-verify', verifyStart, size);
    const health = await fetch(ready.address + '/health');
    assert.equal(health.status, 200);
    await health.arrayBuffer();
    child.stdin.end('stop\n');
    const [code] = await exited;
    assert.equal(code, 0);
    const state = JSON.parse(
      execFileSync('docker', ['inspect', '--format', '{{json .State}}', name], {
        encoding: 'utf8',
      }),
    );
    assert.equal(state.OOMKilled, false);
    console.log(JSON.stringify({ profile, phase: 'complete', oomKilled: state.OOMKilled }));
  } finally {
    child.stdin.destroy();
    try {
      execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    } catch {
      // The container may not have been created if docker run failed.
    }
    await rm(directory, { recursive: true, force: true });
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
  for (const semiSpace of [4, 16]) await run(semiSpace);
} finally {
  await sql.end();
}
