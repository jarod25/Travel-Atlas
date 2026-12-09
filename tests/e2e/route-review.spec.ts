import { expect, test } from '@playwright/test';

test('A pending railway proposal survives reload and becomes one estimated route', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const title = `Synthetic route journey ${Date.now()}`;
  const tripResponse = await request.post('/api/v1/trips', { data: { title } });
  expect(tripResponse.status()).toBe(201);
  const trip = await tripResponse.json();
  const dayResponse = await request.post(`/api/v1/trips/${trip.id}/days`, {
    data: { localDate: null },
  });
  expect(dayResponse.status()).toBe(201);
  const day = await dayResponse.json();
  const root = `/api/v1/trips/${trip.id}/days/${day.id}`;
  const points = [
    [7, 47],
    [8, 48],
  ];
  for (const coordinates of points) {
    const placeResponse = await request.post('/api/v1/places/geocoded', {
      data: { name: 'Synthetic route endpoint ' + coordinates[0], coordinates },
    });
    expect(placeResponse.status()).toBe(201);
    const place = await placeResponse.json();
    const visitResponse = await request.post(root + '/visits', { data: { placeId: place.id } });
    expect(visitResponse.status()).toBe(201);
  }
  const timeline = await (await request.get(root + '/timeline')).json();
  const leg = timeline.legs[0];
  const updated = await request.patch(`/api/v1/legs/${leg.id}`, {
    headers: { 'If-Match': `"${leg.revision}"` },
    data: { transportMode: 'train' },
  });
  expect(updated.status()).toBe(200);
  const routesUrl = `/api/v1/legs/${leg.id}/routes`;
  const getRoutes = async () => (await request.get(routesUrl)).json();
  const historyRequests: string[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname === routesUrl) historyRequests.push(url.search);
  });
  await page.goto(`/trips/${trip.id}?day=${day.id}`);
  const openLeg = async () => page.locator(`.leg-pill[data-leg-id="${leg.id}"]`).click();
  await openLeg();
  await page.getByLabel('Railway profile').selectOption('tgv_all');
  await page.getByText('Edit intermediate waypoints').click();
  await page.getByLabel('Via coordinates', { exact: false }).fill('7.3, 47.7');
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await expect(page.getByText('Estimated proposal · openrailrouting')).toBeVisible();
  const pending = await getRoutes();
  expect(pending.proposals).toHaveLength(1);
  expect(pending.proposals[0].parameters.waypoints).toEqual([[7.3, 47.7]]);
  expect(pending.versions).toHaveLength(0);
  const explore = await (await request.get('/api/v1/explore/geojson')).json();
  expect(
    explore.features.some(
      (feature: { properties: { legId?: string } }) => feature.properties.legId === leg.id,
    ),
  ).toBe(false);
  await page.reload();
  await openLeg();
  await expect(page.getByText('Estimated proposal · openrailrouting')).toBeVisible();
  await expect(page.getByLabel('Railway profile')).toHaveValue('tgv_all');
  expect(historyRequests.length).toBeGreaterThan(0);
  expect(historyRequests.every((query) => query === '?summary=true')).toBe(true);
  await page.getByText('Edit intermediate waypoints').click();
  await expect(page.getByLabel('Via coordinates', { exact: false })).toHaveValue('7.3, 47.7');
  await page.getByRole('button', { name: 'Preview on map' }).click();
  await expect(page.getByRole('button', { name: 'Hide preview' })).toBeVisible();
  await page.getByRole('button', { name: 'Accept route' }).click();
  await expect(page.getByText('Saved route versions (1)')).toBeVisible();
  const accepted = await getRoutes();
  expect(accepted.versions).toHaveLength(1);
  expect(accepted.versions[0].confidence).toBe('estimated');
  expect(accepted.selectedVersionId).toBe(accepted.versions[0].id);

  // A fresh editor must preserve the profile and waypoints of the accepted version.
  await page.reload();
  await openLeg();
  await expect(page.getByLabel('Railway profile')).toHaveValue('tgv_all');
  await page.getByText('Edit intermediate waypoints').click();
  await expect(page.getByLabel('Via coordinates', { exact: false })).toHaveValue('7.3, 47.7');

  // A failed recalculation must not remove an accepted version or invent a route.
  await page.getByLabel('Railway profile').selectOption('non_tgv');
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await expect(page.getByText('Geographic provider HTTP 503')).toBeVisible();
  expect((await getRoutes()).selectedVersionId).toBe(accepted.selectedVersionId);

  // Accept a second version, then explicitly restore the first version.
  await page.getByLabel('Railway profile').selectOption('tgv_all');
  await page.getByLabel('Via coordinates', { exact: false }).fill('7.4, 47.8');
  await page.getByRole('button', { name: 'Calculate route' }).click();
  await expect(page.getByText('Estimated proposal · openrailrouting')).toBeVisible();
  await page.getByRole('button', { name: 'Accept route' }).click();
  await expect(page.getByText('Saved route versions (2)')).toBeVisible();
  await page.getByText('Saved route versions (2)').click();
  await page.getByRole('button', { name: 'Select version 1' }).click();
  await expect
    .poll(async () => (await getRoutes()).selectedVersionId)
    .toBe(accepted.selectedVersionId);
  await page.reload();
  await openLeg();
  await page.getByText('Edit intermediate waypoints').click();
  await expect(page.getByLabel('Via coordinates', { exact: false })).toHaveValue('7.3, 47.7');

  // An unsaved mode must not be used to calculate a different saved mode.
  await page.getByLabel('Transport mode', { exact: true }).selectOption('walking');
  await expect(page.getByRole('button', { name: 'Calculate route' })).toBeDisabled();
  await expect(
    page.getByText('Save Leg changes before calculating or reviewing routes.'),
  ).toBeVisible();
});

test('External Place lookup is explicit and reuses the same provider identity', async ({
  request,
}) => {
  const response = await request.get('/api/v1/providers/geocode?q=synthetic');
  expect(response.status()).toBe(200);
  const [candidate] = await response.json();
  expect(candidate.externalId).toBe('N:987654321');
  const firstResponse = await request.post('/api/v1/places/geocoded', {
    data: {
      name: candidate.name,
      coordinates: candidate.coordinates,
      externalId: candidate.externalId,
    },
  });
  expect(firstResponse.status()).toBe(201);
  const first = await firstResponse.json();
  expect(first.locationConfidence).toBe('estimated');
  const secondResponse = await request.post('/api/v1/places/geocoded', {
    data: {
      name: 'Different synthetic name',
      coordinates: [8, 48],
      externalId: candidate.externalId,
    },
  });
  expect(secondResponse.status()).toBe(201);
  const second = await secondResponse.json();
  expect(second.id).toBe(first.id);
  expect(second.name).toBe(first.name);
  expect(second.location).toEqual(first.location);
});

test('External Place search can create a Visit through the actual editor', async ({
  page,
  request,
}) => {
  const title = 'Synthetic geocode UI ' + Date.now();
  const trip = await (await request.post('/api/v1/trips', { data: { title } })).json();
  const day = await (await request.post('/api/v1/trips/' + trip.id + '/days', { data: {} })).json();
  await page.goto('/trips/' + trip.id + '?day=' + day.id);
  await page.locator('#place-search').fill('synthetic provider');
  await page.getByRole('button', { name: 'Search external map' }).click();
  await expect(page.getByText('Synthetic provider station, Synthetic city')).toBeVisible();
  await page.getByRole('button', { name: 'Use Place from suggestion' }).click();
  await expect(page.getByRole('button', { name: '+ Add visit' })).toBeEnabled();
  await page.getByRole('button', { name: '+ Add visit' }).click();
  await expect(page.locator('.visit-row')).toContainText('Synthetic provider station');
  const timeline = await (
    await request.get('/api/v1/trips/' + trip.id + '/days/' + day.id + '/timeline')
  ).json();
  expect(timeline.visits).toHaveLength(1);
  expect(timeline.visits[0].placeLocation).toEqual([7, 47]);
  expect(timeline.legs).toHaveLength(0);
});
