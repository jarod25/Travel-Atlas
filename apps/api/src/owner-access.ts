import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export type AccessConfig =
  { mode: 'local' } | { mode: 'owner'; origin: string; tokenDigest: string; publicView?: boolean };

const cookieName = '__Host-atlas-session';
const lifetime = 12 * 60 * 60 * 1000;
const maxSessions = 8;
const loginWindow = 60_000;
const maxFailures = 8;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export function accessConfig(env: NodeJS.ProcessEnv, host: string): AccessConfig {
  const mode = env.ATLAS_ACCESS_MODE ?? 'local';
  if (mode === 'local') {
    if (env.NODE_ENV === 'production' || !['127.0.0.1', '::1', 'localhost'].includes(host)) {
      throw new Error('Remote or production API requires ATLAS_ACCESS_MODE=owner');
    }
    return { mode };
  }
  if (mode !== 'owner') throw new Error('Invalid ATLAS_ACCESS_MODE');
  const origin = env.ATLAS_PUBLIC_ORIGIN ?? '';
  const tokenDigest = env.ATLAS_OWNER_TOKEN_SHA256 ?? '';
  let validOrigin = false;
  try {
    const url = new URL(origin);
    validOrigin = url.protocol === 'https:' && url.origin === origin;
  } catch {
    // Do not include deployment configuration in error messages.
  }
  if (!validOrigin) throw new Error('ATLAS_PUBLIC_ORIGIN must be an exact HTTPS origin');
  if (!/^[a-f0-9]{64}$/.test(tokenDigest)) throw new Error('Invalid ATLAS_OWNER_TOKEN_SHA256');
  return {
    mode,
    origin,
    tokenDigest,
    ...(env.ATLAS_ENVIRONMENT === 'production' ? { publicView: true } : {}),
  };
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function sessionKey(request: FastifyRequest) {
  const values = (request.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(cookieName + '='))
    .map((part) => part.slice(cookieName.length + 1));
  return values.length === 1 && tokenPattern.test(values[0]) ? hash(values[0]) : null;
}

function sessionCookie(token: string, maxAge: number) {
  return `${cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

/** Deny by default before any private handler or upload parser runs. */
export function registerOwnerAccess(
  app: FastifyInstance,
  config: AccessConfig,
  now: () => number = Date.now,
) {
  if (config.mode === 'local') {
    app.get('/api/v1/auth/session', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { mode: 'local', authenticated: true };
    });
    return;
  }
  const digest = Buffer.from(config.tokenDigest, 'hex');
  const sessions = new Map<string, number>();
  let failed = 0;
  let windowStart = now();

  function prune() {
    for (const [key, expiry] of sessions) {
      if (expiry <= now()) sessions.delete(key);
    }
  }

  function expiresInMs(request: FastifyRequest) {
    prune();
    const key = sessionKey(request);
    return key === null ? 0 : Math.max(0, (sessions.get(key) ?? 0) - now());
  }

  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url;
    const read = request.method === 'GET' || request.method === 'HEAD';
    if (read && route === '/health') return;
    // Check the browser's exact origin, not Host or forwarded headers.
    if (!read && request.headers.origin !== config.origin) {
      return reply.code(403).send({ error: 'Invalid request origin' });
    }
    if (read && route === '/api/v1/auth/session') return;
    if (
      request.method === 'POST' &&
      (route === '/api/v1/auth/login' || route === '/api/v1/auth/logout')
    )
      return;
    if (!expiresInMs(request)) {
      return reply
        .header('X-Atlas-Session-Required', '1')
        .code(401)
        .send({ error: 'Owner authentication required' });
    }
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });

  app.get('/api/v1/auth/session', async (request) => {
    const remaining = expiresInMs(request);
    return {
      mode: 'owner',
      authenticated: remaining > 0,
      publicView: config.publicView === true,
      ...(remaining > 0 ? { expiresInMs: remaining } : {}),
    };
  });

  app.post<{ Body: { token: string } }>(
    '/api/v1/auth/login',
    {
      bodyLimit: 1024,
      schema: {
        body: {
          type: 'object',
          required: ['token'],
          additionalProperties: false,
          properties: { token: { type: 'string', minLength: 1, maxLength: 128 } },
        },
      },
    },
    async (request, reply) => {
      if (now() - windowStart >= loginWindow) {
        failed = 0;
        windowStart = now();
      }
      if (failed >= maxFailures) {
        return reply
          .header('Retry-After', String(Math.ceil((loginWindow - (now() - windowStart)) / 1000)))
          .code(429)
          .send({ error: 'Too many login attempts' });
      }
      const token = request.body.token;
      const matches = timingSafeEqual(Buffer.from(hash(token), 'hex'), digest);
      if (!tokenPattern.test(token) || !matches) {
        failed++;
        return reply.code(401).send({ error: 'Invalid owner credential' });
      }
      prune();
      const previous = sessionKey(request);
      if (previous !== null) sessions.delete(previous);
      if (sessions.size >= maxSessions) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      const session = randomBytes(32).toString('base64url');
      sessions.set(hash(session), now() + lifetime);
      reply.header('Set-Cookie', sessionCookie(session, lifetime / 1000));
      return {
        mode: 'owner',
        authenticated: true,
        publicView: config.publicView === true,
        expiresInMs: lifetime,
      };
    },
  );

  app.post('/api/v1/auth/logout', async (request, reply) => {
    const key = sessionKey(request);
    if (key !== null) sessions.delete(key);
    reply.header('Set-Cookie', sessionCookie('', 0));
    return { mode: 'owner', authenticated: false, publicView: config.publicView === true };
  });
}
