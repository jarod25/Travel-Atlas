import { expect, test } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

test('real HTTPS owner cookie protects persisted edits and private downloads', async ({
  browser,
}) => {
  test.skip(process.env.ATLAS_HTTPS_DISPOSABLE !== '1', 'Requires disposable CI database');
  test.setTimeout(60_000);
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Disposable DATABASE_URL required');
  const database = new URL(databaseUrl);
  if (database.pathname !== '/atlas_lot0' || database.username !== 'atlas_test') {
    throw new Error('HTTPS acceptance requires the dedicated atlas_lot0/atlas_test CI identity');
  }
  const directory = await mkdtemp(join(tmpdir(), 'atlas-https-'));
  try {
    const key = join(directory, 'key.pem');
    const cert = join(directory, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { stdio: 'ignore' },
    );

    const apiPort = 31991;
    const server = createServer(
      { key: await readFile(key), cert: await readFile(cert) },
      (req, res) => {
        if (req.url === '/published.geojson') {
          res.writeHead(200, {
            'Content-Type': 'application/geo+json',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ type: 'FeatureCollection', features: [] }));
          return;
        }
        const upstream = httpRequest(
          {
            hostname: '127.0.0.1',
            port: req.url?.startsWith('/api/') ? apiPort : 5174,
            path: req.url,
            method: req.method,
            headers: { ...req.headers, host: '127.0.0.1' },
          },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
          },
        );
        upstream.on('error', () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.pipe(upstream);
      },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTPS test address');
    const origin = 'https://127.0.0.1:' + address.port;
    const token = randomBytes(32).toString('base64url');
    const child = spawn(process.execPath, ['apps/api/dist/server.js'], {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        API_HOST: '127.0.0.1',
        API_PORT: String(apiPort),
        ATLAS_ACCESS_MODE: 'owner',
        ATLAS_ENVIRONMENT: 'production',
        ATLAS_PUBLIC_ORIGIN: origin,
        ATLAS_OWNER_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
        ATLAS_EXPECTED_DATABASE: 'atlas_lot0',
        ATLAS_EXPECTED_ROLE: 'atlas_test',
        ATLAS_DB_POOL_MAX: '2',
      },
      stdio: 'ignore',
    });
    const stopped = once(child, 'exit');
    try {
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        if (child.exitCode !== null) throw new Error('Owner API exited during startup');
        try {
          ready = (await fetch('http://127.0.0.1:' + apiPort + '/health')).ok;
        } catch {
          // The process may still be starting.
        }
        if (ready) break;
        await sleep(200);
      }
      expect(ready).toBe(true);
      const owner = await browser.newContext({ ignoreHTTPSErrors: true });
      const visitor = await browser.newContext({ ignoreHTTPSErrors: true });
      try {
        const page = await owner.newPage();
        await page.route('**/*', (route) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
        );
        expect((await visitor.request.get(origin + '/api/v1/archives/native')).status()).toBe(401);
        expect((await visitor.request.get(origin + '/api/v1/trips')).status()).toBe(401);
        await page.goto(origin + '/admin');
        await page.getByLabel('Owner token').fill(token);
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Explore the atlas' })).toBeVisible();
        const cookie = (await owner.cookies(origin)).find(
          (item) => item.name === '__Host-atlas-session',
        );
        expect(cookie).toMatchObject({
          secure: true,
          httpOnly: true,
          sameSite: 'Strict',
          path: '/',
        });
        expect(await page.evaluate(() => document.cookie)).not.toContain('__Host-atlas-session');
        expect(
          (
            await owner.request.post(origin + '/api/v1/trips', {
              headers: { Origin: 'https://wrong.example.test' },
              data: { title: 'Rejected synthetic write', parentTripId: null },
            })
          ).status(),
        ).toBe(403);

        const title = 'HTTPS synthetic ' + randomUUID();
        await page
          .getByRole('navigation', { name: 'Main navigation' })
          .getByRole('button', { name: 'Trips' })
          .click();
        await page.getByLabel('New trip').fill(title);
        await page.getByRole('button', { name: 'Create trip' }).click();
        await expect(page.getByRole('heading', { name: title })).toBeVisible();
        const trips = await (await owner.request.get(origin + '/api/v1/trips')).json();
        expect(trips.some((trip: { title: string }) => trip.title === title)).toBe(true);
        expect((await visitor.request.get(origin + '/api/v1/trips')).status()).toBe(401);

        await page.getByRole('button', { name: 'Sign out' }).click();
        await expect(page).toHaveURL(origin + '/');
        expect((await owner.request.get(origin + '/api/v1/trips')).status()).toBe(401);
        expect(
          (await owner.cookies(origin)).some((item) => item.name === '__Host-atlas-session'),
        ).toBe(false);
        await page.goto(origin + '/admin');
        await page.getByLabel('Owner token').fill(token);
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Explore the atlas' })).toBeVisible();
        const restored = await (await owner.request.get(origin + '/api/v1/trips')).json();
        expect(restored.some((trip: { title: string }) => trip.title === title)).toBe(true);
      } finally {
        await owner.close();
        await visitor.close();
      }
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        try {
          await stopped;
        } finally {
          clearTimeout(timer);
        }
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
