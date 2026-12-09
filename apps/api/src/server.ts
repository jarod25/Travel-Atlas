import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { createAtlasStore, verifyDatabaseIdentity } from '@travel-atlas/database';
import { buildApp } from './app.js';
import { databasePoolSize, deploymentIdentity } from './runtime-config.js';
import { accessConfig } from './owner-access.js';

// Load local development configuration without overriding environment variables.
// Works from both src/server.ts and dist/server.js.
const localEnvPath = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(localEnvPath)) loadEnvFile(localEnvPath);

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is required to run Travel Atlas API');
}
const port = Number(process.env.API_PORT ?? '3001');
const host = process.env.API_HOST ?? '127.0.0.1';
const access = accessConfig(process.env, host);
const poolSize = databasePoolSize(process.env.ATLAS_DB_POOL_MAX);
if (access.mode === 'owner') {
  const identity = deploymentIdentity(process.env);
  await verifyDatabaseIdentity(databaseUrl, identity);
}
const store = createAtlasStore(databaseUrl, poolSize);
const app = buildApp(store, undefined, access);

app.addHook('onClose', async () => {
  await store.close();
});
// Docker and systemd send SIGTERM; close HTTP first and let the onClose hook
// release the database pool. Repeated signals must not close the store twice.
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  void app.close().catch(() => {
    console.error('Travel Atlas API shutdown failed');
    process.exitCode = 1;
  });
}

try {
  await app.listen({ host, port });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch (error) {
  app.log.error(error);
  process.exitCode = 1;
  await app.close();
}
