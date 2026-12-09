import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';

const mode = process.argv[2];
assert.ok(['health', 'full'].includes(mode));
const forceGc = process.argv.includes('--gc');
if (forceGc) assert.equal(typeof global.gc, 'function', 'Run with node --expose-gc');
const profile = process.env.ATLAS_PROFILE_LABEL ?? 'default';
const started = performance.now();
const mib = (value) => value / 1048576;

function measure(phase) {
  const before = process.memoryUsage();
  if (forceGc) global.gc();
  const after = process.memoryUsage();
  console.log(
    JSON.stringify({
      mode,
      profile,
      forceGc,
      phase,
      elapsedMs: performance.now() - started,
      rssBeforeGcMiB: mib(before.rss),
      rssAfterGcMiB: mib(after.rss),
      heapUsedMiB: mib(after.heapUsed),
      heapTotalMiB: mib(after.heapTotal),
      externalMiB: mib(after.external),
      arrayBuffersMiB: mib(after.arrayBuffers),
      peakRssMiB: process.resourceUsage().maxRSS / 1024,
    }),
  );
}

measure('node-baseline');
const { createAtlasStore } = await import('../../packages/database/dist/index.js');
measure('database-module-imported');
const { buildApp } = await import('../../apps/api/dist/app.js');
measure('api-module-imported');

// postgres.js opens its pool lazily. No network connection or personal DB is
// needed for this measurement of application initialization and health.
const store =
  mode === 'full'
    ? createAtlasStore('postgresql://profile:synthetic@127.0.0.1:1/atlas_profile', 4)
    : undefined;
measure('store-initialized');
const app = buildApp(store);
try {
  measure('routes-registered');
  await app.ready();
  measure('schemas-compiled');
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  measure('listening');
  const health = await fetch(address + '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  measure('first-http-request');
  await setTimeout(1000);
  measure('idle-after-one-second');
} finally {
  await app.close();
  await store?.close();
}
