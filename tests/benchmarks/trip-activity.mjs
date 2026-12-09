import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import postgres from 'postgres';

const url = process.env.DATABASE_URL;
if (
  process.env.ATLAS_BENCH_DISPOSABLE !== '1' ||
  !url ||
  new URL(url).pathname !== '/atlas_benchmark' ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)
) {
  throw new Error('Require explicit disposable local atlas_benchmark database');
}
const db = postgres(url, { max: 1 });
const correlated = `
SELECT t.id, GREATEST(t.updated_at,
  COALESCE((SELECT MAX(updated_at) FROM trip_days WHERE trip_id = t.id), t.updated_at),
  COALESCE((SELECT MAX(updated_at) FROM visits WHERE trip_id = t.id), t.updated_at),
  COALESCE((SELECT MAX(updated_at) FROM legs WHERE trip_id = t.id), t.updated_at)
)::text AS activity
FROM trips t ORDER BY activity DESC, t.id
`;
const grouped = `
WITH day_activity AS (SELECT trip_id, MAX(updated_at) AS activity FROM trip_days GROUP BY trip_id),
visit_activity AS (SELECT trip_id, MAX(updated_at) AS activity FROM visits GROUP BY trip_id),
leg_activity AS (SELECT trip_id, MAX(updated_at) AS activity FROM legs GROUP BY trip_id)
SELECT t.id, GREATEST(t.updated_at, d.activity, v.activity, l.activity)::text AS activity
FROM trips t
LEFT JOIN day_activity d ON d.trip_id = t.id
LEFT JOIN visit_activity v ON v.trip_id = t.id
LEFT JOIN leg_activity l ON l.trip_id = t.id
ORDER BY activity DESC, t.id
`;

async function seed(start, end, visitsPerTrip) {
  await db.begin(async (tx) => {
    await tx`
      INSERT INTO trips (id, title, updated_at)
      SELECT md5('activity-trip-' || i)::uuid, 'Synthetic ' || i,
        TIMESTAMPTZ '2026-01-01' + i * interval '1 second'
      FROM generate_series(${start}::int, ${end}::int) i
    `;
    await tx`
      INSERT INTO trip_days (id, trip_id, local_date, position, updated_at)
      SELECT md5('activity-day-' || i)::uuid, md5('activity-trip-' || i)::uuid,
        DATE '2026-01-01', 0, TIMESTAMPTZ '2026-01-02' + i * interval '1 second'
      FROM generate_series(${start}::int, ${end}::int) i WHERE i % 10 <> 0
    `;
    await tx`
      INSERT INTO visits (id, trip_id, trip_day_id, position, updated_at)
      SELECT md5('activity-visit-' || i || '-' || p)::uuid,
        md5('activity-trip-' || i)::uuid, md5('activity-day-' || i)::uuid, p,
        TIMESTAMPTZ '2026-01-03' + (i + p) * interval '1 second'
      FROM generate_series(${start}::int, ${end}::int) i
      CROSS JOIN generate_series(0, ${visitsPerTrip - 1}::int) p
      WHERE i % 10 <> 0
    `;
    await tx`
      INSERT INTO legs (id, trip_id, from_visit_id, to_visit_id, updated_at)
      SELECT md5('activity-leg-' || i || '-' || p)::uuid,
        md5('activity-trip-' || i)::uuid,
        md5('activity-visit-' || i || '-' || p)::uuid,
        md5('activity-visit-' || i || '-' || (p + 1))::uuid,
        TIMESTAMPTZ '2026-01-04' + (i + p) * interval '1 second'
      FROM generate_series(${start}::int, ${end}::int) i
      CROSS JOIN generate_series(0, ${visitsPerTrip - 2}::int) p
      WHERE i % 10 <> 0
    `;
  });
  await db`ANALYZE`;
}

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

try {
  const [identity] = await db`SELECT current_database() AS name`;
  assert.equal(identity.name, 'atlas_benchmark');
  const [count] = await db`SELECT count(*)::int AS n FROM trips`;
  assert.equal(count.n, 0, 'Benchmark requires an empty database');
  await db`SET statement_timeout = '30s'`;
  await db`SET jit = off`;
  let previous = 0;
  for (const [size, visitsPerTrip] of [
    [100, 10],
    [1000, 10],
    [5000, 20],
  ]) {
    await seed(previous + 1, size, visitsPerTrip);
    previous = size;
    const expected = await db.unsafe(correlated);
    assert.deepEqual([...(await db.unsafe(grouped))], [...expected]);
    const samples = { correlated: [], grouped: [] };
    for (let round = 0; round < 9; round++) {
      for (const [name, query] of round % 2 === 0
        ? [
            ['correlated', correlated],
            ['grouped', grouped],
          ]
        : [
            ['grouped', grouped],
            ['correlated', correlated],
          ]) {
        const start = performance.now();
        const rows = await db.unsafe(query);
        samples[name].push(performance.now() - start);
        assert.equal(rows.length, size);
      }
    }
    const plans = {};
    for (const [name, query] of [
      ['correlated', correlated],
      ['grouped', grouped],
    ]) {
      const [row] = await db.unsafe('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + query);
      const explain = row['QUERY PLAN'][0];
      plans[name] = {
        executionMs: explain['Execution Time'],
        sharedHits: explain.Plan['Shared Hit Blocks'],
        sharedReads: explain.Plan['Shared Read Blocks'],
      };
    }
    console.log(
      JSON.stringify({
        trips: size,
        visitsPerNewTrip: visitsPerTrip,
        correlatedMedianMs: median(samples.correlated),
        groupedMedianMs: median(samples.grouped),
        plans,
        identical: true,
      }),
    );
  }
} finally {
  await db.end();
}
