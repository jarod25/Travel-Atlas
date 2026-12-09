// Explicit, low-volume service acceptance. No public calls in normal CI.
import { buildApp } from '../../apps/api/dist/app.js';
import { createProviders } from '../../apps/api/dist/providers.js';
import { runDay0Scenario } from './day0-scenario.mjs';

if (
  process.env.ATLAS_LIVE_DISPOSABLE !== '1' ||
  !process.env.DATABASE_URL ||
  !process.env.ATLAS_RESTORE_DATABASE_URL ||
  !process.env.OPENRAILROUTING_URL ||
  !process.env.VALHALLA_URL ||
  !process.env.PHOTON_URL
) {
  throw new Error(
    'Live acceptance requires two disposable databases and explicit approved provider URLs.',
  );
}

const providers = createProviders({
  rail: process.env.OPENRAILROUTING_URL,
  valhalla: process.env.VALHALLA_URL,
  photon: process.env.PHOTON_URL,
});

try {
  await runDay0Scenario({
    databaseUrl: process.env.DATABASE_URL,
    restoreUrl: process.env.ATLAS_RESTORE_DATABASE_URL,
    providers,
    buildApp,
    log: console.log,
  });
  console.log('Live acceptance passed. Geographic routes remain estimates.');
} catch (error) {
  // Never retry a refused request or fall back to invented geometry.
  console.error(
    'Live acceptance failed:',
    error instanceof Error ? error.message : 'Unknown error',
  );
  process.exitCode = 1;
}
