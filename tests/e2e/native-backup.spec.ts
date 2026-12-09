import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test('native backup downloads all records and verifies without modifying the workspace', async ({
  page,
  request,
}) => {
  const title = 'Synthetic native backup ' + Date.now();
  const trip = await (await request.post('/api/v1/trips', { data: { title } })).json();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/explore');
  await page.getByRole('button', { name: 'Native backup', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Native backup and verification' });
  const pending = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download native archive' }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toMatch(/\.atlas-backup\.json$/);
  const path = await download.path();
  if (!path) throw new Error('Expected downloaded archive');
  const data = await readFile(path);
  const archive = JSON.parse(data.toString('utf8'));
  const trips = JSON.parse(archive.tables.trips);
  expect(trips).toContainEqual(expect.objectContaining({ id: trip.id, title }));
  expect(archive.tables).not.toHaveProperty('app_settings');
  const input = dialog.getByLabel('Native archive file');
  await input.setInputFiles({
    name: 'synthetic.atlas-backup.json',
    mimeType: 'application/json',
    buffer: data,
  });
  await expect(dialog.getByText('Archive integrity verified')).toBeVisible();
  archive.tables.trips = '[]';
  await input.setInputFiles({
    name: 'tampered.atlas-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(archive)),
  });
  await expect(dialog.getByRole('alert')).toContainText('checksum');
  expect((await request.get('/api/v1/trips/' + trip.id)).status()).toBe(200);
});
