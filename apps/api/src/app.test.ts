import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { AtlasStore } from '@travel-atlas/database';
import { ExploreBudgetError } from '@travel-atlas/database';
import { createProviders } from './providers.js';

const tripId = '11111111-1111-4111-8111-111111111111';
const dayId = '22222222-2222-4222-8222-222222222222';
const visitId = '33333333-3333-4333-8333-333333333333';

function stub(): AtlasStore {
  return {
    exportArchive: async () => {
      throw new Error('Unexpected archive export');
    },
    analyzeGeoJson: async () => {
      throw new Error('Unexpected import analysis');
    },
    confirmGeoJson: async () => {
      throw new Error('Unexpected import confirmation');
    },
    routeInput: async () => null,
    listRoutes: async () => null,
    selectRouteVersion: async () => ({ status: 'missing' }),
    saveCandidate: async () => ({ status: 'stale' }),
    reviewCandidate: async () => ({ status: 'missing' }),
    listTrips: async () => [{ id: tripId, title: 'Synthetic' }],
    createTrip: async (title: string) => ({ id: tripId, title }),
    editTrip: async (id: string, revision: number) => ({
      status: 'conflict',
      currentRevision: revision + 1,
    }),
    getTrip: async (id: string) => (id === tripId ? { id, title: 'Synthetic' } : null),
    listDays: async (id: string) => (id === tripId ? [] : null),
    listCombinedDays: async () => [],
    createDay: async (id: string, localDate: string | null) =>
      id === tripId ? { id: dayId, tripId: id, localDate } : null,
    archiveDay: async (id: string, dayId: string, revision: number) => ({
      status: 'conflict',
      currentRevision: revision + 1,
    }),
    editDay: async (id: string, dayId: string, revision: number) => ({
      status: 'conflict',
      currentRevision: revision + 1,
    }),
    getTimeline: async (id: string, day: string) =>
      id === tripId && day === dayId ? { visits: [], legs: [] } : null,
    listPlaces: async () => [],
    getLegEndpointCoordinates: async () => null,
    createPlace: async (name: string) => ({ id: 'new-place', name }),
    updatePlace: async (id: string, revision: number) => ({
      status: 'conflict',
      currentRevision: revision + 1,
    }),
    addVisit: async () => ({ visit: { id: visitId }, draftLeg: null }),
    reorderVisits: async () => ({ changed: true }),
    archiveVisit: async () => ({ archivedVisitId: visitId }),
    listArchivedVisits: async () => [],
    restoreVisit: async () => ({ restoredVisitId: visitId }),
    editVisitPlace: async (id: string, day: string, visit: string, revision: number) => ({
      status: 'conflict',
      currentRevision: revision + 1,
    }),
    updateLeg: async (id: string, revision: number) => ({
      status: 'conflict',
      currentRevision: revision + 1,
    }),
    connectDays: async () => ({ status: 'invalid', reason: 'Synthetic conflict' }),
    connectTrips: async () => ({ status: 'invalid', reason: 'Synthetic conflict' }),
    disconnectTrips: async () => ({ status: 'invalid', reason: 'Synthetic conflict' }),
    disconnectDays: async () => ({ status: 'invalid', reason: 'Synthetic conflict' }),
    getExplore: async () => ({ type: 'FeatureCollection', features: [] }),
    getRouteTile: async () => ({ status: 'ok', data: Buffer.from([1, 2, 3]) }),
    streamExploreExport: async function* () {
      yield '{"type":"FeatureCollection","features":[]}';
    },
    close: async () => undefined,
  };
}

describe('Trip API', () => {
  it('keeps the health check available without database access', async () => {
    const app = buildApp();
    try {
      const response = await app.inject({ method: 'GET', url: '/health' });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
  it('creates a trip with a validated title', async () => {
    const app = buildApp(stub());
    try {
      const valid = await app.inject({
        method: 'POST',
        url: '/api/v1/trips',
        payload: { title: ' Synthetic ' },
      });
      expect(valid.statusCode).toBe(201);
      expect(valid.json().title).toBe('Synthetic');
      const bad = await app.inject({
        method: 'POST',
        url: '/api/v1/trips',
        payload: { title: '' },
      });
      expect(bad.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
  it('validates UUIDs, lists days and preserves absent dates', async () => {
    const app = buildApp(stub());
    try {
      expect(
        (await app.inject({ method: 'GET', url: '/api/v1/trips/not-a-uuid' })).statusCode,
      ).toBe(400);
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/trips/${tripId}/days`,
        payload: {},
      });
      expect(response.statusCode).toBe(201);
      expect(response.json().localDate).toBeNull();
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/trips/44444444-4444-4444-8444-444444444444/days',
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
    }
  });
  it('creates visits through one store operation, never in the UI', async () => {
    const app = buildApp(stub());
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/trips/${tripId}/days/${dayId}/visits`,
        payload: {},
      });
      expect(response.statusCode).toBe(201);
      expect(response.json().draftLeg).toBeNull();
      const invalid = await app.inject({
        method: 'POST',
        url: `/api/v1/trips/${tripId}/days/${dayId}/reorder`,
        payload: { visitIds: [visitId, visitId] },
      });
      expect(invalid.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('Explicit day disconnection API', () => {
  it('requires a Leg revision and refuses invalid disconnects', async () => {
    const app = buildApp(stub());
    const url = `/api/v1/trips/${tripId}/disconnect-days`;
    const payload = { fromDayId: dayId, toDayId: visitId, legId: visitId };
    try {
      const missing = await app.inject({ method: 'POST', url, payload });
      expect(missing.statusCode).toBe(428);
      const invalid = await app.inject({
        method: 'POST',
        url,
        payload,
        headers: { 'if-match': '"1"' },
      });
      expect(invalid.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });
});

describe('Leg optimistic locking API', () => {
  it('requires If-Match and rejects conflicting revisions', async () => {
    const app = buildApp(stub());
    try {
      const url = `/api/v1/legs/${visitId}`;
      expect(
        (await app.inject({ method: 'PATCH', url, payload: { transportMode: 'train' } }))
          .statusCode,
      ).toBe(428);
      const conflict = await app.inject({
        method: 'PATCH',
        url,
        payload: { transportMode: 'train' },
        headers: { 'if-match': '"1"' },
      });
      expect(conflict.statusCode).toBe(412);
      expect(conflict.headers.etag).toBe('"2"');
    } finally {
      await app.close();
    }
  });
});

describe('Place coordinate API', () => {
  it('validates bounds and requires Unknown when coordinates are null', async () => {
    const app = buildApp(stub());
    const url = `/api/v1/places/${visitId}`;
    try {
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url,
            payload: { coordinates: [200, 0], confidence: 'estimated' },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url,
            payload: { coordinates: null, confidence: 'confirmed' },
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('Trip metadata API', () => {
  it('enforces optimistic revision and rejects blank titles', async () => {
    const app = buildApp(stub());
    const url = `/api/v1/trips/${tripId}`;
    try {
      expect(
        (await app.inject({ method: 'PATCH', url, payload: { title: 'Changed' } })).statusCode,
      ).toBe(428);
      const conflict = await app.inject({
        method: 'PATCH',
        url,
        headers: { 'if-match': '"1"' },
        payload: { isArchived: true },
      });
      expect(conflict.statusCode).toBe(412);
      expect(conflict.headers.etag).toBe('"2"');
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url,
            headers: { 'if-match': '"1"' },
            payload: { title: ' ' },
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('Trip day revision API', () => {
  it('requires an optimistic revision for calendar dates', async () => {
    const app = buildApp(stub());
    const url = `/api/v1/trips/${tripId}/days/${dayId}`;
    try {
      expect(
        (await app.inject({ method: 'PATCH', url, payload: { localDate: null } })).statusCode,
      ).toBe(428);
      const stale = await app.inject({
        method: 'PATCH',
        url,
        headers: { 'if-match': '"1"' },
        payload: { localDate: '2026-09-12' },
      });
      expect(stale.statusCode).toBe(412);
      expect(stale.headers.etag).toBe('"2"');
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url,
            headers: { 'if-match': '"1"' },
            payload: { localDate: 'not a date' },
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('Explicit day connections API', () => {
  it('validates day UUIDs and reports a domain conflict', async () => {
    const app = buildApp(stub());
    try {
      const path = `/api/v1/trips/${tripId}/connect-days`;
      expect(
        (
          await app.inject({
            method: 'POST',
            url: path,
            payload: { fromDayId: 'invalid', toDayId: dayId },
          })
        ).statusCode,
      ).toBe(400);
      const blocked = await app.inject({
        method: 'POST',
        url: path,
        payload: { fromDayId: dayId, toDayId: visitId },
      });
      expect(blocked.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });
});

describe('Day archive optimistic locking API', () => {
  it('validates the request and rejects stale revisions', async () => {
    const app = buildApp(stub());
    const url = `/api/v1/trips/${tripId}/days/${dayId}/archive`;
    try {
      expect(
        (await app.inject({ method: 'PATCH', url, payload: { isArchived: true } })).statusCode,
      ).toBe(428);
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url,
            headers: { 'if-match': '"1"' },
            payload: { isArchived: 'yes' },
          })
        ).statusCode,
      ).toBe(400);
      const stale = await app.inject({
        method: 'PATCH',
        url,
        headers: { 'if-match': '"1"' },
        payload: { isArchived: true },
      });
      expect(stale.statusCode).toBe(412);
      expect(stale.headers.etag).toBe('"2"');
    } finally {
      await app.close();
    }
  });
});

describe('Existing Visit Place correction API', () => {
  it('requires If-Match and validates the proposed Place identifier', async () => {
    const app = buildApp(stub());
    const url = `/api/v1/trips/${tripId}/days/${dayId}/visits/${visitId}`;
    try {
      const missing = await app.inject({
        method: 'PATCH',
        url,
        payload: { placeId: null },
      });
      expect(missing.statusCode).toBe(428);
      const badPlace = await app.inject({
        method: 'PATCH',
        url,
        headers: { 'if-match': '"1"' },
        payload: { placeId: 'not-a-uuid' },
      });
      expect(badPlace.statusCode).toBe(400);
      const conflict = await app.inject({
        method: 'PATCH',
        url,
        headers: { 'if-match': '"1"' },
        payload: { placeId: null },
      });
      expect(conflict.statusCode).toBe(412);
      expect(conflict.headers.etag).toBe('"2"');
    } finally {
      await app.close();
    }
  });
});

describe('Place revisions API', () => {
  it('requires an If-Match revision and rejects stale updates', async () => {
    const app = buildApp(stub());
    const url = '/api/v1/places/44444444-4444-4444-8444-444444444444';
    const payload = { coordinates: [1, 2], confidence: 'estimated' };
    try {
      const missing = await app.inject({ method: 'PATCH', url, payload });
      expect(missing.statusCode).toBe(428);
      const conflict = await app.inject({
        method: 'PATCH',
        url,
        payload,
        headers: { 'if-match': '"1"' },
      });
      expect(conflict.statusCode).toBe(412);
      expect(conflict.headers.etag).toBe('"2"');
    } finally {
      await app.close();
    }
  });
});

describe('Archived Trip timeline HTTP errors', () => {
  it('returns 409 rather than 500 for all archived Trip Visit writes', async () => {
    const store = stub();
    store.addVisit = async () => {
      throw new Error('Trip is archived');
    };
    store.reorderVisits = async () => {
      throw new Error('Trip is archived');
    };
    store.archiveVisit = async () => {
      throw new Error('Trip is archived');
    };
    const app = buildApp(store);
    const root = `/api/v1/trips/${tripId}/days/${dayId}`;
    try {
      const create = await app.inject({ method: 'POST', url: `${root}/visits`, payload: {} });
      const reorder = await app.inject({
        method: 'POST',
        url: `${root}/reorder`,
        payload: { visitIds: [visitId] },
      });
      const archive = await app.inject({
        method: 'DELETE',
        url: `${root}/visits/${visitId}`,
      });
      for (const response of [create, reorder, archive]) {
        expect(response.statusCode).toBe(409);
        expect(response.json().error).toBe('Trip is archived');
      }
    } finally {
      await app.close();
    }
  });
});

describe('Nullable Leg calendar fields', () => {
  it('stores JSON null dates and times as null rather than an empty PostgreSQL string', async () => {
    const store = stub();
    let received: unknown;
    store.updateLeg = async (_id, _revision, changes) => {
      received = changes;
      return { status: 'conflict', currentRevision: 2 };
    };
    const app = buildApp(store);
    try {
      const response = await app.inject({
        method: 'PATCH',
        url: `/api/v1/legs/${visitId}`,
        headers: { 'if-match': '"1"' },
        payload: {
          transportMode: 'train',
          departureLocalDate: null,
          departureLocalTime: null,
          arrivalLocalDate: null,
          arrivalLocalTime: null,
        },
      });
      expect(response.statusCode).toBe(412);
      expect(received).toMatchObject({
        departureLocalDate: null,
        departureLocalTime: null,
        arrivalLocalDate: null,
        arrivalLocalTime: null,
      });
    } finally {
      await app.close();
    }
  });
});

describe('Provider routing API', () => {
  it('never calls external routing without persisted endpoints', async () => {
    const app = buildApp(
      stub(),
      createProviders({ rail: '', valhalla: '', photon: '' }, async () => {
        throw new Error('Unexpected external request');
      }),
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/legs/${visitId}/route-proposals`,
        payload: {},
      });
      expect(response.statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });

  it('persists provider geometry only after a successful calculation', async () => {
    const store = stub();
    store.routeInput = async () => ({
      legId: visitId,
      fromVisitId: 'a',
      toVisitId: 'b',
      fromPlaceId: 'a',
      toPlaceId: 'b',
      transportMode: 'train',
      from: [7, 47],
      to: [8, 48],
    });
    const geometry = {
      type: 'LineString',
      coordinates: [
        [7, 47],
        [7.5, 47.5],
        [8, 48],
      ],
    };
    let saved = false;
    store.saveCandidate = async (_input, candidate) => {
      expect(candidate.geometry).toEqual(geometry);
      expect(candidate.profile).toBe('tgv_all');
      saved = true;
      return { status: 'ok', id: visitId };
    };
    const providers = createProviders(
      { rail: 'https://rail.invalid/', valhalla: '', photon: '' },
      async () => Response.json({ paths: [{ points: geometry }] }),
    );
    const app = buildApp(store, providers);
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/legs/${visitId}/route-proposals`,
        payload: { railProfile: 'tgv_all' },
      });
      expect(response.statusCode).toBe(200);
      expect(saved).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('Historical route selection', () => {
  it('requires a revision and reports a stale edit without selecting a version', async () => {
    const store = stub();
    store.selectRouteVersion = async (_id, _version, revision) => ({
      status: 'conflict',
      currentRevision: revision + 1,
    });
    const app = buildApp(store);
    try {
      const url = `/api/v1/legs/${visitId}/selected-route`;
      const payload = { versionId: dayId };
      const missing = await app.inject({ method: 'PATCH', url, payload });
      expect(missing.statusCode).toBe(428);
      const stale = await app.inject({
        method: 'PATCH',
        url,
        payload,
        headers: { 'if-match': '"1"' },
      });
      expect(stale.statusCode).toBe(412);
      expect(stale.headers.etag).toBe('"2"');
    } finally {
      await app.close();
    }
  });
});

describe('GeoJSON import API', () => {
  it('inspects valid geometry without touching persistent data', async () => {
    const app = buildApp(stub());
    try {
      const document = {
        type: 'Feature',
        properties: null,
        geometry: { type: 'Point', coordinates: [0, 0] },
      };
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/geojson/inspect',
        payload: { document },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()[0]).toMatchObject({ kind: 'point', geometry: document.geometry });
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/v1/geojson/inspect',
        payload: { document: {} },
      });
      expect(invalid.statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });
});

describe('Native archive API', () => {
  it('downloads private data without caching and exposes no active-database restore', async () => {
    const store = stub();
    const archive = {
      manifest: {
        format: 'travel-atlas' as const,
        version: 1 as const,
        media: 'no-files' as const,
        createdAt: '2026-12-09T00:00:00.000Z',
        tables: [],
      },
      tables: {} as Awaited<ReturnType<AtlasStore['exportArchive']>>['tables'],
    };
    store.exportArchive = async () => archive;
    const app = buildApp(store);
    try {
      const response = await app.inject('/api/v1/archives/native');
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['content-disposition']).toContain('attachment');
      expect(response.json()).toEqual(archive);
      expect(response.body).toBe(JSON.stringify(archive));
      // inject may observe the completed response before the stream handler's
      // finally block releases its admission slot. Preserve the real guard.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const invalid = await app.inject({
        method: 'POST',
        url: '/api/v1/archives/verify',
        payload: archive,
      });
      expect(invalid.statusCode).toBe(422);
      expect(invalid.headers['cache-control']).toBe('no-store');
      const restore = await app.inject({
        method: 'POST',
        url: '/api/v1/archives/restore',
        payload: {},
      });
      expect(restore.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('Explore scope API', () => {
  it('forwards a valid trip scope and rejects an invalid scope', async () => {
    const scopes: Array<string | undefined> = [];
    const store = stub();
    store.getExplore = async (scope) => {
      scopes.push(scope);
      return { type: 'FeatureCollection', features: [] };
    };
    const app = buildApp(store);
    try {
      expect((await app.inject('/api/v1/explore/geojson')).statusCode).toBe(200);
      expect((await app.inject('/api/v1/explore/geojson?tripId=' + tripId)).statusCode).toBe(200);
      expect((await app.inject('/api/v1/explore/geojson?tripId=invalid')).statusCode).toBe(400);
      expect(scopes).toEqual([undefined, tripId]);
    } finally {
      await app.close();
    }
  });
});

describe('Heavy read admission budget', () => {
  it('reserves route calculation and persistence capacity before contacting the provider', async () => {
    const store = stub();
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let providerCalls = 0;
    let inputCalls = 0;
    store.routeInput = async () => {
      inputCalls++;
      return {
        legId: visitId,
        fromVisitId: 'a',
        toVisitId: 'b',
        fromPlaceId: 'a',
        toPlaceId: 'b',
        transportMode: 'train',
        from: [7, 47],
        to: [8, 48],
      };
    };
    store.saveCandidate = async () => {
      start();
      await blocked;
      return { status: 'ok', id: visitId };
    };
    const providers = createProviders(
      { rail: 'https://rail.invalid/', valhalla: '', photon: '' },
      async () => {
        providerCalls++;
        return Response.json({
          paths: [
            {
              points: {
                type: 'LineString',
                coordinates: [
                  [7, 47],
                  [8, 48],
                ],
              },
            },
          ],
        });
      },
    );
    const app = buildApp(store, providers);
    const calculate = () =>
      app.inject({
        method: 'POST',
        url: `/api/v1/legs/${visitId}/route-proposals`,
        payload: {},
      });
    const first = calculate().then((response) => response);
    try {
      await started;
      const refused = await calculate();
      expect(refused.statusCode).toBe(503);
      expect(refused.headers['retry-after']).toBe('2');
      expect((await app.inject('/api/v1/explore/geojson')).statusCode).toBe(503);
      expect((await app.inject('/api/v1/archives/native')).statusCode).toBe(503);
      expect((await app.inject('/health')).statusCode).toBe(200);
      expect(inputCalls).toBe(1);
      expect(providerCalls).toBe(1);
      release();
      expect((await first).statusCode).toBe(200);
      expect((await calculate()).statusCode).toBe(200);
      expect(providerCalls).toBe(2);
    } finally {
      release();
      await first;
      await app.close();
    }
  });

  it('releases route capacity after a provider refusal', async () => {
    const store = stub();
    store.routeInput = async () => ({
      legId: visitId,
      fromVisitId: 'a',
      toVisitId: 'b',
      fromPlaceId: 'a',
      toPlaceId: 'b',
      transportMode: 'train',
      from: [7, 47],
      to: [8, 48],
    });
    const providers = createProviders(
      { rail: 'https://rail.invalid/', valhalla: '', photon: '' },
      async () => new Response(null, { status: 503 }),
    );
    const app = buildApp(store, providers);
    try {
      const failed = await app.inject({
        method: 'POST',
        url: `/api/v1/legs/${visitId}/route-proposals`,
        payload: {},
      });
      expect(failed.statusCode).toBe(502);
      expect((await app.inject('/api/v1/explore/geojson')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('rejects overlapping full reads without calling the database and keeps health available', async () => {
    const store = stub();
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    store.getExplore = async () => {
      calls++;
      if (calls === 1) {
        start();
        await blocked;
      }
      return { type: 'FeatureCollection', features: [] };
    };
    const app = buildApp(store);
    const first = app.inject('/api/v1/explore/geojson').then((response) => response);
    try {
      await started;
      const second = await app.inject('/api/v1/explore/geojson');
      expect(second.statusCode).toBe(503);
      expect(second.headers['retry-after']).toBe('2');
      expect(calls).toBe(1);
      expect((await app.inject('/api/v1/archives/native')).statusCode).toBe(503);
      const verify = await app.inject({
        method: 'POST',
        url: '/api/v1/archives/verify',
        headers: { 'content-type': 'application/json' },
        payload: '{invalid',
      });
      // Invalid JSON would normally return 400; admission precedes parsing.
      expect(verify.statusCode).toBe(503);
      expect(verify.headers['retry-after']).toBe('2');
      for (const operation of ['inspect', 'analyze', 'confirm']) {
        const refused = await app.inject({
          method: 'POST',
          url: '/api/v1/geojson/' + operation,
          headers: { 'content-type': 'application/json' },
          payload: '{invalid',
        });
        expect(refused.statusCode).toBe(503);
      }
      expect((await app.inject('/health')).statusCode).toBe(200);
      release();
      expect((await first).statusCode).toBe(200);
      expect((await app.inject('/api/v1/explore/geojson')).statusCode).toBe(200);
      expect(calls).toBe(2);
    } finally {
      release();
      await first;
      await app.close();
    }
  });

  it('releases a slot when a handler fails', async () => {
    const store = stub();
    let calls = 0;
    store.getExplore = async () => {
      calls++;
      if (calls === 1) throw new Error('Synthetic read failure');
      return { type: 'FeatureCollection', features: [] };
    };
    const app = buildApp(store);
    try {
      expect((await app.inject('/api/v1/explore/geojson')).statusCode).toBe(500);
      expect((await app.inject('/api/v1/explore/geojson')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe('Display route tile API', () => {
  it('validates tile indices and filters and serves binary data without public caching', async () => {
    const store = stub();
    const queries: unknown[] = [];
    store.getRouteTile = async (query) => {
      queries.push(query);
      return { status: 'ok', data: Buffer.from([1, 2, 3]) };
    };
    const app = buildApp(store);
    try {
      const url = '/api/v1/explore/routes/tiles/6/32/31';
      const response = await app.inject(url + '?confidence=estimated&tripId=' + tripId);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('application/vnd.mapbox-vector-tile');
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.rawPayload).toEqual(Buffer.from([1, 2, 3]));
      expect(queries).toEqual([{ z: 6, x: 32, y: 31, tripId, confidence: 'estimated' }]);
      expect((await app.inject('/api/v1/explore/routes/tiles/6/64/0')).statusCode).toBe(400);
      expect((await app.inject('/api/v1/explore/routes/tiles/4/0/0')).statusCode).toBe(400);
      expect((await app.inject(url + '?confidence=invalid')).statusCode).toBe(400);
      expect(queries).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('refuses oversized tiles instead of sending silently truncated geometry', async () => {
    const store = stub();
    store.getRouteTile = async () => ({ status: 'too_large' });
    const app = buildApp(store);
    try {
      expect((await app.inject('/api/v1/explore/routes/tiles/6/32/31')).statusCode).toBe(413);
    } finally {
      await app.close();
    }
  });
});

describe('Exact streaming GeoJSON export API', () => {
  it('streams one attachment, forwards filters and rejects invalid queries', async () => {
    const store = stub();
    const queries: unknown[] = [];
    store.streamExploreExport = async function* (query) {
      queries.push(query);
      yield '{"type":"FeatureCollection","features":[';
      yield ']}';
    };
    const app = buildApp(store);
    try {
      const url = '/api/v1/explore/export.geojson';
      const result = await app.inject(url + '?tripId=' + tripId + '&confidence=estimated');
      expect(result.statusCode).toBe(200);
      expect(result.headers['content-type']).toContain('application/geo+json');
      expect(result.headers['content-disposition']).toContain('attachment');
      expect(result.headers['cache-control']).toBe('private, no-store');
      expect(result.json()).toEqual({ type: 'FeatureCollection', features: [] });
      expect(queries).toEqual([{ tripId, confidence: 'estimated' }]);
      expect((await app.inject(url + '?tripId=invalid')).statusCode).toBe(400);
      expect(queries).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});

describe('Interactive map budget', () => {
  it('responds with 413 and releases the read slot after refusal', async () => {
    const store = stub();
    store.getExplore = async (_tripId, overview) => {
      if (!overview) throw new ExploreBudgetError();
      return { type: 'FeatureCollection', features: [] };
    };
    const app = buildApp(store);
    try {
      const refused = await app.inject('/api/v1/explore/geojson');
      expect(refused.statusCode).toBe(413);
      expect(refused.json().error).toContain('download the original GeoJSON');
      const overview = await app.inject('/api/v1/explore/geojson?overview=true');
      expect(overview.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe('Archive upload admission', () => {
  it('releases capacity after parser errors and archive validation errors', async () => {
    const app = buildApp(stub());
    try {
      const verify = (payload: string) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/archives/verify',
          headers: { 'content-type': 'application/json' },
          payload,
        });
      expect((await verify('{invalid')).statusCode).toBe(400);
      expect((await verify('{}')).statusCode).toBe(422);
      for (const operation of ['inspect', 'analyze', 'confirm']) {
        const rejected = await app.inject({
          method: 'POST',
          url: '/api/v1/geojson/' + operation,
          headers: { 'content-type': 'application/json' },
          payload: '{invalid',
        });
        expect(rejected.statusCode).toBe(400);
      }
      expect((await app.inject('/api/v1/explore/geojson')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
