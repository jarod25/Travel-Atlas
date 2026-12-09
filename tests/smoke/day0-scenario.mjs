import assert from 'node:assert/strict';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { createAtlasStore } from '../../packages/database/dist/index.js';
import {
  archiveTables,
  exportArchive,
  restoreArchive,
} from '../../packages/database/dist/archive.js';

// Only public test station coordinates, verified against the provider on Dec 9.
// The test is synthetic; it does not recreate or certify a personal travel record.
const stations = {
  belfort: [6.89755, 47.58587],
  strasbourg: [7.7343, 48.5852],
  airport: [2.5716, 49.0045],
};

async function checkEmpty(url, prefix) {
  const client = postgres(url, { max: 1 });
  try {
    const [database] = await client`SELECT current_database() AS name`;
    assert.match(database.name, prefix, 'Only named disposable databases are accepted');
    for (const table of [...archiveTables, 'app_settings']) {
      const [row] = await client`SELECT EXISTS(SELECT 1 FROM public.${client(table)}) AS present`;
      assert.equal(row.present, false, 'Disposable database must be empty: ' + table);
    }
  } finally {
    await client.end();
  }
}

function open(databaseUrl, providers, buildApp) {
  const store = createAtlasStore(databaseUrl);
  const app = buildApp(store, providers);
  return {
    async call(method, path, payload, headers = {}, expectedStatus) {
      const result = await app.inject({ method, url: '/api/v1' + path, payload, headers });
      assert.ok(
        expectedStatus === undefined
          ? result.statusCode >= 200 && result.statusCode < 300
          : result.statusCode === expectedStatus,
        method + ' ' + path + ': ' + result.statusCode + ' ' + result.body,
      );
      return result.json();
    },
    async close() {
      try {
        await app.close();
      } finally {
        await store.close();
      }
    },
  };
}

async function routeLeg(call, leg, mode, expectFailure = false) {
  const path = '/legs/' + leg.id;
  await call('PATCH', path, { transportMode: mode }, { 'If-Match': '"' + leg.revision + '"' });
  const parameters = mode === 'train' ? { railProfile: 'tgv_all' } : {};
  if (expectFailure) {
    // Only enabled by the synthetic acceptance test; no retries against live services.
    await call('POST', path + '/route-proposals', parameters, {}, 502);
    const failed = await call('GET', path + '/routes');
    assert.equal(failed.versions.length, 0);
    assert.equal(failed.proposals.length, 0);
    assert.equal(failed.selectedVersionId, null);
    const map = await call('GET', '/explore/geojson');
    assert.equal(map.features.filter((feature) => feature.properties.kind === 'route').length, 0);
  }
  const proposal = await call('POST', path + '/route-proposals', parameters);
  const routes = await call('GET', path + '/routes');
  assert.equal(routes.versions.length, 0);
  assert.equal(routes.proposals.length, 1);
  assert.equal(routes.proposals[0].status, 'pending');
  assert.ok(routes.proposals[0].distanceMeters > 0);
  return { legId: leg.id, proposalId: proposal.id, path };
}

async function accept(call, pending) {
  await call('POST', pending.path + '/route-proposals/' + pending.proposalId + '/review', {
    action: 'accept',
  });
  const routes = await call('GET', pending.path + '/routes');
  assert.equal(routes.versions.length, 1);
  assert.equal(routes.versions[0].confidence, 'estimated');
  assert.equal(routes.versions[0].id, routes.selectedVersionId);
  assert.equal(routes.proposals[0].status, 'accepted');
  assert.ok(routes.versions[0].distanceMeters > 0);
}

/**
 * Common acceptance scenario for opt-in live providers and CI synthetic providers.
 * Requires two already-migrated, dedicated, empty databases. Does not drop anything.
 */
export async function runDay0Scenario({
  databaseUrl,
  restoreUrl,
  providers,
  buildApp,
  log = () => {},
  expectFirstRailFailure = false,
}) {
  assert.ok(databaseUrl && restoreUrl, 'Two disposable database URLs are required');
  assert.notEqual(databaseUrl, restoreUrl);
  await checkEmpty(databaseUrl, /^atlas_live_[a-z0-9_]+$/);
  await checkEmpty(restoreUrl, /^atlas_restore_[a-z0-9_]+$/);
  let session = open(databaseUrl, providers, buildApp);
  const call = (...args) => session.call(...args);
  try {
    const trip = await call('POST', '/trips', { title: 'Synthetic Day 0 acceptance' });
    const day = await call('POST', '/trips/' + trip.id + '/days', {});
    const root = '/trips/' + trip.id + '/days/' + day.id;
    const belfort = await call('POST', '/places/geocoded', {
      name: 'Public rail test station A',
      coordinates: stations.belfort,
    });
    const strasbourg = await call('POST', '/places/geocoded', {
      name: 'Public rail test station B',
      coordinates: stations.strasbourg,
    });
    const airport = await call('POST', '/places/geocoded', {
      name: 'Public rail test station C',
      coordinates: stations.airport,
    });
    const stop = await call('POST', '/places', { name: 'Synthetic unknown local stop' });
    const hotel = await call('POST', '/places', { name: 'Synthetic unknown final stop' });
    for (const place of [belfort, strasbourg, stop, strasbourg, airport, hotel]) {
      await call('POST', root + '/visits', { placeId: place.id });
    }
    const before = await call('GET', root + '/timeline');
    assert.equal(before.visits.length, 6);
    assert.equal(before.legs.length, 5);
    assert.equal(before.visits[1].placeId, before.visits[3].placeId);
    assert.notEqual(before.visits[1].id, before.visits[3].id);
    assert.equal(before.visits[2].placeLocation, null);
    assert.equal(before.visits[5].placeLocation, null);
    const findLeg = (from, to) => {
      const leg = before.legs.find(
        (item) =>
          item.fromVisitId === before.visits[from].id && item.toVisitId === before.visits[to].id,
      );
      assert.ok(leg, 'Missing expected Leg');
      return leg;
    };
    const first = await routeLeg(call, findLeg(0, 1), 'train', expectFirstRailFailure);
    log('Belfort–Strasbourg: calculated and persisted pending proposal');
    const second = await routeLeg(call, findLeg(3, 4), 'train');
    log('Strasbourg–CDG: calculated and persisted pending proposal');
    const pendingMap = await call('GET', '/explore/geojson');
    assert.equal(
      pendingMap.features.filter((feature) => feature.properties.kind === 'route').length,
      0,
    );

    // Restart the API/store with a fresh database connection, not just a browser refresh.
    await session.close();
    session = open(databaseUrl, providers, buildApp);
    for (const pending of [first, second]) {
      const history = await call('GET', pending.path + '/routes');
      assert.equal(history.proposals[0].id, pending.proposalId);
      assert.equal(history.proposals[0].status, 'pending');
      await accept(call, pending);
    }

    const after = await call('GET', root + '/timeline');
    assert.equal(after.visits.length, 6);
    for (const leg of after.legs) {
      assert.equal(leg.movementConfidence, 'unknown');
      assert.equal(leg.departureLocalTime, null);
      assert.equal(leg.arrivalLocalTime, null);
      if (![first.legId, second.legId].includes(leg.id)) {
        assert.equal(leg.transportMode, null);
        const history = await call('GET', '/legs/' + leg.id + '/routes');
        assert.equal(history.versions.length, 0);
      }
    }
    const map = await call('GET', '/explore/geojson');
    const routes = map.features.filter((feature) => feature.properties.kind === 'route');
    assert.equal(routes.length, 2);
    assert.ok(routes.every((feature) => feature.properties.confidence === 'estimated'));
    log('Repeated Place, unknown stops, API restart and both estimated routes verified');

    // Separate documented walking fixture; never infer the unknown local connections.
    const walk = await call('POST', '/trips', { title: 'Synthetic pedestrian acceptance' });
    const walkDay = await call('POST', '/trips/' + walk.id + '/days', {});
    const walkRoot = '/trips/' + walk.id + '/days/' + walkDay.id;
    for (const coordinates of [
      [-73.991379, 40.73093],
      [-73.991562, 40.749706],
    ]) {
      const place = await call('POST', '/places/geocoded', {
        name: 'Public walking point',
        coordinates,
      });
      await call('POST', walkRoot + '/visits', { placeId: place.id });
    }
    const timeline = await call('GET', walkRoot + '/timeline');
    await accept(call, await routeLeg(call, timeline.legs[0], 'walking'));
    log('Valhalla pedestrian route accepted as estimated');
    const geocoded = await call('GET', '/providers/geocode?q=Strasbourg');
    assert.ok(geocoded.length > 0);
    log('Photon lookup returned candidates; no Visit was inferred');
  } finally {
    await session.close();
  }

  const source = postgres(databaseUrl, { max: 1 });
  const destination = postgres(restoreUrl, { max: 1 });
  try {
    const archive = await exportArchive(drizzle(source));
    await restoreArchive(drizzle(destination), archive);
    const restored = await exportArchive(drizzle(destination));
    assert.deepEqual(restored.tables, archive.tables);
    assert.deepEqual(restored.manifest.tables, archive.manifest.tables);
    log('Full native archive round-trip verified in separate database');
    return archive.manifest;
  } finally {
    await Promise.all([source.end(), destination.end()]);
  }
}
