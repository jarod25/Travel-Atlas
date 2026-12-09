import type { Position, RouteCandidate, RouteGeometry, RouteInput } from '@travel-atlas/database';

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: 422 | 502 | 503 | 504 = 502,
  ) {
    super(message);
  }
}

type ProviderConfig = { valhalla: string; rail: string; photon: string };
export type RailProfile = 'non_tgv' | 'tgv_all';

const maxRouteBytes = 16 * 1024 * 1024;
const maxSearchBytes = 256 * 1024;

async function readProviderJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ProviderError('Provider returned an empty response');
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new ProviderError('Geographic provider response is too large');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function position(value: unknown): value is Position {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    Math.abs(value[0]) <= 180 &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1]) &&
    Math.abs(value[1]) <= 90
  );
}

const maxRouteCoordinates = 200000;
type CoordinateBudget = { remaining: number };

function consumeCoordinates(budget: CoordinateBudget, count: number) {
  if (count > budget.remaining) throw new ProviderError('Provider route is too large');
  budget.remaining -= count;
}

function line(value: unknown, budget: CoordinateBudget): Position[] {
  if (!Array.isArray(value) || value.length < 2) {
    throw new ProviderError('Provider returned an invalid route geometry');
  }
  consumeCoordinates(budget, value.length);
  const points: Position[] = [];
  let hasLength = false;
  for (const point of value) {
    if (!position(point)) throw new ProviderError('Provider returned an invalid route geometry');
    const [lon, lat] = point;
    if (points.length && (lon !== points[0][0] || lat !== points[0][1])) hasLength = true;
    points.push([lon, lat]);
  }
  if (!hasLength) throw new ProviderError('Provider returned a route with no length');
  return points;
}

// Native Valhalla JSON serializes its leg shapes as encoded polyline6.
function decodePolyline6(value: string, budget: CoordinateBudget): Position[] {
  let index = 0;
  let lat = 0;
  let lon = 0;
  const points: Position[] = [];
  let hasLength = false;
  function delta() {
    let result = 0;
    let shift = 0;
    while (index < value.length && shift <= 30) {
      const byte = value.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 63) break;
      result += (byte & 31) * 2 ** shift;
      if (byte < 32) return result % 2 ? -(Math.floor(result / 2) + 1) : result / 2;
      shift += 5;
    }
    throw new ProviderError('Invalid encoded route geometry');
  }
  while (index < value.length) {
    lat += delta();
    lon += delta();
    consumeCoordinates(budget, 1);
    const point: Position = [lon / 1e6, lat / 1e6];
    if (!position(point)) throw new ProviderError('Provider returned an invalid route geometry');
    if (points.length && (point[0] !== points[0][0] || point[1] !== points[0][1])) hasLength = true;
    points.push(point);
  }
  if (points.length < 2) throw new ProviderError('Provider returned an invalid route geometry');
  if (!hasLength) throw new ProviderError('Provider returned a route with no length');
  return points;
}

function geometry(value: unknown): RouteGeometry {
  const data = object(value);
  const budget = { remaining: maxRouteCoordinates };
  if (data.type === 'LineString') {
    return { type: 'LineString', coordinates: line(data.coordinates, budget) };
  }
  if (
    data.type === 'MultiLineString' &&
    Array.isArray(data.coordinates) &&
    data.coordinates.length
  ) {
    return {
      type: 'MultiLineString',
      coordinates: data.coordinates.map((segment) => line(segment, budget)),
    };
  }
  throw new ProviderError('Provider did not return a line geometry');
}

export function createProviders(config: ProviderConfig, fetcher: typeof fetch = fetch) {
  async function json(base: string, path: string, params: URLSearchParams, userAgent?: string) {
    if (!base) throw new ProviderError('This geographic provider is not configured', 503);
    try {
      const url = new URL(path, base.endsWith('/') ? base : base + '/');
      url.search = params.toString();
      const response = await fetcher(url, {
        signal: AbortSignal.timeout(20000),
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          'X-Client-Id': 'Travel-Atlas',
          ...(userAgent ? { 'User-Agent': userAgent } : {}),
        },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new ProviderError('Geographic provider HTTP ' + response.status);
      }
      return object(
        await readProviderJson(response, path === 'api' ? maxSearchBytes : maxRouteBytes),
      );
    } catch (cause) {
      if (cause instanceof ProviderError) throw cause;
      if (
        cause instanceof Error &&
        (cause.name === 'TimeoutError' || cause.name === 'AbortError')
      ) {
        throw new ProviderError('Geographic provider request timed out', 504);
      }
      throw new ProviderError('Geographic provider unavailable or no route found');
    }
  }

  return {
    async route(
      input: RouteInput,
      railProfile: RailProfile = 'non_tgv',
      waypoints: Position[] = [],
    ): Promise<RouteCandidate> {
      if (!position(input.from) || !position(input.to)) {
        throw new ProviderError('Invalid saved endpoint coordinates', 422);
      }
      if (waypoints.length > 12 || !waypoints.every(position)) {
        throw new ProviderError('Invalid intermediate coordinates', 422);
      }
      const locations = [input.from, ...waypoints, input.to];
      const intermediate = waypoints.length ? { waypoints } : {};
      if (input.transportMode === 'train') {
        const params = new URLSearchParams({
          profile: railProfile,
          points_encoded: 'false',
          instructions: 'false',
          elevation: 'false',
        });
        for (const [lon, lat] of locations) params.append('point', lat + ',' + lon);
        // Identify the actual application; never impersonate a browser or retry a refusal.
        const response = await json(
          config.rail,
          'route',
          params,
          'Travel-Atlas/1.0 (personal travel mapping application)',
        );
        const path = Array.isArray(response.paths) ? object(response.paths[0]) : {};
        return {
          provider: 'openrailrouting',
          profile: railProfile,
          geometry: geometry(path.points),
          ...intermediate,
        };
      }
      const costing = {
        walking: 'pedestrian',
        hiking: 'pedestrian',
        cycling: 'bicycle',
        car: 'auto',
        taxi: 'taxi',
      }[input.transportMode as 'walking' | 'hiking' | 'cycling' | 'car' | 'taxi'];
      if (!costing) throw new ProviderError('No network router for this transport', 422);
      const params = new URLSearchParams({
        json: JSON.stringify({
          locations: locations.map(([lon, lat]) => ({ lon, lat })),
          costing,
          format: 'json',
          directions_type: 'none',
          units: 'kilometers',
        }),
      });
      const response = await json(config.valhalla, 'route', params);
      const trip = object(response.trip);
      if (!Array.isArray(trip.legs) || !trip.legs.length) {
        throw new ProviderError('Provider did not return a route');
      }
      if (trip.legs.length !== locations.length - 1) {
        throw new ProviderError('Provider returned an incomplete route');
      }
      const budget = { remaining: maxRouteCoordinates };
      const lines = trip.legs.map((leg) => {
        const shape = object(leg).shape;
        if (typeof shape === 'string') return decodePolyline6(shape, budget);
        throw new ProviderError('Expected a Valhalla polyline6 shape');
      });
      return {
        provider: 'valhalla',
        profile: costing,
        ...intermediate,
        geometry:
          lines.length === 1
            ? { type: 'LineString', coordinates: lines[0] }
            : { type: 'MultiLineString', coordinates: lines },
      };
    },
    async search(query: string) {
      const response = await json(
        config.photon,
        'api',
        new URLSearchParams({ q: query, limit: '5' }),
      );
      if (!Array.isArray(response.features)) throw new ProviderError('Invalid geocoder response');
      return response.features.slice(0, 5).flatMap((feature) => {
        const item = object(feature);
        const geo = object(item.geometry);
        const properties = object(item.properties);
        if (geo.type !== 'Point' || !position(geo.coordinates)) return [];
        const name = properties.name;
        if (typeof name !== 'string' || !name.trim()) return [];
        const label = [name, properties.city, properties.state, properties.country]
          .filter((part): part is string => typeof part === 'string' && Boolean(part.trim()))
          .filter((part, index, all) => all.indexOf(part) === index)
          .join(', ');
        const [lon, lat] = geo.coordinates;
        const externalId =
          typeof properties.osm_type === 'string' &&
          /^[NWR]$/.test(properties.osm_type) &&
          typeof properties.osm_id === 'number' &&
          Number.isSafeInteger(properties.osm_id) &&
          properties.osm_id > 0
            ? properties.osm_type + ':' + properties.osm_id
            : null;
        const coordinates: Position = [lon, lat];
        return [{ name, label, coordinates, provider: 'photon', externalId }];
      });
    },
  };
}

export type Providers = ReturnType<typeof createProviders>;
export function configuredProviders() {
  return createProviders({
    valhalla: process.env.VALHALLA_URL ?? '',
    rail: process.env.OPENRAILROUTING_URL ?? '',
    photon: process.env.PHOTON_URL ?? '',
  });
}
