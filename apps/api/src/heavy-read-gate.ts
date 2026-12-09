import type { FastifyInstance, FastifyReply } from 'fastify';

/**
 * Keep the budget until BOTH the handler and the HTTP response have finished.
 * A disconnected client must not free a slot while its database work continues.
 */
export function registerHeavyReadGate(app: FastifyInstance) {
  const capacity = 2;
  let occupied = 0;

  async function run(reply: FastifyReply, weight: number, task: () => unknown): Promise<unknown> {
    if (occupied + weight > capacity) {
      return reply
        .header('Retry-After', '2')
        .header('Cache-Control', 'no-store')
        .code(503)
        .send({ error: 'Atlas is processing another large read. Please retry shortly.' });
    }
    occupied += weight;
    let handlerFinished = false;
    let responseFinished = false;
    let released = false;
    function releaseIfDone() {
      if (released || !handlerFinished || !responseFinished) return;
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
    try {
      return await task();
    } finally {
      handlerFinished = true;
      if (reply.raw.writableFinished || reply.raw.destroyed) responseFinished = true;
      releaseIfDone();
    }
  }

  app.addHook('onRoute', (route) => {
    if (route.method !== 'GET') return;
    const map = route.url === '/api/v1/explore/geojson';
    const archive =
      route.url === '/api/v1/archives/native' || route.url === '/api/v1/explore/export.geojson';
    const tile = route.url === '/api/v1/explore/routes/tiles/:z/:x/:y';
    if (!map && !archive && !tile) return;
    const handler = route.handler;
    route.handler = function (request, reply) {
      const query = request.query as { overview?: boolean } | undefined;
      const weight = tile || (map && query?.overview === true) ? 1 : 2;
      return run(reply, weight, () => handler.call(this, request, reply));
    };
  });
}
