// Explicit, low-volume service acceptance only; use public geographic fixtures.
import assert from 'node:assert/strict';
import { buildApp } from '../../apps/api/dist/app.js';
import { createProviders } from '../../apps/api/dist/providers.js';
import { createAtlasStore } from '../../packages/database/dist/index.js';

if (process.env.ATLAS_LIVE_DISPOSABLE !== '1' || !process.env.DATABASE_URL) {
  throw new Error('Live routing requires a disposable database and explicit opt-in.');
}

const providers = createProviders({
  rail: process.env.OPENRAILROUTING_URL ?? 'https://routing.openrailrouting.org/',
  valhalla: process.env.VALHALLA_URL ?? 'https://valhalla1.openstreetmap.de/',
  photon: process.env.PHOTON_URL ?? 'https://photon.komoot.io/',
});
const store = createAtlasStore(process.env.DATABASE_URL);
const app = buildApp(store, providers);

async function call(method, url, payload, headers = {}) {
  const result = await app.inject({ method, url: '/api/v1' + url, payload, headers });
  assert.ok(result.statusCode >= 200 && result.statusCode < 300, result.body);
  return result.json();
}

async function route(label, from, to, transportMode) {
  const trip = await call('POST', '/trips', { title: 'Synthetic live smoke: ' + label });
  const day = await call('POST', '/trips/' + trip.id + '/days', {});
  const root = '/trips/' + trip.id + '/days/' + day.id;
  for (const coordinates of [from, to]) {
    const place = await call('POST', '/places/geocoded', {
      name: 'Public test coordinate',
      coordinates,
    });
    await call('POST', root + '/visits', { placeId: place.id });
  }
  const timeline = await call('GET', root + '/timeline');
  const leg = timeline.legs[0];
  await call(
    'PATCH',
    '/legs/' + leg.id,
    { transportMode },
    { 'If-Match': '"' + leg.revision + '"' },
  );
  const endpoint = '/legs/' + leg.id;
  const candidate = await call('POST', endpoint + '/route-proposals', { railProfile: 'tgv_all' });
  const pending = await call('GET', endpoint + '/routes');
  assert.equal(pending.versions.length, 0);
  assert.equal(pending.proposals.length, 1);
  assert.ok(pending.proposals[0].distanceMeters > 0);
  await call('POST', endpoint + '/route-proposals/' + candidate.id + '/review', {
    action: 'accept',
  });
  const accepted = await call('GET', endpoint + '/routes');
  assert.equal(accepted.versions.length, 1);
  assert.equal(accepted.versions[0].confidence, 'estimated');
  assert.equal(accepted.versions[0].id, accepted.selectedVersionId);
  console.log(label + ': live request, persistent proposal and acceptance passed');
}

// Public station coordinates: corrected Belfort point validated by the user
// in the provider browser response on 2026-12-09; not a historical GPS record.
// Walking coordinates are the documented Valhalla API example (Manhattan).
const cases = [
  ['Belfort-Montbeliard TGV to Strasbourg', [6.89755, 47.58587], [7.7343, 48.5852], 'train'],
  ['Strasbourg to CDG 2 TGV', [7.7343, 48.5852], [2.5716, 49.0045], 'train'],
  ['Valhalla pedestrian sample', [-73.991379, 40.73093], [-73.991562, 40.749706], 'walking'],
];

let failures = 0;
try {
  for (const args of cases) {
    try {
      await route(...args);
    } catch (error) {
      failures++;
      console.error(args[0] + ': ' + error.message);
    }
  }
  try {
    const results = await call('GET', '/providers/geocode?q=Strasbourg');
    assert.ok(results.length > 0);
    console.log('Photon: live geocode passed');
  } catch (error) {
    failures++;
    console.error('Photon: ' + error.message);
  }
  assert.equal(failures, 0, 'One or more public provider acceptance checks failed');
} finally {
  await app.close();
  await store.close();
}
