import { performance } from 'node:perf_hooks';
import { archiveExceedsSize } from '../../packages/database/src/archive-size.ts';

// Run in independent processes with Node 24 and --expose-gc.
// Example: node --expose-gc tests/benchmarks/archive-size.mjs old 60
const mode = process.argv[2];
const mb = Number(process.argv[3]);
if (!['old', 'new'].includes(mode) || ![16, 32, 60].includes(mb)) {
  throw new Error('Usage: archive-size.mjs old|new 16|32|60');
}
const row = JSON.stringify({
  id: 'synthetic',
  geometry: '0123456789abcdef'.repeat(128),
  name: '日本😀',
});
const count = Math.floor((mb * 1024 * 1024) / (row.length + 1));
const data = '[' + (row + ',').repeat(count - 1) + row + ']';
const tables = { route_versions: data, places: '[]' };
const manifest = { format: 'travel-atlas', version: 1 };
const limit = 64 * 1024 * 1024;
global.gc?.();
const before = process.memoryUsage().rss;
const start = performance.now();
const exceeds =
  mode === 'old'
    ? Buffer.byteLength(JSON.stringify({ manifest, tables })) > limit
    : archiveExceedsSize(manifest, tables, limit);
const ms = performance.now() - start;
console.log(
  JSON.stringify({
    mode,
    utf16CodeUnits: data.length,
    ms,
    exceeds,
    beforeMiB: before / 1048576,
    peakMiB: process.resourceUsage().maxRSS / 1024,
  }),
);
