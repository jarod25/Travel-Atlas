import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { inspectDraft, publishDraft, withdrawPublication } from './publication.mjs';

const fixture = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [0, 0] },
      properties: {
        kind: 'visit',
        tripId: 'trip-1',
        tripLabel: 'Public synthetic data',
        locationConfidence: 'estimated',
      },
    },
  ],
};

it('requires exact reviewed bytes, rejects private exports, publishes and withdraws', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'atlas-publication-'));
  try {
    const publicDir = join(directory, 'published');
    await mkdir(publicDir);
    const source = join(directory, 'draft.geojson');
    const target = join(publicDir, 'published.geojson');
    const original = JSON.stringify(fixture);
    await writeFile(source, original);
    const approved = await inspectDraft(source);
    expect(approved).toMatchObject({ visits: 1, routes: 0, trips: ['Public synthetic data'] });
    await expect(publishDraft(source, publicDir, '')).rejects.toThrow('approved SHA-256');
    await expect(publishDraft(source, publicDir, '0'.repeat(64))).rejects.toThrow(
      'approved digest',
    );
    expect(await readdir(publicDir)).toEqual([]);
    await expect(publishDraft(source, publicDir, approved.sha256)).resolves.toBe(approved.sha256);
    expect(await readFile(target, 'utf8')).toBe(original);
    await writeFile(source, original + '\n');
    await expect(publishDraft(source, publicDir, approved.sha256)).rejects.toThrow(
      'approved digest',
    );
    const privateData = structuredClone(fixture);
    Object.assign(privateData.features[0].properties, { placeId: 'private' });
    await writeFile(source, JSON.stringify(privateData));
    await expect(inspectDraft(source)).rejects.toThrow('public projection');
    expect(await readFile(target, 'utf8')).toBe(original);
    expect(await readdir(publicDir)).toEqual(['published.geojson']);
    await expect(withdrawPublication(publicDir)).resolves.toBe(true);
    await expect(withdrawPublication(publicDir)).resolves.toBe(false);
    expect(await readdir(publicDir)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
