import { demoMode } from './deployment-mode';
import { createDemoTransport } from './demo-transport';
import { ownerFetch } from './session-boundary';

const prefix = '/api/v1';

export interface Trip {
  id: string;
  title: string;
  parentTripId: string | null;
  archivedByParent: boolean;
  manualStartDate: string | null;
  manualEndDate: string | null;
  computedStartDate: string | null;
  computedEndDate: string | null;
  revision: number;
  isArchived: boolean;
  updatedAt?: string;
  lastActivityAt?: string;
}
export interface TripDay {
  id: string;
  tripId: string;
  localDate: string | null;
  position: number;
  revision: number;
  isArchived: boolean;
}
export interface Place {
  id: string;
  revision: number;
  name: string | null;
  location: [number, number] | null;
  locationConfidence: 'confirmed' | 'estimated' | 'unknown';
}
export interface VisitRow {
  id: string;
  position: number;
  revision: number;
  placeId: string | null;
  placeName: string | null;
  placeLocation: [number, number] | null;
}
export interface ArchivedVisitRow extends VisitRow {
  isArchived: true;
}
export interface LegRow {
  id: string;
  fromVisitId: string;
  toVisitId: string;
  transportMode: string | null;
  tripId: string;
  toTripId: string;
  revision: number;
  departureLocalDate: string | null;
  departureLocalTime: string | null;
  departureTimeZone: string | null;
  departureTimePrecision: 'exact' | 'approximate' | 'range' | 'unknown';
  departureRangeStart: string | null;
  departureRangeEnd: string | null;
  departureTimeConfidence: 'confirmed' | 'estimated' | 'unknown';
  arrivalLocalDate: string | null;
  arrivalLocalTime: string | null;
  arrivalTimeZone: string | null;
  arrivalTimePrecision: 'exact' | 'approximate' | 'range' | 'unknown';
  arrivalRangeStart: string | null;
  arrivalRangeEnd: string | null;
  arrivalTimeConfidence: 'confirmed' | 'estimated' | 'unknown';
  movementConfidence: string;
  transportConfidence: string;
  geometryConfidence: string;
}
export interface Timeline {
  day: TripDay;
  visits: VisitRow[];
  legs: LegRow[];
  crossDayLegs: LegRow[];
}
export interface RouteItem {
  id: string;
  provider: string | null;
  geometry: Feature['geometry'] | null;
  distanceMeters: number | null;
}
export interface RouteList {
  selectedVersionId: string | null;
  proposals: (RouteItem & {
    status: string;
    parameters: Record<string, unknown>;
    acceptedRouteVersionId: string | null;
  })[];
  versions: (RouteItem & {
    versionNumber: number;
    confidence: string;
    origin: string;
    canSelect: boolean;
  })[];
}
export interface GeocodeResult {
  name: string;
  label: string;
  coordinates: [number, number];
  provider: string;
  externalId: string | null;
}
export interface Feature {
  type: 'Feature';
  geometry: { type: string; coordinates: unknown };
  properties: Record<string, string | null>;
}
export interface ExploreOverviewQuery {
  cell?: string;
  fromDate?: string;
  toDate?: string;
  transportMode?: string;
  confidence?: string;
}

/** Direct attachment URL: the browser streams to disk rather than constructing a Blob. */
export function exploreExportUrl(tripId?: string | null, filters: ExploreOverviewQuery = {}) {
  const params = new URLSearchParams();
  if (tripId) params.set('tripId', tripId);
  for (const key of ['fromDate', 'toDate', 'transportMode', 'confidence'] as const) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  const query = params.toString();
  return prefix + '/explore/export.geojson' + (query ? '?' + query : '');
}

export interface FeatureCollection {
  type: 'FeatureCollection';
  features: Feature[];
  routeDisplay?: 'tiles-only';
}
export interface ImportFeature {
  index: number;
  name: string | null;
  kind: 'point' | 'route' | 'unsupported' | 'invalid';
  geometry: Feature['geometry'] | null;
  coordinateCount: number;
  reason?: string;
}
export interface GeoJsonRequest {
  sourceName: string;
  document: unknown;
  pointIndexes: number[];
  lineIndex?: number;
  legId?: string;
  legRevision?: number;
  allowDistinct: boolean;
}
export interface GeoJsonPlan {
  token: string;
  items: {
    index: number;
    kind: 'point' | 'route';
    status: 'create' | 'duplicate' | 'conflict';
    name: string | null;
    reason: string;
  }[];
  createCount: number;
  duplicateCount: number;
  conflictCount: number;
  target: {
    from: [number, number];
    to: [number, number];
    transportMode: string;
  } | null;
}
export interface GeoJsonResult {
  placesCreated: number;
  routesCreated: number;
  duplicatesSkipped: number;
  selectedVersionId: string | null;
}

export interface ArchiveManifest {
  format: 'travel-atlas';
  version: number;
  media: string;
  createdAt: string;
  tables: { name: string; rows: number; sha256: string }[];
  totalRows: number;
}

function waitForMapRetry(signal?: AbortSignal | null) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason);
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, 2000);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export class AtlasHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function createAtlasApi(transport: typeof fetch = (input, init) => fetch(input, init)) {
  async function request<T>(path: string, init?: RequestInit, retryBusy = false): Promise<T> {
    const response = await transport(prefix + path, {
      ...init,
      headers: {
        ...(init?.body != null ? { 'Content-Type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
    if (retryBusy && response.status === 503 && response.headers.get('Retry-After') === '2') {
      await response.body?.cancel();
      await waitForMapRetry(init?.signal);
      return request<T>(path, init);
    }
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const message =
        typeof body === 'object' && body !== null && 'error' in body
          ? String(body.error)
          : `Request failed (${response.status})`;
      throw new AtlasHttpError(message, response.status);
    }
    return response.json() as Promise<T>;
  }
  function post<T>(path: string, payload: unknown) {
    return request<T>(path, { method: 'POST', body: JSON.stringify(payload) });
  }

  return {
    exportArchive: () => request<unknown>('/archives/native', { cache: 'no-store' }),
    verifyArchive: (document: unknown) => post<ArchiveManifest>('/archives/verify', document),
    verifyArchiveFile: (file: Blob) =>
      request<ArchiveManifest>('/archives/verify', { method: 'POST', body: file }),
    inspectGeoJson: (document: unknown) => post<ImportFeature[]>('/geojson/inspect', { document }),
    analyzeGeoJson: (input: GeoJsonRequest) => post<GeoJsonPlan>('/geojson/analyze', input),
    confirmGeoJson: (input: GeoJsonRequest, reviewToken: string) =>
      post<GeoJsonResult>('/geojson/confirm', { ...input, reviewToken }),
    routes: (id: string, summary = false, signal?: AbortSignal) =>
      request<RouteList>(`/legs/${id}/routes` + (summary ? '?summary=true' : ''), { signal }),
    selectRoute: (id: string, revision: number, versionId: string) =>
      request<unknown>(`/legs/${id}/selected-route`, {
        method: 'PATCH',
        headers: { 'If-Match': `"${revision}"` },
        body: JSON.stringify({ versionId }),
      }),
    calculateRoute: (id: string, railProfile: string, waypoints: [number, number][] = []) =>
      post<{ id: string }>(`/legs/${id}/route-proposals`, { railProfile, waypoints }),
    reviewRoute: (id: string, proposalId: string, action: 'accept' | 'reject') =>
      post<unknown>(`/legs/${id}/route-proposals/${proposalId}/review`, { action }),
    geocode: (query: string) =>
      request<GeocodeResult[]>(`/providers/geocode?q=${encodeURIComponent(query)}`),
    trips: (includeArchived = false) =>
      request<Trip[]>(`/trips?includeArchived=${includeArchived}`),
    updateTrip: (
      id: string,
      revision: number,
      changes: {
        title?: string;
        isArchived?: boolean;
        parentTripId?: string | null;
        manualStartDate?: string | null;
        manualEndDate?: string | null;
      },
    ) =>
      request<Trip>(`/trips/${id}`, {
        method: 'PATCH',
        headers: { 'If-Match': `"${revision}"` },
        body: JSON.stringify(changes),
      }),
    trip: (id: string) => request<Trip>(`/trips/${encodeURIComponent(id)}`),
    addTrip: (title: string, parentTripId: string | null = null) =>
      post<Trip>('/trips', { title, parentTripId }),
    days: (id: string, signal?: AbortSignal) =>
      request<TripDay[]>(`/trips/${encodeURIComponent(id)}/days`, signal ? { signal } : undefined),
    combinedDays: (id: string, signal?: AbortSignal) =>
      request<(TripDay & { tripTitle: string; depth: number })[]>(
        `/trips/${encodeURIComponent(id)}/combined-days`,
        signal ? { signal } : undefined,
      ),
    addDay: (id: string, localDate: string | null) =>
      post<TripDay>(`/trips/${id}/days`, { localDate }),
    archiveDay: (id: string, day: string, revision: number, isArchived: boolean) =>
      request<TripDay>(`/trips/${id}/days/${day}/archive`, {
        method: 'PATCH',
        headers: { 'If-Match': `"${revision}"` },
        body: JSON.stringify({ isArchived }),
      }),
    editDay: (id: string, day: string, revision: number, localDate: string | null) =>
      request<TripDay>(`/trips/${id}/days/${day}`, {
        method: 'PATCH',
        headers: { 'If-Match': `"${revision}"` },
        body: JSON.stringify({ localDate }),
      }),
    timeline: (id: string, day: string, signal?: AbortSignal) =>
      request<Timeline>(`/trips/${id}/days/${day}/timeline`, signal ? { signal } : undefined),
    places: (search: string, signal?: AbortSignal) =>
      request<Place[]>(`/places?q=${encodeURIComponent(search)}`, signal ? { signal } : undefined),
    addPlace: (name: string) => post<Place>('/places', { name }),
    addGeocodedPlace: (candidate: GeocodeResult) =>
      post<Place>('/places/geocoded', {
        name: candidate.name,
        coordinates: candidate.coordinates,
        ...(candidate.externalId ? { externalId: candidate.externalId } : {}),
      }),
    updatePlace: (
      id: string,
      revision: number,
      coordinates: [number, number] | null,
      confidence: 'confirmed' | 'estimated' | 'unknown',
    ) =>
      request<Place>(`/places/${id}`, {
        method: 'PATCH',
        headers: { 'If-Match': `"${revision}"` },
        body: JSON.stringify({ coordinates, confidence }),
      }),
    editVisitPlace: (
      tripId: string,
      dayId: string,
      visitId: string,
      revision: number,
      placeId: string | null,
    ) =>
      request<VisitRow>(`/trips/${tripId}/days/${dayId}/visits/${visitId}`, {
        method: 'PATCH',
        headers: { 'If-Match': `"${revision}"` },
        body: JSON.stringify({ placeId }),
      }),
    addVisit: (id: string, day: string, placeId: string | null) =>
      post<unknown>(`/trips/${id}/days/${day}/visits`, { placeId }),
    reorder: (id: string, day: string, visitIds: string[]) =>
      post<unknown>(`/trips/${id}/days/${day}/reorder`, { visitIds }),
    archiveVisit: (id: string, day: string, visit: string) =>
      request<unknown>(`/trips/${id}/days/${day}/visits/${visit}`, { method: 'DELETE' }),
    archivedVisits: (id: string, day: string, signal?: AbortSignal) =>
      request<ArchivedVisitRow[]>(
        `/trips/${id}/days/${day}/archived-visits`,
        signal ? { signal } : undefined,
      ),
    restoreVisit: (id: string, day: string, visit: string) =>
      post<unknown>(`/trips/${id}/days/${day}/visits/${visit}/restore`, {}),
    suggestLegTimeZones: (id: string) =>
      request<{ departure: string[]; arrival: string[]; source: string; confirmed: false }>(
        `/legs/${id}/time-zone-suggestions`,
      ),
    updateLeg: (
      id: string,
      revision: number,
      changes: {
        transportMode?: string | null;
        transportConfidence?: 'confirmed' | 'estimated' | 'unknown';
        departureLocalDate?: string | null;
        departureLocalTime?: string | null;
        departureTimeConfidence?: 'confirmed' | 'estimated' | 'unknown';
        departureTimeZone?: string | null;
        departureTimePrecision?: 'exact' | 'approximate' | 'range' | 'unknown';
        departureRangeStart?: string | null;
        departureRangeEnd?: string | null;
        arrivalLocalDate?: string | null;
        arrivalLocalTime?: string | null;
        arrivalTimeConfidence?: 'confirmed' | 'estimated' | 'unknown';
        arrivalTimeZone?: string | null;
        arrivalTimePrecision?: 'exact' | 'approximate' | 'range' | 'unknown';
        arrivalRangeStart?: string | null;
        arrivalRangeEnd?: string | null;
      },
    ) =>
      request<LegRow>(`/legs/${id}`, {
        method: 'PATCH',
        headers: { 'If-Match': `"${revision}"` },
        body: JSON.stringify(changes),
      }),
    connectTrips: (fromTripId: string, fromDayId: string, toTripId: string, toDayId: string) =>
      post<unknown>(`/trips/${fromTripId}/connect-trip`, { fromDayId, toTripId, toDayId }),
    disconnectTrips: (legId: string, revision: number) =>
      request<unknown>(`/legs/${legId}/disconnect-trip`, {
        method: 'POST',
        headers: { 'If-Match': `"${revision}"` },
      }),
    connectDays: (tripId: string, fromDayId: string, toDayId: string) =>
      post<unknown>(`/trips/${tripId}/connect-days`, { fromDayId, toDayId }),
    disconnectDays: (
      tripId: string,
      fromDayId: string,
      toDayId: string,
      legId: string,
      revision: number,
    ) =>
      request<unknown>(`/trips/${tripId}/disconnect-days`, {
        method: 'POST',
        headers: { 'If-Match': `"${revision}"` },
        body: JSON.stringify({ fromDayId, toDayId, legId }),
      }),
    explore: (tripId?: string | null, signal?: AbortSignal, overview?: ExploreOverviewQuery) => {
      const params = new URLSearchParams();
      if (tripId) params.set('tripId', tripId);
      if (overview) {
        params.set('overview', 'true');
        for (const [key, value] of Object.entries(overview)) {
          if (value) params.set(key, value);
        }
      }
      const query = params.toString();
      return request<FeatureCollection>(
        '/explore/geojson' + (query ? '?' + query : ''),
        signal ? { signal } : undefined,
        true,
      );
    },
  };
}

export const atlasApi = createAtlasApi(demoMode ? createDemoTransport() : ownerFetch);
