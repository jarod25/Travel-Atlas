import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test('GeoJSON wizard reviews duplicates, imports a line explicitly and exports stored geometry', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const title = 'Synthetic GeoJSON trip ' + Date.now();
  const trip = await (await request.post('/api/v1/trips', { data: { title } })).json();
  const day = await (await request.post('/api/v1/trips/' + trip.id + '/days', { data: {} })).json();
  const root = '/api/v1/trips/' + trip.id + '/days/' + day.id;
  for (const coordinates of [
    [30, 40],
    [31, 41],
  ]) {
    const place = await (
      await request.post('/api/v1/places/geocoded', {
        data: { name: title + coordinates[0], coordinates },
      })
    ).json();
    expect((await request.post(root + '/visits', { data: { placeId: place.id } })).status()).toBe(
      201,
    );
  }
  const initial = await (await request.get(root + '/timeline')).json();
  const leg = initial.legs[0];
  expect(
    (
      await request.patch('/api/v1/legs/' + leg.id, {
        headers: { 'If-Match': '"' + leg.revision + '"' },
        data: { transportMode: 'train' },
      })
    ).status(),
  ).toBe(200);
  const point = {
    type: 'Feature',
    properties: { name: title + ' imported Place' },
    geometry: { type: 'Point', coordinates: [30, 42] },
  };
  const line = {
    type: 'Feature',
    properties: { name: 'Imported line', confidence: 'confirmed' },
    geometry: {
      type: 'LineString',
      coordinates: [
        [30, 40],
        [30.5, 40.5],
        [31, 41],
      ],
    },
  };
  const document = { type: 'FeatureCollection', features: [point, point, line] };

  await page.goto('/trips/' + trip.id + '?day=' + day.id);
  await page.locator('.leg-pill[data-leg-id="' + leg.id + '"]').click();
  await page.getByRole('button', { name: 'Import GeoJSON', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Import GeoJSON' });
  await dialog.getByLabel('GeoJSON file').setInputFiles({
    name: 'synthetic.geojson',
    mimeType: 'application/geo+json',
    buffer: Buffer.from(JSON.stringify(document)),
  });
  await expect(dialog.getByText('2. Analyze and map features')).toBeVisible();
  await dialog.getByRole('button', { name: 'Deselect all points', exact: true }).click();
  await expect(dialog.getByText('0 of 2 points selected')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Review selected features' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Select all points', exact: true }).click();
  await expect(dialog.getByText('2 of 2 points selected')).toBeVisible();
  await dialog.getByLabel('Attach this line to the selected Leg').check();
  await dialog.getByRole('button', { name: 'Review selected features' }).click();
  await expect(dialog.getByText('2 new · 1 duplicate(s) skipped · 0 conflict(s)')).toBeVisible();
  const before = await (await request.get('/api/v1/legs/' + leg.id + '/routes')).json();
  expect(before.versions).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Confirm GeoJSON import' }).click();
  await expect(dialog.getByText('Import saved')).toBeVisible();
  await expect(
    dialog.getByText('1 Place(s), 1 route version(s), 1 duplicate(s) skipped.'),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  const routes = await (await request.get('/api/v1/legs/' + leg.id + '/routes')).json();
  expect(routes.versions[0]).toMatchObject({ confidence: 'unknown', provider: 'geojson-import' });
  expect(routes.versions[0].geometry).toEqual(line.geometry);
  const after = await (await request.get(root + '/timeline')).json();
  expect(after.visits).toHaveLength(2);
  expect(after.legs[0].movementConfidence).toBe('unknown');

  await page.goto('/explore?trip=' + trip.id);
  const exportButton = page.getByRole('button', { name: 'Export visible GeoJSON' });
  await expect(exportButton).toBeEnabled();
  const pending = page.waitForEvent('download');
  await exportButton.click();
  const download = await pending;
  expect(download.url()).toContain('/api/v1/explore/export.geojson?tripId=' + trip.id);
  const path = await download.path();
  if (!path) throw new Error('Expected downloaded GeoJSON');
  const exported = JSON.parse(await readFile(path, 'utf8'));
  expect(exported.type).toBe('FeatureCollection');
  expect(exported.features).toHaveLength(3);
  expect(
    exported.features.find(
      (item: { properties: { kind: string } }) => item.properties.kind === 'route',
    ).geometry,
  ).toEqual(line.geometry);

  // The export uses server filters and exact geometry, not the displayed collection.
  await page.locator('#explore-transport').selectOption('train');
  await expect(exportButton).toBeEnabled();
  const filteredPending = page.waitForEvent('download');
  await exportButton.click();
  const filteredDownload = await filteredPending;
  expect(filteredDownload.url()).toContain('transportMode=train');
  const filteredPath = await filteredDownload.path();
  if (!filteredPath) throw new Error('Expected filtered GeoJSON download');
  const filtered = JSON.parse(await readFile(filteredPath, 'utf8'));
  expect(filtered.features).toHaveLength(1);
  expect(filtered.features[0].geometry).toEqual(line.geometry);
});

test('A saved import is not reported as failed when refreshing Explore fails', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/explore');
  await page.getByRole('button', { name: 'Import GeoJSON', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Import GeoJSON' });
  const name = 'Synthetic refresh failure ' + Date.now();
  const document = {
    type: 'Feature',
    properties: { name },
    geometry: { type: 'Point', coordinates: [12.34567, 23.45678] },
  };
  await dialog.getByLabel('GeoJSON file').setInputFiles({
    name: 'refresh.geojson',
    mimeType: 'application/geo+json',
    buffer: Buffer.from(JSON.stringify(document)),
  });
  await dialog.getByLabel('Allow distinct Places', { exact: false }).check();
  await dialog.getByRole('button', { name: 'Review selected features' }).click();
  await expect(dialog.getByText('1 new · 0 duplicate(s) skipped · 0 conflict(s)')).toBeVisible();
  await page.route('**/api/v1/explore/geojson?overview=true', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: '{"error":"Synthetic outage"}',
    }),
  );
  await dialog.getByRole('button', { name: 'Confirm GeoJSON import' }).click();
  await expect(dialog.getByText('Import saved', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('alert')).toContainText('Do not import again');
  await expect(dialog.getByRole('button', { name: 'Confirm GeoJSON import' })).toHaveCount(0);
  await page.unroute('**/api/v1/explore/geojson?overview=true');
  await dialog.getByRole('button', { name: 'Retry view refresh' }).click();
  await expect(dialog.getByRole('button', { name: 'Retry view refresh' })).toHaveCount(0);
  const response = await request.get('/api/v1/places?q=' + encodeURIComponent(name));
  expect(response.ok()).toBe(true);
  const places = await response.json();
  expect(places.filter((place: { name: string }) => place.name === name)).toHaveLength(1);
});
