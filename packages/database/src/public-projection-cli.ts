import { open, readFile, stat, unlink } from 'node:fs/promises';
import postgres from 'postgres';
import {
  PublicProjectionError,
  preparePublicSelection,
  streamPublicProjection,
} from './public-projection.js';

async function run() {
  const [selectionPath, output, ...extra] = process.argv.slice(2);
  const url = process.env.DATABASE_URL;
  if (process.env.ATLAS_PUBLIC_DRAFT !== '1' || !url || !selectionPath || !output || extra.length) {
    throw new PublicProjectionError(
      'Set ATLAS_PUBLIC_DRAFT=1 and DATABASE_URL; provide selection.json and private draft path',
    );
  }
  const info = await stat(selectionPath);
  if (!info.isFile() || info.size > 256 * 1024) {
    throw new PublicProjectionError('Invalid selection file');
  }
  const content = await readFile(selectionPath);
  if (content.length > 256 * 1024) throw new PublicProjectionError('Selection file is too large');
  let input: unknown;
  try {
    input = JSON.parse(content.toString('utf8'));
  } catch {
    throw new PublicProjectionError('Selection file must be JSON');
  }
  preparePublicSelection(input);
  const client = postgres(url, { max: 1 });
  try {
    const file = await open(output, 'wx', 0o600);
    let complete = false;
    try {
      for await (const chunk of streamPublicProjection(client, input)) {
        await file.writeFile(chunk);
      }
      await file.sync();
      complete = true;
    } finally {
      try {
        await file.close();
      } finally {
        if (!complete) await unlink(output);
      }
    }
    console.log('Private public-map draft created. Review exact geometry before any publication.');
  } finally {
    await client.end();
  }
}

try {
  await run();
} catch (error) {
  console.error(
    error instanceof PublicProjectionError ? error.message : 'Public draft operation failed.',
  );
  process.exitCode = 1;
}
