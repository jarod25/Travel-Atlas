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
