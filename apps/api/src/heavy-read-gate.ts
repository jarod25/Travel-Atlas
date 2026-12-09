import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

type Lease = { start: () => boolean; finish: () => void };

const guardedUploads = new Map([
  ['/api/v1/archives/verify', 2],
  ['/api/v1/geojson/inspect', 1],
  ['/api/v1/geojson/analyze', 1],
  ['/api/v1/geojson/confirm', 2],
  ['/api/v1/legs/:legId/route-proposals', 2],
]);

/**
 * Share the budget across heavy reads, route calculations and bounded uploads.
 * Acquire upload capacity before Fastify buffers the request body.
 */
export function registerHeavyReadGate(app: FastifyInstance) {
  const capacity = 2;
  let occupied = 0;
  const uploads = new WeakMap<FastifyRequest, Lease>();

  function busy(reply: FastifyReply) {
    return reply
      .header('Retry-After', '2')
      .header('Cache-Control', 'no-store')
      .code(503)
      .send({ error: 'Atlas is processing another large operation. Please retry shortly.' });
  }

  function reserve(reply: FastifyReply, weight: number): Lease | null {
    if (occupied + weight > capacity) return null;
    occupied += weight;
    let handlerStarted = false;
    let handlerFinished = false;
    let responseFinished = false;
    let released = false;
    function releaseIfDone() {
      if (released || !responseFinished || (handlerStarted && !handlerFinished)) return;
      released = true;
      occupied -= weight;
      reply.raw.off('finish', finishResponse);
      reply.raw.off('close', finishResponse);
    }
    function finishResponse() {
      responseFinished = true;
      releaseIfDone();
    }
    reply.raw.once('finish', finishResponse);
    reply.raw.once('close', finishResponse);
    return {
      start() {
        if (released || responseFinished) return false;
        handlerStarted = true;
        return true;
      },
      finish() {
        handlerFinished = true;
        if (reply.raw.writableFinished || reply.raw.destroyed) responseFinished = true;
        releaseIfDone();
      },
    };
  }

  app.addHook('onRequest', async (request, reply) => {
    if (request.method !== 'POST') return;
    const weight = guardedUploads.get(request.routeOptions.url ?? '');
    if (weight === undefined) return;
    const lease = reserve(reply, weight);
    if (!lease) return busy(reply);
    uploads.set(request, lease);
  });

  app.addHook('onRoute', (route) => {
    const upload = route.method === 'POST' && guardedUploads.has(route.url);
    if (route.method !== 'GET' && !upload) return;
    const map = route.url === '/api/v1/explore/geojson';
    const archive =
      route.url === '/api/v1/archives/native' || route.url === '/api/v1/explore/export.geojson';
    const tile = route.url === '/api/v1/explore/routes/tiles/:z/:x/:y';
    if (!map && !archive && !tile && !upload) return;
    const handler = route.handler;
    route.handler = async function (request, reply) {
      const query = request.query as { overview?: boolean } | undefined;
      const weight = tile || (map && query?.overview === true) ? 1 : 2;
      const lease = upload ? uploads.get(request) : reserve(reply, weight);
      if (!lease) return busy(reply);
      if (!lease.start()) return reply;
      try {
        return await handler.call(this, request, reply);
      } finally {
        lease.finish();
      }
    };
  });
}
