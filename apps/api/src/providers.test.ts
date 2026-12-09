import { describe, expect, it } from 'vitest';
import type { RouteInput } from '@travel-atlas/database';
import { createProviders } from './providers.js';

const input: RouteInput = {
  legId: 'synthetic',
  fromVisitId: 'a',
  toVisitId: 'b',
  fromPlaceId: 'a',
  toPlaceId: 'b',
  from: [7, 47],
  to: [8, 48],
  transportMode: 'train',
};
const config = {
  rail: 'https://rail.invalid/',
  valhalla: 'https://valhalla.invalid/',
  photon: 'https://photon.invalid/',
};
const points = {
  type: 'LineString',
  coordinates: [
    [7, 47],
    [7.5, 47.2],
    [8, 48],
  ],
};

describe('Geographic provider adapters', () => {
  it('requests the selected railway profile and latitude/longitude query points', async () => {
    const providers = createProviders(config, async (url, init) => {
      const request = new URL(String(url));
      const headers = new Headers(init?.headers);
      expect(headers.get('User-Agent')).toBe(
        'Travel-Atlas/1.0 (personal travel mapping application)',
      );
      expect(headers.get('Accept')).toBe('application/json');
      expect(headers.get('X-Client-Id')).toBe('Travel-Atlas');
      expect(init?.redirect).toBe('manual');
      expect(request.pathname).toBe('/route');
      expect(request.searchParams.get('profile')).toBe('tgv_all');
      expect(request.searchParams.getAll('point')).toEqual(['47,7', '48,8']);
      return Response.json({ paths: [{ points }] });
    });
    expect(await providers.route(input, 'tgv_all')).toEqual({
      provider: 'openrailrouting',
      profile: 'tgv_all',
      geometry: points,
    });
  });

  it('passes intermediate waypoints in travel order to the railway router', async () => {
    const providers = createProviders(config, async (url) => {
      const request = new URL(String(url));
      expect(request.searchParams.getAll('point')).toEqual(['47,7', '47.2,7.5', '48,8']);
      return Response.json({ paths: [{ points }] });
    });
    const result = await providers.route(input, 'tgv_all', [[7.5, 47.2]]);
    expect(result.waypoints).toEqual([[7.5, 47.2]]);
  });

  it('requests pedestrian geometry and preserves its intermediate coordinates', async () => {
    const providers = createProviders(config, async (url) => {
      const request = new URL(String(url));
      expect(JSON.parse(request.searchParams.get('json') ?? '{}').costing).toBe('pedestrian');
      return Response.json({ trip: { legs: [{ shape: '_{ssxA_{fjL_seK_qo]_oyo@_qo]' }] } });
    });
    expect((await providers.route({ ...input, transportMode: 'walking' })).geometry).toEqual(
      points,
    );
  });

  it('bounds total rail coordinates across segments without truncating valid geometry', async () => {
    const segment = Array.from({ length: 100000 }, (_, index) => [7 + index / 1e6, 47]);
    const valid = { type: 'MultiLineString', coordinates: [segment, segment] };
    const providers = createProviders(config, async () =>
      Response.json({ paths: [{ points: valid }] }),
    );
    expect((await providers.route(input)).geometry).toEqual(valid);
    valid.coordinates.push(points.coordinates);
    await expect(providers.route(input)).rejects.toMatchObject({
      status: 502,
      message: 'Provider route is too large',
    });
  });

  it('bounds decoded Valhalla coordinates across waypoint legs', async () => {
    const shape = '??' + '?A'.repeat(100000);
    const providers = createProviders(config, async () =>
      Response.json({ trip: { legs: [{ shape }, { shape }] } }),
    );
    await expect(
      providers.route({ ...input, transportMode: 'walking' }, 'non_tgv', [[7.5, 47.2]]),
    ).rejects.toMatchObject({ status: 502, message: 'Provider route is too large' });
  });

  it('rejects truncated encoded shapes instead of drawing a fallback', async () => {
    const providers = createProviders(config, async () =>
      Response.json({ trip: { legs: [{ shape: '_' }] } }),
    );
    await expect(providers.route({ ...input, transportMode: 'walking' })).rejects.toThrow(
      'Invalid encoded route geometry',
    );
  });

  it('does not invent a route when the provider fails or the mode is unsupported', async () => {
    const providers = createProviders(config, async () => new Response('', { status: 503 }));
    await expect(providers.route(input)).rejects.toThrow('Geographic provider HTTP 503');
    await expect(providers.route({ ...input, transportMode: 'plane' })).rejects.toThrow(
      'No network',
    );
  });

  it('reports an upstream refusal without retrying or fabricating geometry', async () => {
    let calls = 0;
    const providers = createProviders(config, async () => {
      calls++;
      return new Response('Forbidden', { status: 403 });
    });
    await expect(providers.route(input)).rejects.toThrow('Geographic provider HTTP 403');
    expect(calls).toBe(1);
  });

  it('distinguishes upstream timeouts from network failures', async () => {
    const providers = createProviders(config, async () => {
      throw new DOMException('Request deadline', 'TimeoutError');
    });
    await expect(providers.route(input)).rejects.toMatchObject({ status: 504 });
  });

  it('does not send invalid saved coordinates to a provider', async () => {
    const providers = createProviders(config, async () => {
      throw new Error('Unexpected external request');
    });
    await expect(providers.route({ ...input, from: [181, 47] })).rejects.toMatchObject({
      status: 422,
    });
  });

  it('rejects a partial Valhalla itinerary through intermediate points', async () => {
    const providers = createProviders(config, async () =>
      Response.json({ trip: { legs: [{ shape: '_{ssxA_{fjL_seK_qo]_oyo@_qo]' }] } }),
    );
    await expect(
      providers.route({ ...input, transportMode: 'walking' }, 'non_tgv', [[7.5, 47.2]]),
    ).rejects.toThrow('incomplete route');
  });

  it('returns explicit geocoding suggestions without confirming a visit', async () => {
    const providers = createProviders(config, async (url) => {
      expect(new URL(String(url)).pathname).toBe('/api');
      return Response.json({
        features: [
          {
            geometry: { type: 'Point', coordinates: [7, 47] },
            properties: {
              name: 'Synthetic station',
              city: 'Synthetic city',
              osm_type: 'N',
              osm_id: 123,
            },
          },
        ],
      });
    });
    expect(await providers.search('station')).toEqual([
      {
        name: 'Synthetic station',
        label: 'Synthetic station, Synthetic city',
        coordinates: [7, 47],
        provider: 'photon',
        externalId: 'N:123',
      },
    ]);
  });

  it('cancels an oversized geocoding stream before attempting JSON parsing', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(65536));
      },
      cancel() {
        cancelled = true;
      },
    });
    const providers = createProviders(config, async () => new Response(stream));
    await expect(providers.search('station')).rejects.toMatchObject({
      status: 502,
      message: 'Geographic provider response is too large',
    });
    expect(cancelled).toBe(true);
  });

  it('preserves UTF-8 names split across response chunks', async () => {
    const document = {
      features: [
        {
          geometry: { type: 'Point', coordinates: [7, 47] },
          properties: { name: '京都' },
        },
      ],
    };
    const bytes = new TextEncoder().encode(JSON.stringify(document));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const providers = createProviders(config, async () => new Response(stream));
    expect((await providers.search('station'))[0].name).toBe('京都');
  });

  it('cancels unused response bodies on upstream HTTP refusal', async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const providers = createProviders(config, async () => new Response(stream, { status: 503 }));
    await expect(providers.route(input)).rejects.toThrow('Geographic provider HTTP 503');
    expect(cancelled).toBe(true);
  });
});
