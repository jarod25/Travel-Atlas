import { test, expect } from '@playwright/test';

test('Trip activity refreshes after a Visit and the last editor trip survives reload', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const create = async (title: string, parentTripId?: string) => {
    const response = await request.post('/api/v1/trips', { data: { title, parentTripId } });
    expect(response.status()).toBe(201);
    return (await response.json()) as { id: string; title: string };
  };
  const parent = await create(`Synthetic family ${suffix}`);
  const first = await create(`Synthetic older ${suffix}`, parent.id);
  const dayResponse = await request.post(`/api/v1/trips/${first.id}/days`, {
    data: { localDate: null },
  });
  expect(dayResponse.status()).toBe(201);
  const day = await dayResponse.json();
  const second = await create(`Synthetic newer ${suffix}`, parent.id);

  await page.goto('/trips');
  const siblings = page.locator(`[data-trip-id="${first.id}"], [data-trip-id="${second.id}"]`);
  await expect(siblings.first()).toHaveAttribute('data-trip-id', second.id);
  await page
    .locator(`[data-trip-id="${first.id}"]`)
    .getByRole('button', { name: 'Open timeline' })
    .click();
  await expect(page.getByRole('heading', { name: first.title })).toBeVisible();
  await expect(page).toHaveURL(new RegExp('day=' + day.id));
  await page.getByRole('button', { name: '+ Add visit' }).click();
  await expect(page.getByText('Visit added')).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('button', { name: 'Trips' })
    .click();
  await expect(siblings.first()).toHaveAttribute('data-trip-id', first.id);

  await page.goto('/editor');
  const resume = page.getByRole('button', { name: 'Resume last opened trip: ' + first.title });
  await expect(resume).toBeVisible();
  await resume.click();
  await expect(page.getByRole('heading', { name: first.title })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: first.title })).toBeVisible();
});

test('An archived ancestor hides its children from active trip selectors', async ({
  page,
  request,
}) => {
  const suffix = Date.now();
  const parentResponse = await request.post('/api/v1/trips', {
    data: { title: `Synthetic archived parent ${suffix}` },
  });
  expect(parentResponse.status()).toBe(201);
  const parent = await parentResponse.json();
  const childResponse = await request.post('/api/v1/trips', {
    data: { title: `Synthetic archived child ${suffix}`, parentTripId: parent.id },
  });
  expect(childResponse.status()).toBe(201);
  const child = await childResponse.json();
  const archived = await request.patch(`/api/v1/trips/${parent.id}`, {
    headers: { 'If-Match': `"${parent.revision}"` },
    data: { isArchived: true },
  });
  expect(archived.status()).toBe(200);

  await page.goto('/editor');
  const selector = page.getByLabel('Select trip');
  await expect(selector).toBeVisible();
  await expect(selector.locator(`option[value="${child.id}"]`)).toHaveCount(0);
  await page.getByLabel('Include archived trips').check();
  await expect(selector.locator(`option[value="${child.id}"]`)).toHaveText(
    child.title + ' (archived)',
  );
  await selector.selectOption(child.id);
  await expect(page.getByRole('heading', { name: child.title })).toBeVisible();
  await expect(page.getByRole('button', { name: '+ Day' })).toBeDisabled();
});
