import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parsePublicMap } from '../src/public-data.ts';

const byteLimit = 16 * 1024 * 1024;
const publicFilename = 'published.geojson';

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readDraft(source) {
  const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > byteLimit) throw new Error('Invalid public draft size');
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error('Public draft changed while reading');
    const content = bytes.subarray(0, offset);
    const map = parsePublicMap(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)),
    );
    return { content, map, sha256: digest(content) };
  } finally {
    await file.close();
  }
}

export async function inspectDraft(source) {
  const { map, content, sha256 } = await readDraft(source);
  const labels = new Map();
  let visits = 0;
  let routes = 0;
  for (const feature of map.features) {
    const properties = feature.properties;
    labels.set(properties.tripId, properties.tripLabel);
    if (properties.kind === 'visit') visits++;
    else routes++;
  }
  return {
    sha256,
    bytes: content.length,
    visits,
    routes,
    trips: [...labels.values()],
  };
}

async function publicationTarget(directory) {
  if (!directory) throw new Error('A dedicated publication directory is required');
  const root = await realpath(directory);
  if (!(await stat(root)).isDirectory()) throw new Error('Invalid publication directory');
  return join(root, publicFilename);
}

/** Publish exactly the reviewed bytes, never a database connection or native archive. */
export async function publishDraft(source, directory, approvedDigest) {
  if (!/^[a-f0-9]{64}$/.test(approvedDigest ?? '')) {
    throw new Error('An explicitly approved SHA-256 digest is required');
  }
  const target = await publicationTarget(directory);
  const sourcePath = await realpath(source);
  if (dirname(sourcePath) === dirname(target)) {
    throw new Error('Keep private drafts outside the publication directory');
  }
  const { content, sha256 } = await readDraft(source);
  if (sha256 !== approvedDigest) throw new Error('Draft does not match the approved digest');

  // Only the fixed publication filename is served by the reverse proxy.
  const temporary = join(dirname(target), '.' + randomUUID() + '.tmp');
  const file = await open(temporary, 'wx', 0o600);
  let replaced = false;
  try {
    try {
      await file.writeFile(content);
      await file.chmod(0o644);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, target);
    replaced = true;
  } finally {
    if (!replaced) await unlink(temporary).catch(() => undefined);
  }
  return sha256;
}

export async function withdrawPublication(directory) {
  const target = await publicationTarget(directory);
  try {
    await unlink(target);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function run() {
  const [operation, source, approvedDigest, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('Too many arguments');
  if (operation === 'inspect' && source && !approvedDigest) {
    console.log(JSON.stringify(await inspectDraft(source), null, 2));
    return;
  }
  if (process.env.ATLAS_PUBLIC_PUBLISH !== '1' || process.env.ATLAS_ENVIRONMENT !== 'production') {
    throw new Error('Publication requires explicit production opt-in');
  }
  const directory = process.env.ATLAS_PUBLICATION_DIR;
  if (operation === 'publish' && source && approvedDigest) {
    console.log('Published SHA-256: ' + (await publishDraft(source, directory, approvedDigest)));
  } else if (operation === 'withdraw' && !source && !approvedDigest) {
    console.log((await withdrawPublication(directory)) ? 'Publication withdrawn' : 'Not published');
  } else {
    throw new Error('Use inspect <draft>, publish <draft> <approved-sha256>, or withdraw');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await run();
  } catch (error) {
    console.error('Publication operation failed: ' + (error?.message ?? 'Unknown error'));
    process.exitCode = 1;
  }
}
