import { readFile, stat, writeFile } from 'node:fs/promises';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { ArchiveError, archiveLimit, exportArchive, restoreArchive } from './archive.js';

async function run() {
  const [action, filename, ...extra] = process.argv.slice(2);
  if ((action !== 'export' && action !== 'restore') || !filename || extra.length) {
    throw new ArchiveError('Usage: archive:export|archive:restore <file>');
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
      const content = JSON.stringify(archive, null, 2);
      if (Buffer.byteLength(content, 'utf8') > archiveLimit) {
        throw new ArchiveError('Archive exceeds the 64 MiB limit');
      }
      // Never overwrite an existing file, and request private filesystem permissions.
      await writeFile(filename, content, { flag: 'wx', mode: 0o600 });
      console.log('Portable archive exported.');
    } else {
      const info = await stat(filename);
      if (!info.isFile() || info.size > archiveLimit) {
        throw new ArchiveError('Invalid archive file or size');
      }
      const data = await readFile(filename);
      if (data.length > archiveLimit) throw new ArchiveError('Archive exceeds the 64 MiB limit');
      await restoreArchive(db, JSON.parse(data.toString('utf8')));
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
