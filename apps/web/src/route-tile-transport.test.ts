import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRouteTileLoader, routeTileTemplate } from './route-tile-transport';

afterEach(() => {
  vi.useRealTimers();
});

const tile = { url: 'atlasroute://8/129/120?transportMode=train' };

describe('Route tile transport', () => {
  it('opts into the combined visit layer without a second URL', () => {
    expect(routeTileTemplate({}, true)).toBe('atlasroute://{z}/{x}/{y}?includeVisits=true');
  });

  it('forwards only display filters and keeps tile placeholders intact', () => {
    expect(
      routeTileTemplate({ cell: '0:1:1', transportMode: 'train', confidence: 'estimated' }),
    ).toBe('atlasroute://{z}/{x}/{y}?transportMode=train&confidence=estimated');
  });

  it('serializes active transfers and discards an aborted queued request', async () => {
    let release!: (response: Response) => void;
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValueOnce(new Response(Uint8Array.of(2)));
    const load = createRouteTileLoader(transport);
    const first = load(tile, new AbortController());
    const controller = new AbortController();
    const cancelled = load(tile, controller);
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    const last = load(tile, new AbortController());
    expect(transport).toHaveBeenCalledTimes(1);
    controller.abort();
    await rejected;
    release(new Response(Uint8Array.of(1)));
    expect(new Uint8Array((await first).data)).toEqual(Uint8Array.of(1));
    expect(new Uint8Array((await last).data)).toEqual(Uint8Array.of(2));
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[0][0]).toBe(
      '/api/v1/explore/routes/tiles/8/129/120?transportMode=train',
    );
  });

  it('retries a temporary admission refusal once', async () => {
    vi.useFakeTimers();
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '2' } }))
      .mockResolvedValueOnce(new Response(Uint8Array.of(3)));
    const load = createRouteTileLoader(transport);
    const result = load(tile, new AbortController());
    await vi.advanceTimersByTimeAsync(1999);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(new Uint8Array((await result).data)).toEqual(Uint8Array.of(3));
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not retry an oversized tile or fetch an arbitrary URL', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 413 }));
    const load = createRouteTileLoader(transport);
    await expect(load(tile, new AbortController())).rejects.toThrow('HTTP 413');
    await expect(load({ url: 'https://example.com/' }, new AbortController())).rejects.toThrow(
      'invalid',
    );
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
