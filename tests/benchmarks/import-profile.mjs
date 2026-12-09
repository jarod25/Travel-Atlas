import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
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
const label = process.env.ATLAS_IMPORT_IMPLEMENTATION ?? 'candidate';
const profiles = ['default', 'heap256-semi4'];

function nextMessage(child) {
  return once(child, 'message', { signal: AbortSignal.timeout(60000) }).then(
    ([message]) => message,
  );
}

async function run(profile, offset) {
  const env = { ...process.env };
  if (profile === 'heap256-semi4') {
    env.NODE_OPTIONS = '--max-old-space-size=256 --max-semi-space-size=4';
  } else delete env.NODE_OPTIONS;
  const child = fork('tests/benchmarks/workload-server.mjs', [], { stdio: 'inherit', env });
  try {
    const ready = await nextMessage(child);
    assert.equal(ready.type, 'ready');
    async function post(operation, body) {
      const start = performance.now();
      const response = await fetch(ready.address + '/api/v1/geojson/' + operation, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json();
      const ms = performance.now() - start;
      const next = nextMessage(child);
      child.send('metrics');
      const metrics = await next;
      console.log(
        JSON.stringify({
          label,
          profile,
          operation,
          ms,
          peakRssMiB: metrics.peakRssMiB,
          rssMiB: metrics.rssMiB,
          cpuMs: metrics.cpuMs - ready.cpuMs,
        }),
      );
      return result;
    }
    const document = {
      type: 'FeatureCollection',
      features: Array.from({ length: 250 }, (_, i) => ({
        type: 'Feature',
        properties: { name: 'Synthetic import ' + offset + '-' + i },
        geometry: { type: 'Point', coordinates: [offset + i / 1000, 20] },
      })),
    };
    const request = {
      sourceName: 'synthetic-' + offset + '.geojson',
      document,
      pointIndexes: document.features.map((_, i) => i),
    };
    const plan = await post('analyze', request);
    assert.equal(plan.createCount, 250);
    const imported = await post('confirm', { ...request, reviewToken: plan.token });
    assert.equal(imported.placesCreated, 250);
    const repeat = await post('analyze', request);
    assert.equal(repeat.duplicateCount, 250);
    // A compact, valid 100,000-position line fits the existing 2 MiB input limit.
    const dense = {
      type: 'Feature',
      properties: { name: 'Synthetic dense line' },
      geometry: {
        type: 'LineString',
        coordinates: Array.from({ length: 100000 }, (_, i) => [i % 2, (i % 1000) / 1000]),
      },
    };
    const inspected = await post('inspect', { document: dense });
    assert.equal(inspected[0].coordinateCount, 100000);
    const [stored] = await sql`
      SELECT count(*) AS count FROM evidence e
      JOIN evidence_links l ON l.evidence_id = e.id
      JOIN places p ON p.id = l.place_id
      WHERE e.reference = ${request.sourceName}
        AND p.location_confidence = 'unknown'
    `;
    assert.equal(Number(stored.count), 250);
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
  for (let i = 0; i < profiles.length; i++) await run(profiles[i], 60 + i * 10);
  const [counts] = await sql`SELECT count(*) AS visits FROM visits`;
  assert.equal(Number(counts.visits), 0);
} finally {
  await sql.end();
}
