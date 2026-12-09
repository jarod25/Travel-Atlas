import { buildApp } from '../../apps/api/dist/app.js';
import { createAtlasStore } from '../../packages/database/dist/index.js';

const store = createAtlasStore(process.env.DATABASE_URL, 4);
const app = buildApp(store);
app.addHook('onClose', () => store.close());
const address = await app.listen({ host: '127.0.0.1', port: 0 });

function metrics() {
  const usage = process.cpuUsage();
  const memory = process.memoryUsage();
  return {
    rssMiB: memory.rss / 1048576,
    heapUsedMiB: memory.heapUsed / 1048576,
    heapTotalMiB: memory.heapTotal / 1048576,
    externalMiB: memory.external / 1048576,
    arrayBuffersMiB: memory.arrayBuffers / 1048576,
    peakRssMiB: process.resourceUsage().maxRSS / 1024,
    cpuMs: (usage.user + usage.system) / 1000,
  };
}

process.on('message', async (message) => {
  if (message === 'metrics') process.send?.({ type: 'metrics', ...metrics() });
  if (message === 'stop') {
    await app.close();
    process.disconnect?.();
  }
});
process.send?.({ type: 'ready', address, ...metrics() });
