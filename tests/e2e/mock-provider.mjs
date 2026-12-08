import { createServer } from 'node:http';

if (process.env.ATLAS_E2E_DISPOSABLE !== '1') {
  throw new Error('Synthetic provider is only for isolated browser tests.');
}

createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1:31989');
  response.setHeader('Content-Type', 'application/json');
  if (url.pathname === '/health') return response.end('{}');
  if (url.pathname === '/api/') {
    return response.end(
      JSON.stringify({
        features: [
          {
            geometry: { type: 'Point', coordinates: [7, 47] },
            properties: {
              name: 'Synthetic provider station',
              city: 'Synthetic city',
              osm_type: 'N',
              osm_id: 987654321,
            },
          },
        ],
      }),
    );
  }
  if (url.pathname === '/route' && url.searchParams.get('profile') === 'tgv_all') {
    return response.end(
      JSON.stringify({
        paths: [
          {
            points: {
              type: 'LineString',
              coordinates: [
                [7, 47],
                [7.3, 47.7],
                [8, 48],
              ],
            },
          },
        ],
      }),
    );
  }
  response.statusCode = 503;
  return response.end('{}');
}).listen(31989, '127.0.0.1');
