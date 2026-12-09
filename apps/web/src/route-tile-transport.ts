import { demoMode } from './deployment-mode';
import { ownerFetch } from './session-boundary';
import type { ExploreOverviewQuery } from './api';

const scheme = 'atlasroute://';
const endpoint = '/api/v1/explore/routes/tiles/';
export const routeTileProtocol = 'atlasroute';
export const routeTileMinZoom = 5;

export function routeTileTemplate(
  filters: ExploreOverviewQuery,
  includeVisits = false,
  tripId?: string | null,
): string {
  const params = new URLSearchParams();
  if (tripId) params.set('tripId', tripId);
  for (const key of ['fromDate', 'toDate', 'transportMode', 'confidence'] as const) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  if (includeVisits) params.set('includeVisits', 'true');
  const query = params.toString();
  return scheme + '{z}/{x}/{y}' + (query ? '?' + query : '');
}

function delay(signal: AbortSignal, ms: number): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

type Pending = {
  signal: AbortSignal;
  run: () => Promise<void>;
  abort: () => void;
};

/** One in-flight route tile across maps; do not flood the shared API read gate. */
export function createRouteTileLoader(
  transport: typeof fetch = (input, init) => fetch(input, init),
) {
  const queue: Pending[] = [];
  let active = false;
  function drain() {
    if (active) return;
    const job = queue.shift();
    if (!job) return;
    job.signal.removeEventListener('abort', job.abort);
    active = true;
    void job.run().finally(() => {
      active = false;
      drain();
    });
  }
  return (
    request: { url: string },
    controller: AbortController,
  ): Promise<{ data: ArrayBuffer }> => {
    const signal = controller.signal;
    if (signal.aborted) return Promise.reject(signal.reason);
    const suffix = request.url.slice(scheme.length);
    if (!request.url.startsWith(scheme) || !/^\d+\/\d+\/\d+(\?[^#]*)?$/.test(suffix)) {
      return Promise.reject(new Error('Atlas route tile URL is invalid'));
    }
    if (queue.length >= 32) return Promise.reject(new Error('Atlas route tile queue is full'));
    return new Promise((resolve, reject) => {
      const job: Pending = {
        signal,
        abort() {
          const index = queue.indexOf(job);
          if (index >= 0) queue.splice(index, 1);
          reject(signal.reason);
        },
        async run() {
          try {
            for (let attempt = 0; ; attempt++) {
              signal.throwIfAborted();
              const response = await transport(endpoint + suffix, { signal });
              if (response.ok) {
                const data = await response.arrayBuffer();
                signal.throwIfAborted();
                resolve({ data });
                return;
              }
              await response.body?.cancel();
              if (
                attempt === 0 &&
                response.status === 503 &&
                response.headers.get('Retry-After') === '2'
              ) {
                await delay(signal, 2000);
                continue;
              }
              throw new Error('Atlas route tile HTTP ' + response.status);
            }
          } catch (cause) {
            reject(cause);
          }
        },
      };
      signal.addEventListener('abort', job.abort, { once: true });
      queue.push(job);
      drain();
    });
  };
}

export const loadRouteTile = createRouteTileLoader(
  demoMode
    ? async () => Response.json({ error: 'Route tiles unavailable in demo' }, { status: 403 })
    : ownerFetch,
);
