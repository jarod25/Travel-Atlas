import { test, expect } from '@playwright/test';

test('Explore filters survive reload and browser navigation', async ({ page }) => {
  await page.goto('/explore');
  await page.locator('#explore-from').fill('2026-09-12');
  await page.locator('#explore-to').fill('2026-09-15');
  await page.locator('#explore-transport').selectOption('train');
  await page.locator('#explore-certainty').selectOption('estimated');
  await page.locator('#explore-colors').selectOption('transport');

  await expect(page).toHaveURL(/from=2026-09-12/);
  await expect(page).toHaveURL(/to=2026-09-15/);
  await expect(page).toHaveURL(/transport=train/);
  await expect(page).toHaveURL(/certainty=estimated/);

  await page.reload();
  await expect(page.locator('#explore-from')).toHaveValue('2026-09-12');
  await expect(page.locator('#explore-to')).toHaveValue('2026-09-15');
  await expect(page.locator('#explore-transport')).toHaveValue('train');
  await expect(page.locator('#explore-certainty')).toHaveValue('estimated');
  await expect(page.locator('#explore-colors')).toHaveValue('transport');

  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('button', { name: 'Trips' })
    .click();
  await page.goBack();
  await expect(page.locator('#explore-from')).toHaveValue('2026-09-12');

  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.locator('#explore-from')).toHaveValue('');
  await expect(page.locator('#explore-certainty')).toHaveValue('all');
  await expect(page.locator('#explore-colors')).toHaveValue('transport');
  await expect(page).not.toHaveURL(/from=2026-09-12/);
});

test('Explore trip filters do not fetch editor-only day and timeline data', async ({
  page,
  request,
}) => {
  const created = await request.post('/api/v1/trips', {
    data: { title: 'Synthetic read boundary ' + Date.now() },
  });
  expect(created.status()).toBe(201);
  const trip = await created.json();
  const createdDay = await request.post(`/api/v1/trips/${trip.id}/days`, {
    data: { localDate: null },
  });
  expect(createdDay.status()).toBe(201);
  const day = await createdDay.json();
  const reads: string[] = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith(`/api/v1/trips/${trip.id}/`)) reads.push(path);
  });
  await page.goto('/explore');
  const filter = page.getByLabel('Filter map by trip');
  await expect(filter.locator(`option[value="${trip.id}"]`)).toHaveCount(1);
  const loaded = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/v1/explore/geojson' && url.searchParams.get('tripId') === trip.id;
  });
  await filter.selectOption(trip.id);
  expect((await loaded).ok()).toBe(true);
  await expect(page).toHaveURL(new RegExp('trip=' + trip.id));
  expect(reads).toEqual([]);
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('button', { name: 'Trip Editor' })
    .click();
  await expect(page.getByRole('heading', { name: trip.title })).toBeVisible();
  await expect(page).toHaveURL(new RegExp('day=' + day.id));
  await expect
    .poll(() => reads.includes(`/api/v1/trips/${trip.id}/days/${day.id}/timeline`))
    .toBe(true);
});
