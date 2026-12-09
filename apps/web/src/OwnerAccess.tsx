import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { App } from './App';
import { PublicAtlas } from './PublicAtlas';
import { accessScreen, adminBasePath } from './access-screen';

type Session = { mode: 'local' | 'owner'; authenticated: boolean; publicView?: boolean };

async function sessionRequest(path: string, token?: string): Promise<Session> {
  const response = await fetch('/api/v1/auth/' + path, {
    cache: 'no-store',
    ...(path === 'session'
      ? {}
      : {
          method: 'POST',
          ...(token === undefined
            ? {}
            : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }),
        }),
  });
  if (!response.ok) {
    if (response.status === 429) throw new Error('Too many login attempts. Try again in a minute.');
    if (response.status === 401) {
      throw new Error('Owner authentication required or credential invalid.');
    }
    throw new Error('Could not complete the session request.');
  }
  return response.json() as Promise<Session>;
}

export function OwnerAccess() {
  const [session, setSession] = useState<Session | null>(null);
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const updatePath = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', updatePath);
    return () => window.removeEventListener('popstate', updatePath);
  }, []);

  useEffect(() => {
    let active = true;
    sessionRequest('session')
      .then((value) => {
        if (active) setSession(value);
      })
      .catch(() => {
        if (active) setError('Could not verify access. Reload to retry.');
      });
    return () => {
      active = false;
    };
  }, []);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      setSession(await sessionRequest('login', token));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Login failed.');
    } finally {
      setToken('');
      setBusy(false);
    }
  }

  async function logout() {
    setBusy(true);
    setError('');
    try {
      const next = await sessionRequest('logout');
      if (next.publicView) {
        window.history.replaceState(null, '', '/');
        setPathname('/');
      }
      setSession(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Logout failed.');
    } finally {
      setBusy(false);
    }
  }

  if (!session) return <p role="status">{error || 'Checking access…'}</p>;
  const screen = accessScreen(session, pathname);
  if (screen === 'public') return <PublicAtlas />;
  if (session.mode === 'local') return <App />;
  if (screen === 'editor') {
    return (
      <>
        <div>
          <button disabled={busy} onClick={() => void logout()}>
            Sign out
          </button>
          {error && <span role="alert">{error}</span>}
        </div>
        <App basePath={session.publicView ? adminBasePath : ''} />
      </>
    );
  }
  return (
    <main>
      <h1>Travel Atlas — owner access</h1>
      {session.publicView && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            window.history.replaceState(null, '', '/');
            setPathname('/');
            setToken('');
            setError('');
          }}
        >
          Back to public map
        </button>
      )}
      <form onSubmit={(event) => void login(event)}>
        <label>
          Owner token
          <input
            type="password"
            autoComplete="current-password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            required
            disabled={busy}
          />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
