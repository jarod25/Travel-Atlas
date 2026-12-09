import { test, expect } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';

async function seedMappedSubtrip(
  request: APIRequestContext,
  title: string,
  parentTripId: string,
  placeName: string,
  coordinates: [number, number],
) {
  const tripResponse = await request.post('/api/v1/trips', {
    data: { title, parentTripId },
  });
  expect(tripResponse.ok(), await tripResponse.text()).toBe(true);
  const trip = (await tripResponse.json()) as { id: string };

  const dayResponse = await request.post(`/api/v1/trips/${trip.id}/days`, {
    data: { localDate: '2026-09-12' },
  });
  expect(dayResponse.ok(), await dayResponse.text()).toBe(true);
  const day = (await dayResponse.json()) as { id: string };

  const placeResponse = await request.post('/api/v1/places', {
    data: { name: placeName },
  });
  expect(placeResponse.ok(), await placeResponse.text()).toBe(true);
  const place = (await placeResponse.json()) as { id: string; revision: number };

  const coordinateResponse = await request.patch(`/api/v1/places/${place.id}`, {
    headers: { 'If-Match': `"${place.revision}"` },
    data: { coordinates, confidence: 'estimated' },
  });
  expect(coordinateResponse.ok(), await coordinateResponse.text()).toBe(true);

  const visitResponse = await request.post(`/api/v1/trips/${trip.id}/days/${day.id}/visits`, {
    data: { placeId: place.id },
  });
  expect(visitResponse.ok(), await visitResponse.text()).toBe(true);

  return { tripId: trip.id, dayId: day.id, title, placeName };
}

test('Switching trips clears stale map selection', async ({ page, request }) => {
  const unique = Date.now().toString(36);
  const parentResponse = await request.post('/api/v1/trips', {
    data: { title: `Synthetic map focus parent ${unique}` },
  });
  expect(parentResponse.ok(), await parentResponse.text()).toBe(true);
  const parent = (await parentResponse.json()) as { id: string };

  const paris = await seedMappedSubtrip(
    request,
    `Synthetic Paris ${unique}`,
    parent.id,
    `Synthetic Paris Place ${unique}`,
    [2.35, 48.85],
  );
  const tokyo = await seedMappedSubtrip(
    request,
    `Synthetic Tokyo ${unique}`,
    parent.id,
    `Synthetic Tokyo Place ${unique}`,
    [139.69, 35.68],
  );

  const firstMap = page.waitForResponse(
    (response) =>
      response.url().includes('/api/v1/explore/geojson?tripId=' + paris.tripId) && response.ok(),
  );
  await page.goto(`/trips/${paris.tripId}?day=${paris.dayId}`);
  const firstCollection = await (await firstMap).json();
  expect(firstCollection.features).toHaveLength(1);
  expect(firstCollection.features[0].properties.tripId).toBe(paris.tripId);
  await expect(page.locator('.visit-row .visit-title')).toContainText(paris.placeName);
  await expect(page.getByRole('button', { name: 'Fit to content' })).toBeVisible();

  await page.locator('.visit-row .visit-title').click();
  await expect(page.locator('.visit-row.selected')).toHaveCount(1);

  // Navigate in the same React session: a page reload would hide the stale-selection bug.
  const nextMap = page.waitForResponse(
    (response) =>
      response.url().includes('/api/v1/explore/geojson?tripId=' + tokyo.tripId) && response.ok(),
  );
  await page.getByLabel('Select trip').selectOption(tokyo.tripId);
  const nextCollection = await (await nextMap).json();
  expect(nextCollection.features).toHaveLength(1);
  expect(nextCollection.features[0].properties.tripId).toBe(tokyo.tripId);
  await expect(page.getByRole('heading', { name: tokyo.title })).toBeVisible();
  await expect(page.locator('.visit-row .visit-title')).toContainText(tokyo.placeName);
  await expect(page.locator('.visit-row.selected')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Fit to content' })).toBeVisible();
});

test('Mobile selection opens details and never shows another day while loading', async ({
  page,
  request,
}) => {
  const root = await (
    await request.post('/api/v1/trips', {
      data: { title: 'Synthetic mobile selection ' + Date.now() },
    })
  ).json();
  const first = await seedMappedSubtrip(
    request,
    'Synthetic mobile first',
    root.id,
    'First point',
    [7, 47],
  );
  const secondDay = await (
    await request.post('/api/v1/trips/' + first.tripId + '/days', {
      data: { localDate: '2026-09-13' },
    })
  ).json();
  const secondVisit = await request.post(
    '/api/v1/trips/' + first.tripId + '/days/' + secondDay.id + '/visits',
    { data: {} },
  );
  expect(secondVisit.ok()).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/trips/' + first.tripId + '?day=' + first.dayId);
  await expect(page.locator('.visit-row .visit-title')).toContainText('First point');
  await page.locator('.visit-row .visit-title').click();
  await expect(
    page.locator('.details-panel').getByRole('heading', { name: 'First point' }),
  ).toBeVisible();
  await expect(page.locator('.editor-map')).toBeVisible();
  await page.getByRole('button', { name: 'Timeline', exact: true }).click();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/days/' + secondDay.id + '/timeline', async (route) => {
    await gate;
    await route.continue();
  });
  try {
    await page.getByRole('button', { name: '2026-09-13', exact: true }).click();
    await expect(page.locator('.visit-row .visit-title')).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.locator('.visit-row .visit-title')).toContainText('Unknown place');
});
