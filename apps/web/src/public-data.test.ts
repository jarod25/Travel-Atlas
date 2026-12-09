import { describe, expect, it, vi } from 'vitest';
import { loadPublicMap, parsePublicMap } from './public-data';

const fixture = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [0, 0] },
      properties: {
        kind: 'visit',
        tripId: 'trip-1',
        tripLabel: 'Synthetic public trip',
        locationConfidence: 'estimated',
      },
    },
  ],
};

describe('public static projection', () => {
  it('accepts the strict published format and rejects private fields', () => {
    expect(parsePublicMap(fixture)).toEqual(fixture);
    const privateData = structuredClone(fixture);
    Object.assign(privateData.features[0].properties, { placeId: 'private-id' });
    expect(() => parsePublicMap(privateData)).toThrow('public projection');
    const malformed = structuredClone(fixture);
    malformed.features[0].geometry.coordinates = [181, 0];
    expect(() => parsePublicMap(malformed)).toThrow('public projection');
  });

  it('loads only the fixed published file without credentials or redirects', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(fixture));
    const signal = new AbortController().signal;
    expect(await loadPublicMap(signal, transport)).toEqual(fixture);
    expect(transport).toHaveBeenCalledExactlyOnceWith('/published.geojson', {
      signal,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
  });

  it('fails closed when the publication is withdrawn or too large', async () => {
    const signal = new AbortController().signal;
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    await expect(loadPublicMap(signal, transport)).rejects.toThrow('No published map');
    const oversized = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response('large', { headers: { 'Content-Length': String(16 * 1024 * 1024 + 1) } }),
      );
    await expect(loadPublicMap(signal, oversized)).rejects.toThrow('16 MiB');
  });
});
