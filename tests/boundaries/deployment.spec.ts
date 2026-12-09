import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const production = 'http://127.0.0.1:5174';
const demo = 'http://127.0.0.1:5175';
const empty = { type: 'FeatureCollection', features: [] };

test('production has a read-only public screen and unlinked authenticated editor', async ({
  page,
}) => {
  let authenticated = false;
  const privateReads: string[] = [];
  const editorChunks: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/assets\/EditorWorkspace-[^/]+\.js$/.test(path)) editorChunks.push(path);
  });
  const session = () => ({ mode: 'owner', authenticated, publicView: true });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== production) return route.abort();
    if (url.pathname === '/published.geojson') {
      return route.fulfill({
        json: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [0, 0] },
              properties: {
                kind: 'visit',
                tripId: 'trip-1',
                tripLabel: 'Approved synthetic trip',
                locationConfidence: 'estimated',
              },
            },
          ],
        },
      });
    }
    if (url.pathname === '/api/v1/auth/session') return route.fulfill({ json: session() });
    if (url.pathname === '/api/v1/auth/login') {
      authenticated = route.request().postDataJSON().token === 'synthetic-fixture-only';
      return route.fulfill({ status: authenticated ? 200 : 401, json: session() });
    }
    if (url.pathname === '/api/v1/auth/logout') {
      authenticated = false;
      return route.fulfill({ json: session() });
    }
    if (url.pathname.startsWith('/api/')) {
      privateReads.push(url.pathname);
      if (!authenticated) return route.fulfill({ status: 401, json: { error: 'Denied' } });
      return route.fulfill({ json: url.pathname === '/api/v1/explore/geojson' ? empty : [] });
    }
    return route.continue();
  });

  await page.goto(production);
  await expect(page.getByLabel('Published trip')).toBeVisible();
  await expect(page.getByLabel('Published trip')).toContainText('Approved synthetic trip');
  await expect(page.getByRole('button', { name: /sign in|login/i })).toHaveCount(0);
  await expect(page.locator('a[href^="/admin"]')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toHaveCount(0);
  expect(privateReads).toEqual([]);
  expect(editorChunks).toEqual([]);

  await page.goto(production + '/admin');
  await expect(page.getByLabel('Owner token')).toBeVisible();
  expect(privateReads).toEqual([]);
  expect(editorChunks).toEqual([]);
  await page.getByLabel('Owner token').fill('synthetic-fixture-only');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Explore the atlas' })).toBeVisible();
  expect(editorChunks.length).toBeGreaterThan(0);
  await expect(page).toHaveURL(production + '/admin/explore');
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('button', { name: 'Trips' })
    .click();
  await expect(page).toHaveURL(production + '/admin/trips');
  await page.reload();
  await expect(page.getByLabel('New trip')).toBeVisible();

  await page.goto(production);
  await expect(page.getByLabel('Published trip')).toBeVisible();
  await expect(page.getByRole('button', { name: /sign in|sign out/i })).toHaveCount(0);
  await page.goto(production + '/admin/trips');
  await expect(page.getByLabel('New trip')).toBeVisible();
  authenticated = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByLabel('Owner token')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Session ended');
  await expect(page).toHaveURL(production + '/admin/trips');
  await page.getByLabel('Owner token').fill('synthetic-fixture-only');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByLabel('New trip')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(production + '/');
  await expect(page.getByLabel('Published trip')).toBeVisible();
  await page.goto(production + '/admin/trips');
  await expect(page.getByLabel('Owner token')).toBeVisible();
});

async function openTrips(page: Page) {
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('button', { name: 'Trips' })
    .click();
  await expect(page.getByLabel('New trip')).toBeVisible();
}

test('compiled demo edits reset and never reach the API or other sessions', async ({
  page,
  browser,
}) => {
  const network: string[] = [];
  async function isolate(target: Page) {
    await target.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/api/') || url.pathname === '/published.geojson') {
        network.push(url.href);
        return route.abort();
      }
      return url.origin === demo ? route.continue() : route.abort();
    });
  }

  await isolate(page);
  await page.goto(demo);
  await expect(page.getByText('Interactive demo', { exact: false })).toBeVisible();
  await openTrips(page);
  const title = 'Ephemeral boundary test trip';
  await page.getByLabel('New trip').fill(title);
  await page.getByRole('button', { name: 'Create trip' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await page.getByRole('button', { name: '+ Day' }).click();
  await expect(page.locator('.day-tabs button')).toHaveCount(1);
  await page.getByRole('button', { name: '+ Add visit' }).click();
  await expect(page.locator('.visit-row')).toHaveCount(1);
  const storage = await page.evaluate(() =>
    JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }),
  );
  expect(storage).not.toContain(title);

  const other = await browser.newContext();
  try {
    const second = await other.newPage();
    await isolate(second);
    await second.goto(demo);
    await openTrips(second);
    await expect(second.getByText(title, { exact: true })).toHaveCount(0);
  } finally {
    await other.close();
  }

  await page.reload();
  await openTrips(page);
  await expect(page.getByText(title, { exact: true })).toHaveCount(0);
  expect(network).toEqual([]);
});
