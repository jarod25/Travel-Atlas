import { expect, test } from '@playwright/test';

const published = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [0, 0] },
      properties: {
        kind: 'visit',
        tripId: 'trip-1',
        tripLabel: 'Synthetic worker test',
        locationConfidence: 'estimated',
      },
    },
  ],
};

for (const [mode, origin] of [
  ['production', 'http://127.0.0.1:5174'],
  ['demo', 'http://127.0.0.1:5175'],
]) {
  test(`compiled ${mode} loads a real bundled MapLibre worker`, async ({ page }) => {
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.href === 'https://tiles.openfreemap.org/styles/liberty') {
        return route.fulfill({
          headers: { 'access-control-allow-origin': '*' },
          json: {
            version: 8,
            glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
            sources: {},
            layers: [{ id: 'background', type: 'background' }],
          },
        });
      }
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/v1/auth/session') {
        return route.fulfill({ json: { mode: 'owner', authenticated: false, publicView: true } });
      }
      if (url.pathname === '/published.geojson') return route.fulfill({ json: published });
      if (url.pathname.startsWith('/api/')) return route.abort();
      return route.continue();
    });

    const workerResponse = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === origin && url.pathname.startsWith('/assets/maplibre-gl-worker');
    });
    await page.goto(origin);
    const response = await workerResponse;
    expect(response.ok()).toBe(true);
    expect(response.headers()['content-type']).toMatch(/javascript|ecmascript/i);
    await expect(page.locator('.map-surface canvas')).toBeVisible();
    await expect(page.locator('.map-shell .map-hint')).toHaveCount(0);
    if (mode === 'production') {
      await expect(page.getByRole('button', { name: 'Fit to content' })).toBeEnabled();
    }
  });
}
