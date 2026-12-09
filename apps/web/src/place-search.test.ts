import { afterEach, describe, expect, it, vi } from 'vitest';
import { schedulePlaceSearch } from './place-search';

afterEach(() => {
  vi.useRealTimers();
});

describe('Place search scheduling', () => {
  it('coalesces typing into one request for the final query', async () => {
    vi.useFakeTimers();
    const search = vi.fn(async (query: string) => [query]);
    const result = vi.fn();
    const error = vi.fn();
    const settled = vi.fn();
    let cancel: (() => void) | undefined;
    for (const query of ['K', 'Ky', 'Kyo', 'Kyot', 'Kyoto']) {
      cancel?.();
      cancel = schedulePlaceSearch(query, search, result, error, settled);
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(search).toHaveBeenCalledTimes(1);
    expect(result).toHaveBeenCalledWith(['Kyoto']);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    cancel?.();
  });

  it('aborts in-flight work and ignores a transport that resolves despite cancellation', async () => {
    vi.useFakeTimers();
    let resolve: ((value: string[]) => void) | undefined;
    const search = vi.fn((query: string, signal: AbortSignal) => {
      expect(query).toBe('old');
      expect(signal.aborted).toBe(false);
      return new Promise<string[]>((done) => {
        resolve = done;
      });
    });
    const result = vi.fn();
    const error = vi.fn();
    const settled = vi.fn();
    const cancel = schedulePlaceSearch('old', search, result, error, settled);
    await vi.advanceTimersByTimeAsync(150);
    const signal = search.mock.calls[0][1];
    cancel();
    expect(signal.aborted).toBe(true);
    resolve?.(['stale']);
    await vi.advanceTimersByTimeAsync(0);
    expect(result).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
  });

  it('reports an active error and settles without delaying an empty query', async () => {
    vi.useFakeTimers();
    const failure = new Error('Unavailable');
    const search = vi.fn(async () => {
      throw failure;
    });
    const result = vi.fn();
    const error = vi.fn();
    const settled = vi.fn();
    const cancel = schedulePlaceSearch('', search, result, error, settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(search).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(failure);
    expect(settled).toHaveBeenCalledTimes(1);
    cancel();
  });
});
