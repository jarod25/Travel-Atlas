import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { buildApp } from '../../apps/api/src/app';
import { createProviders } from '../../apps/api/src/providers';
import { runDay0Scenario } from '../smoke/day0-scenario.mjs';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL must target a disposable integration database');
const admin = postgres(url, { max: 1 });
const suffix = randomUUID().replaceAll('-', '');
const sourceName = 'atlas_live_' + suffix;
const restoreName = 'atlas_restore_' + suffix;
const created: string[] = [];

function connection(name: string) {
  const target = new URL(url!);
  target.pathname = '/' + name;
  return target.toString();
}

beforeAll(async () => {
  for (const name of [sourceName, restoreName]) {
    await admin`CREATE DATABASE ${admin(name)}`;
    created.push(name);
    const client = postgres(connection(name), { max: 1 });
    try {
      await migrate(drizzle(client), { migrationsFolder: 'packages/database/drizzle' });
    } finally {
      await client.end();
    }
  }
}, 60000);

afterAll(async () => {
  for (const name of created) await admin`DROP DATABASE ${admin(name)}`;
  await admin.end();
}, 60000);

// Encode synthetic fixture positions in the same format as a Valhalla response.
function polyline(points: { lon: number; lat: number }[]) {
  let result = '';
  let previous = [0, 0];
  for (const point of points) {
    const values = [point.lat, point.lon].map((value) => Math.round(value * 1e6));
    for (let i = 0; i < 2; i++) {
      const delta = values[i] - previous[i];
      let encoded = delta < 0 ? -delta * 2 - 1 : delta * 2;
      while (encoded >= 32) {
        result += String.fromCharCode((encoded % 32) + 95);
        encoded = Math.floor(encoded / 32);
      }
      result += String.fromCharCode(encoded + 63);
    }
    previous = values;
  }
  return result;
}

it('runs the Day 0 API, restart and restore workflow without public network calls', async () => {
  const calls: string[] = [];
  let failFirstRail = true;
  const providers = createProviders(
    {
      rail: 'https://rail.invalid/',
      valhalla: 'https://road.invalid/',
      photon: 'https://geo.invalid/',
    },
    async (url, init) => {
      const parsed = new URL(String(url));
      calls.push(parsed.hostname);
      if (parsed.hostname === 'rail.invalid') {
        expect(new Headers(init?.headers).get('User-Agent')).toContain('Travel-Atlas');
        expect(parsed.searchParams.get('profile')).toBe('tgv_all');
        if (failFirstRail) {
          failFirstRail = false;
          return new Response(null, { status: 503 });
        }
        const coordinates = parsed.searchParams.getAll('point').map((point) => {
          const [lat, lon] = point.split(',').map(Number);
          return [lon, lat];
        });
        // Deliberately synthetic geometry, not a real railway reconstruction.
        return Response.json({ paths: [{ points: { type: 'LineString', coordinates } }] });
      }
      if (parsed.hostname === 'road.invalid') {
        const input = JSON.parse(parsed.searchParams.get('json')!);
        expect(input.costing).toBe('pedestrian');
        return Response.json({ trip: { legs: [{ shape: polyline(input.locations) }] } });
      }
      if (parsed.hostname === 'geo.invalid') {
        return Response.json({
          features: [
            {
              geometry: { type: 'Point', coordinates: [7, 47] },
              properties: { name: 'Synthetic geocoder result' },
            },
          ],
        });
      }
      throw new Error('Unexpected provider');
    },
  );
  const manifest = await runDay0Scenario({
    databaseUrl: connection(sourceName),
    restoreUrl: connection(restoreName),
    providers,
    buildApp,
    expectFirstRailFailure: true,
  });
  expect(calls).toEqual([
    'rail.invalid',
    'rail.invalid',
    'rail.invalid',
    'road.invalid',
    'geo.invalid',
  ]);
  expect(manifest.tables.find((table: { name: string }) => table.name === 'visits')?.rows).toBe(8);
  expect(
    manifest.tables.find((table: { name: string }) => table.name === 'route_versions')?.rows,
  ).toBe(3);
  await expect(
    runDay0Scenario({
      databaseUrl: connection(sourceName),
      restoreUrl: connection(restoreName),
      providers,
      buildApp,
    }),
  ).rejects.toThrow('must be empty');
  expect(calls).toHaveLength(5);
  await expect(
    runDay0Scenario({
      databaseUrl: url,
      restoreUrl: connection(restoreName),
      providers,
      buildApp,
    }),
  ).rejects.toThrow('Only named disposable databases');
  expect(calls).toHaveLength(5);
}, 60000);
