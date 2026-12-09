import type { Feature, FeatureCollection } from './api';

const byteLimit = 16 * 1024 * 1024;
const modes = new Set([
  'walking',
  'hiking',
  'cycling',
  'train',
  'metro',
  'tram',
  'car',
  'bus',
  'taxi',
  'plane',
  'boat',
  'ferry',
]);

function object(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input);
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => key in value);
}

function point(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
    Math.abs(value[0]) <= 180 &&
    Math.abs(value[1]) <= 90
  );
}

function line(value: unknown): boolean {
  return Array.isArray(value) && value.length >= 2 && value.every(point);
}

function certainty(value: unknown): value is string {
  return value === 'confirmed' || value === 'estimated' || value === 'unknown';
}

function invalid(): never {
  throw new Error('Published map does not match the public projection format.');
}

/** Reject a native/private export rather than rendering arbitrary properties. */
export function parsePublicMap(input: unknown): FeatureCollection {
  if (
    !object(input) ||
    !exactKeys(input, ['type', 'features']) ||
    input.type !== 'FeatureCollection' ||
    !Array.isArray(input.features)
  )
    return invalid();

  const labels = new Map<string, string>();
  const features: Feature[] = [];
  for (const item of input.features) {
    if (
      !object(item) ||
      !exactKeys(item, ['type', 'geometry', 'properties']) ||
      item.type !== 'Feature' ||
      !object(item.geometry) ||
      !exactKeys(item.geometry, ['type', 'coordinates']) ||
      !object(item.properties)
    )
      return invalid();

    const { geometry, properties } = item;
    const { kind, tripId, tripLabel } = properties;
    if (
      typeof tripId !== 'string' ||
      !/^trip-[1-9][0-9]{0,3}$/.test(tripId) ||
      typeof tripLabel !== 'string' ||
      !tripLabel.trim() ||
      tripLabel.length > 100 ||
      (labels.has(tripId) && labels.get(tripId) !== tripLabel)
    )
      return invalid();
    labels.set(tripId, tripLabel);

    if (kind === 'visit') {
      if (
        !exactKeys(properties, ['kind', 'tripId', 'tripLabel', 'locationConfidence']) ||
        !certainty(properties.locationConfidence) ||
        geometry.type !== 'Point' ||
        !point(geometry.coordinates)
      )
        return invalid();
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: geometry.coordinates },
        properties: { kind, tripId, tripLabel, locationConfidence: properties.locationConfidence },
      });
    } else if (kind === 'route') {
      if (
        !exactKeys(properties, ['kind', 'tripId', 'tripLabel', 'confidence', 'transportMode']) ||
        !certainty(properties.confidence) ||
        (properties.transportMode !== null &&
          (typeof properties.transportMode !== 'string' || !modes.has(properties.transportMode))) ||
        !(
          (geometry.type === 'LineString' && line(geometry.coordinates)) ||
          (geometry.type === 'MultiLineString' &&
            Array.isArray(geometry.coordinates) &&
            geometry.coordinates.length > 0 &&
            geometry.coordinates.every(line))
        )
      )
        return invalid();
      features.push({
        type: 'Feature',
        geometry: { type: String(geometry.type), coordinates: geometry.coordinates },
        properties: {
          kind,
          tripId,
          tripLabel,
          confidence: properties.confidence,
          transportMode: properties.transportMode as string | null,
        },
      });
    } else return invalid();
  }
  return { type: 'FeatureCollection', features };
}

/** Only a fixed static file; no credentials, private API, or redirects. */
export async function loadPublicMap(
  signal: AbortSignal,
  transport: typeof fetch = fetch,
): Promise<FeatureCollection> {
  const response = await transport('/published.geojson', {
    signal,
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  });
  if (!response.ok) throw new Error('No published map is currently available.');
  if (Number(response.headers.get('content-length')) > byteLimit) {
    await response.body?.cancel();
    throw new Error('Published map exceeds the 16 MiB limit.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Published map is empty.');
  const decoder = new TextDecoder();
  let bytes = 0;
  let content = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > byteLimit) throw new Error('Published map exceeds the 16 MiB limit.');
      content += decoder.decode(value, { stream: true });
    }
    return parsePublicMap(JSON.parse(content + decoder.decode()));
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
