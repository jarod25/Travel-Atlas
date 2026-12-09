import { createHash, randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { accessConfig, registerOwnerAccess } from './owner-access.js';
import type { AccessConfig } from './owner-access.js';
import type { AtlasStore } from '@travel-atlas/database';

const origin = 'https://atlas.example.test';
const token = randomBytes(32).toString('base64url');
const tokenDigest = createHash('sha256').update(token).digest('hex');
const config: AccessConfig = { mode: 'owner', origin, tokenDigest };

describe('deployment access configuration', () => {
  it('refuses an unauthenticated public listener and production local mode', () => {
    expect(() => accessConfig({}, '0.0.0.0')).toThrow('requires ATLAS_ACCESS_MODE');
    expect(() => accessConfig({ NODE_ENV: 'production' }, '127.0.0.1')).toThrow(
      'requires ATLAS_ACCESS_MODE',
    );
    expect(accessConfig({}, '127.0.0.1')).toEqual({ mode: 'local' });
  });

  it('requires an exact HTTPS origin and digest', () => {
    const env = { ATLAS_ACCESS_MODE: 'owner', ATLAS_OWNER_TOKEN_SHA256: tokenDigest };
    expect(() => accessConfig(env, '0.0.0.0')).toThrow('ATLAS_PUBLIC_ORIGIN');
    expect(() =>
      accessConfig({ ...env, ATLAS_PUBLIC_ORIGIN: 'http://atlas.example.test' }, '0.0.0.0'),
    ).toThrow('ATLAS_PUBLIC_ORIGIN');
    expect(() => accessConfig({ ...env, ATLAS_PUBLIC_ORIGIN: origin + '/' }, '0.0.0.0')).toThrow(
      'ATLAS_PUBLIC_ORIGIN',
    );
    expect(accessConfig({ ...env, ATLAS_PUBLIC_ORIGIN: origin }, '0.0.0.0')).toEqual(config);
  });
});

describe('owner access boundary', () => {
  it('advertises the public map only in production, without exposing private reads', async () => {
    const env = {
      ATLAS_ACCESS_MODE: 'owner',
      ATLAS_PUBLIC_ORIGIN: origin,
      ATLAS_OWNER_TOKEN_SHA256: tokenDigest,
    };
    for (const environment of ['production', 'staging']) {
      const app = buildApp(
        new Proxy({} as AtlasStore, {
          get() {
            throw new Error('Anonymous request reached the private store');
          },
        }),
        undefined,
        accessConfig({ ...env, ATLAS_ENVIRONMENT: environment }, '127.0.0.1'),
      );
      try {
        const result = await app.inject('/api/v1/auth/session');
        expect(result.json()).toEqual({
          mode: 'owner',
          authenticated: false,
          publicView: environment === 'production',
        });
        expect((await app.inject('/api/v1/trips')).statusCode).toBe(401);
      } finally {
        await app.close();
      }
    }
  });

  it('blocks anonymous reads, exports, tiles, providers and mutations before store access', async () => {
    // Any unexpected access to the store fails the test.
    const store = new Proxy({} as AtlasStore, {
      get() {
        throw new Error('Anonymous request reached the private store');
      },
    });
    const app = buildApp(store, undefined, config);
    try {
      const reads = [
        '/api/v1/trips',
        '/api/v1/places?q=secret',
        '/api/v1/explore/geojson',
        '/api/v1/explore/export.geojson',
        '/api/v1/archives/native',
        '/api/v1/explore/routes/tiles/0/0/0',
        '/api/v1/providers/geocode?q=secret',
      ];
      for (const url of reads) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode, url).toBe(401);
        expect(response.headers['cache-control']).toBe('private, no-store');
        expect(response.headers['x-atlas-session-required']).toBe('1');
      }
      expect(
        (await app.inject({ method: 'HEAD', url: '/api/v1/archives/native' })).statusCode,
      ).toBe(401);
      for (const url of ['/api/v1/trips', '/api/v1/geojson/confirm', '/api/v1/archives/verify']) {
        expect(
          (await app.inject({ method: 'POST', url, headers: { origin }, payload: {} })).statusCode,
        ).toBe(401);
      }
      expect((await app.inject('/health')).statusCode).toBe(200);
      expect((await app.inject('/api/v1/auth/session')).json().authenticated).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('authenticates only valid tokens, requires origin, revokes and expires sessions', async () => {
    let clock = 1000;
    const app = Fastify();
    registerOwnerAccess(app, config, () => clock);
    app.get('/private', async () => ({ secret: true }));
    app.post('/private', async () => ({ updated: true }));
    const login = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { origin },
        payload: { token },
      });
    try {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/auth/login',
            payload: { token },
          })
        ).statusCode,
      ).toBe(403);
      const result = await login();
      expect(result.statusCode).toBe(200);
      expect(result.json().expiresInMs).toBe(12 * 60 * 60 * 1000);
      const setCookie = String(result.headers['set-cookie']);
      expect(setCookie).toContain('Secure; HttpOnly; SameSite=Strict');
      const cookie = setCookie.split(';')[0];
      expect((await app.inject({ url: '/private', headers: { cookie } })).json().secret).toBe(true);
      expect(
        (await app.inject({ method: 'POST', url: '/private', headers: { cookie } })).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/private',
            headers: { cookie, origin: 'https://other.example.test' },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (await app.inject({ method: 'POST', url: '/private', headers: { cookie, origin } }))
          .statusCode,
      ).toBe(200);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/auth/logout',
            headers: { cookie, origin },
          })
        ).statusCode,
      ).toBe(200);
      expect((await app.inject({ url: '/private', headers: { cookie } })).statusCode).toBe(401);
      const second = String((await login()).headers['set-cookie']).split(';')[0];
      clock += 1000;
      const status = await app.inject({ url: '/api/v1/auth/session', headers: { cookie: second } });
      expect(status.json().expiresInMs).toBe(12 * 60 * 60 * 1000 - 1000);
      clock += 12 * 60 * 60 * 1000;
      const expired = await app.inject({ url: '/private', headers: { cookie: second } });
      expect(expired.statusCode).toBe(401);
      expect(expired.headers['x-atlas-session-required']).toBe('1');
      const logout = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { cookie: second, origin },
      });
      expect(logout.statusCode).toBe(200);
      expect(logout.json().authenticated).toBe(false);
      expect(String(logout.headers['set-cookie'])).toContain('Max-Age=0');
    } finally {
      await app.close();
    }
  });

  it('bounds failed login attempts and recovers after the window', async () => {
    let clock = 1000;
    const app = Fastify();
    registerOwnerAccess(app, config, () => clock);
    const attempt = (value: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { origin },
        payload: { token: value },
      });
    try {
      for (let i = 0; i < 8; i++) expect((await attempt('invalid')).statusCode).toBe(401);
      expect((await attempt(token)).statusCode).toBe(429);
      clock += 60_000;
      expect((await attempt(token)).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
