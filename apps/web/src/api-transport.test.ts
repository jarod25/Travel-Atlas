import { describe, expect, it, vi } from 'vitest';
import { createAtlasApi, exploreExportUrl } from './api.js';

describe('Atlas API transports', () => {
  it('keeps independent clients isolated and preserves mutation headers', async () => {
    const first = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: 'first' }));
    const second = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: 'second' }));
    const one = createAtlasApi(first);
    const two = createAtlasApi(second);

    expect(await one.updateTrip('trip-id', 2, { title: 'Edited' })).toEqual({ id: 'first' });
    expect(first).toHaveBeenCalledWith('/api/v1/trips/trip-id', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"2"' },
      body: JSON.stringify({ title: 'Edited' }),
    });
    expect(second).not.toHaveBeenCalled();
    expect(await two.trip('trip-id')).toEqual({ id: 'second' });
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('propagates a custom transport refusal without falling back to the network', async () => {
    const response = Response.json({ error: 'Unavailable in demo' }, { status: 403 });
    const transport = vi.fn<typeof fetch>().mockResolvedValue(response);
    const client = createAtlasApi(transport);
    const globalFetch = vi.spyOn(globalThis, 'fetch');
    try {
      await expect(client.exportArchive()).rejects.toThrow('Unavailable in demo');
      expect(transport).toHaveBeenCalledTimes(1);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      globalFetch.mockRestore();
    }
  });
});

describe('Map admission retry', () => {
  it('retries a busy map read once, after the advertised delay', async () => {
    vi.useFakeTimers();
    try {
      const transport = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json(
            { error: 'Busy' },
            {
              status: 503,
              headers: { 'Retry-After': '2' },
            },
          ),
        )
        .mockResolvedValueOnce(Response.json({ type: 'FeatureCollection', features: [] }));
      const client = createAtlasApi(transport);
      const result = client.explore();
      await vi.advanceTimersByTimeAsync(1999);
      expect(transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual({ type: 'FeatureCollection', features: [] });
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending retry when the selected map changes', async () => {
    vi.useFakeTimers();
    try {
      const transport = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json(
          { error: 'Busy' },
          {
            status: 503,
            headers: { 'Retry-After': '2' },
          },
        ),
      );
      const client = createAtlasApi(transport);
      const controller = new AbortController();
      const result = client.explore(null, controller.signal);
      const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(1);
      controller.abort();
      await rejected;
      await vi.advanceTimersByTimeAsync(2000);
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry an unrelated 503 without Retry-After', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ error: 'Outage' }, { status: 503 }));
    const client = createAtlasApi(transport);
    await expect(client.explore()).rejects.toThrow('Outage');
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe('Exact GeoJSON attachment URL', () => {
  it('passes original filters but never a display cell', () => {
    expect(exploreExportUrl()).toBe('/api/v1/explore/export.geojson');
    expect(
      exploreExportUrl('trip-id', {
        cell: '0:36:18',
        fromDate: '2026-01-01',
        transportMode: 'train',
        confidence: 'confirmed',
      }),
    ).toBe(
      '/api/v1/explore/export.geojson?tripId=trip-id&fromDate=2026-01-01&transportMode=train&confidence=confirmed',
    );
  });
});

describe('Native archive upload', () => {
  it('sends the original file object rather than parsing and reserializing JSON', async () => {
    const file = new Blob(['{ "manifest": {} }'], { type: 'application/json' });
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ version: 1 }));
    await createAtlasApi(transport).verifyArchiveFile(file);
    expect(transport).toHaveBeenCalledWith('/api/v1/archives/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: file,
    });
  });
});
