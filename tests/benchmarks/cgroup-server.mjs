import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { buildApp } from '../../apps/api/dist/app.js';
import { createAtlasStore } from '../../packages/database/dist/index.js';

if (process.env.ATLAS_BENCH_DISPOSABLE !== '1') throw new Error('Benchmark only');
const store = createAtlasStore(process.env.DATABASE_URL, 4);
const app = buildApp(store);
app.addHook('onClose', () => store.close());

async function metrics(type, address) {
  const cgroup = '/sys/fs/cgroup/';
  const usage = process.cpuUsage();
  const memoryEvents = Object.fromEntries(
    (await readFile(cgroup + 'memory.events', 'utf8'))
      .trim()
      .split('\n')
      .map((line) => {
        const [key, value] = line.split(' ');
        return [key, Number(value)];
      }),
  );
  const memory = process.memoryUsage();
  console.log(
    JSON.stringify({
      type,
      address,
      node: process.version,
      rssMiB: memory.rss / 1048576,
      heapUsedMiB: memory.heapUsed / 1048576,
      heapTotalMiB: memory.heapTotal / 1048576,
      externalMiB: memory.external / 1048576,
      arrayBuffersMiB: memory.arrayBuffers / 1048576,
      peakRssMiB: process.resourceUsage().maxRSS / 1024,
      cgroupLimitMiB: Number(await readFile(cgroup + 'memory.max', 'utf8')) / 1048576,
      cgroupPeakMiB: Number(await readFile(cgroup + 'memory.peak', 'utf8')) / 1048576,
      memoryEvents,
      cpuMs: (usage.user + usage.system) / 1000,
    }),
  );
}

try {
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  await metrics('ready', address);
  for await (const line of createInterface({ input: process.stdin })) {
    if (line === 'metrics') await metrics('metrics');
    if (line === 'stop') break;
  }
} finally {
  await app.close();
}
