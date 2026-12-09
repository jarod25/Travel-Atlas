import { readFile, stat, writeFile } from 'node:fs/promises';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import {
  ArchiveError,
  archiveLimit,
  exportArchive,
  inspectArchive,
  restoreArchive,
} from './archive.js';

async function readArchive(filename: string): Promise<unknown> {
  const info = await stat(filename);
  if (!info.isFile() || info.size > archiveLimit) {
    throw new ArchiveError('Invalid archive file or size');
  }
  const data = await readFile(filename);
  if (data.length > archiveLimit) throw new ArchiveError('Archive exceeds the 64 MiB limit');
  try {
    return JSON.parse(data.toString('utf8'));
  } catch {
    throw new ArchiveError('Invalid archive JSON');
  }
}

async function run() {
  const [action, filename, ...extra] = process.argv.slice(2);
  if (
    (action !== 'export' && action !== 'restore' && action !== 'verify') ||
    !filename ||
    extra.length
  ) {
    throw new ArchiveError('Usage: archive:export|archive:verify|archive:restore <file>');
  }
  if (action === 'verify') {
    console.log(JSON.stringify(inspectArchive(await readArchive(filename)), null, 2));
    return;
  }
  const url =
    action === 'export' ? process.env.DATABASE_URL : process.env.ATLAS_RESTORE_DATABASE_URL;
  if (!url || (action === 'restore' && url === process.env.DATABASE_URL)) {
    throw new ArchiveError('Set an explicit source or separate ATLAS_RESTORE_DATABASE_URL');
  }
  const client = postgres(url, { max: 1 });
  try {
    const db = drizzle(client);
    if (action === 'export') {
      const archive = await exportArchive(db);
      const content = JSON.stringify(archive);
      if (Buffer.byteLength(content, 'utf8') > archiveLimit) {
        throw new ArchiveError('Archive exceeds the 64 MiB limit');
      }
      // Never overwrite an existing file, and request private filesystem permissions.
      await writeFile(filename, content, { flag: 'wx', mode: 0o600 });
      console.log('Portable archive exported.');
    } else {
      await restoreArchive(db, await readArchive(filename));
      console.log('Portable archive restored and verified in an isolated database.');
    }
  } finally {
    await client.end();
  }
}

try {
  await run();
} catch (error) {
  // SQL driver errors can contain private data, SQL parameters and connection details.
  console.error(error instanceof ArchiveError ? error.message : 'Archive operation failed.');
  process.exitCode = 1;
}
