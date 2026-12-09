import { expect, test } from '@playwright/test';

// Controlled MapLibre adapter: tests application integration without CDN or WebGL variability.
const mapAdapter = `
let loader;
export function addProtocol(name, load) { loader = load; }
export class Map {
  constructor() {
    this.sources = {};
    this.layers = {};
    this.events = {};
    window.atlasTileProbe = {
      sources: this.sources,
      layers: this.layers,
      request: async () => {
        const url = this.sources['atlas-route-tiles'].tiles[0]
          .replace('{z}', '8').replace('{x}', '129').replace('{y}', '120');
        try { await loader({url}, new AbortController()); }
        catch (error) { this.events.error?.({sourceId: 'atlas-route-tiles', error}); }
      }
    };
  }
  on(event, layerOrCallback) {
    if (event === 'load') queueMicrotask(() => layerOrCallback({}));
    else if (typeof layerOrCallback === 'function') this.events[event] = layerOrCallback;
  }
  addSource(id, source) { this.sources[id] = {...source, setData() {}}; }
  addLayer(layer) { this.layers[layer.id] = layer; }
  getSource(id) { return this.sources[id]; }
  getLayer(id) { return this.layers[id]; }
  removeSource(id) { delete this.sources[id]; }
  removeLayer(id) { delete this.layers[id]; }
  setLayerZoomRange(id, minzoom, maxzoom) { Object.assign(this.layers[id], {minzoom, maxzoom}); }
  setPaintProperty() {}
  fitBounds() {}
  easeTo() {}
  resize() {}
  remove() {}
}
`;

test('World map uses filtered vector detail and retains the simplified fallback on failure', async ({
  page,
}) => {
  await page.route('**/src/maplibre-loader.ts', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: mapAdapter,
    }),
  );
  const geometry = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        properties: { kind: 'route', tripId: 'synthetic', transportMode: 'train' },
      },
    ],
  };
  await page.route('**/api/v1/explore/geojson?overview=true*', (route) =>
    route.fulfill({ json: geometry }),
  );
  await page.route('**/api/v1/explore/routes/tiles/**', (route) =>
    route.fulfill({ status: 413, json: { error: 'Synthetic oversized tile' } }),
  );
  await page.goto('/');
  const inspect = () =>
    page.evaluate(() => {
      const probe = (
        window as unknown as {
          atlasTileProbe?: {
            sources: Record<string, { tiles?: string[] }>;
            layers: Record<string, { maxzoom?: number; minzoom?: number; 'source-layer'?: string }>;
          };
        }
      ).atlasTileProbe;
      return {
        template: probe?.sources['atlas-route-tiles']?.tiles?.[0],
        overviewMax: probe?.layers['atlas-routes']?.maxzoom,
        overviewVisitsMax: probe?.layers['atlas-visits']?.maxzoom,
        detailVisits: probe?.layers['atlas-visit-detail']?.['source-layer'],
        detailMin: probe?.layers['atlas-route-detail']?.minzoom,
        detailSourceLayer: probe?.layers['atlas-route-detail']?.['source-layer'],
      };
    });
  await expect.poll(inspect).toEqual({
    template: 'atlasroute://{z}/{x}/{y}?includeVisits=true',
    overviewMax: 5,
    overviewVisitsMax: 5,
    detailVisits: 'visits',
    detailMin: 5,
    detailSourceLayer: 'routes',
  });
  await page.locator('#explore-transport').selectOption('train');
  await expect
    .poll(async () => (await inspect()).template)
    .toBe('atlasroute://{z}/{x}/{y}?transportMode=train&includeVisits=true');
  const requested = page.waitForRequest(
    '**/api/v1/explore/routes/tiles/8/129/120?transportMode=train&includeVisits=true',
  );
  await page.evaluate(async () => {
    await (
      window as unknown as { atlasTileProbe: { request: () => Promise<void> } }
    ).atlasTileProbe.request();
  });
  await requested;
  await expect(
    page.getByText('Detailed route tiles are unavailable.', { exact: false }),
  ).toBeVisible();
  await expect.poll(async () => (await inspect()).overviewMax).toBe(24);
  await expect.poll(async () => (await inspect()).overviewVisitsMax).toBe(24);
  await expect.poll(async () => (await inspect()).detailVisits).toBeUndefined();
  await expect.poll(async () => (await inspect()).template).toBeUndefined();
  await page.getByRole('button', { name: 'Retry detailed routes' }).click();
  await expect
    .poll(async () => (await inspect()).template)
    .toBe('atlasroute://{z}/{x}/{y}?transportMode=train&includeVisits=true');
});

test('Oversized selected trip uses scoped overview and tiles without losing the export', async ({
  page,
}) => {
  const tripId = '11111111-1111-4111-8111-111111111111';
  await page.route('**/src/maplibre-loader.ts', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: mapAdapter,
    }),
  );
  await page.route('**/api/v1/trips?**', (route) =>
    route.fulfill({
      json: [{ id: tripId, title: 'Large synthetic trip', isArchived: false, parentTripId: null }],
    }),
  );
  await page.route('**/api/v1/explore/geojson**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('tripId') === tripId && !params.has('overview')) {
      return route.fulfill({ status: 413, json: { error: 'Exact map is too large' } });
    }
    return route.fulfill({
      json: {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [1, 1] },
            properties: { kind: 'cluster', pointCount: '20001', tripId },
          },
        ],
      },
    });
  });
  await page.goto('/');
  await page.getByLabel('Filter map by trip').selectOption(tripId);
  await expect(
    page.getByText('Large trip: showing a simplified map.', { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export visible GeoJSON' })).toBeEnabled();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              atlasTileProbe?: { sources: Record<string, { tiles?: string[] }> };
            }
          ).atlasTileProbe?.sources['atlas-route-tiles']?.tiles?.[0],
      ),
    )
    .toBe('atlasroute://{z}/{x}/{y}?tripId=' + tripId + '&includeVisits=true');
});

test('Tile-only world overview retains route export and does not report an empty atlas', async ({
  page,
}) => {
  await page.route('**/src/maplibre-loader.ts', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: mapAdapter,
    }),
  );
  await page.route('**/api/v1/explore/geojson?overview=true*', (route) =>
    route.fulfill({
      json: { type: 'FeatureCollection', features: [], routeDisplay: 'tiles-only' },
    }),
  );
  await page.goto('/');
  await expect(page.getByText('Too many routes for the overview.', { exact: false })).toBeVisible();
  await expect(page.getByText('No recorded geographic coordinates', { exact: false })).toHaveCount(
    0,
  );
  await expect(page.getByRole('button', { name: 'Export visible GeoJSON' })).toBeEnabled();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              atlasTileProbe?: { sources: Record<string, { tiles?: string[] }> };
            }
          ).atlasTileProbe?.sources['atlas-route-tiles']?.tiles?.[0],
      ),
    )
    .toBe('atlasroute://{z}/{x}/{y}?includeVisits=true');
});
