import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('Native archive downloads directly from the API and remains verifiable', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Native backup', exact: true }).click();
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download native archive' }).click();
  const download = await pending;
  expect(download.url()).toContain('/api/v1/archives/native');
  const path = await download.path();
  if (!path) throw new Error('Expected native archive file');
  const document = JSON.parse(await readFile(path, 'utf8'));
  expect(document.manifest.format).toBe('travel-atlas');
  expect(document.manifest.version).toBe(1);
  await page.getByLabel('Native archive file').setInputFiles({
    name: 'synthetic.atlas-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(document)),
  });
  await expect(page.getByText('Archive integrity verified')).toBeVisible();
});
