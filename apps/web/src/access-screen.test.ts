import { describe, expect, it } from 'vitest';
import { accessScreen } from './access-screen';

describe('production and staging entry points', () => {
  const production = { mode: 'owner', authenticated: false, publicView: true } as const;

  it('keeps public browsing read-only even for an authenticated owner', () => {
    for (const path of ['/', '/explore', '/trips', '/administrator', '/admin-other']) {
      expect(accessScreen(production, path)).toBe('public');
      expect(accessScreen({ ...production, authenticated: true }, path)).toBe('public');
    }
  });

  it('requires a session for the unlinked admin entry and all nested paths', () => {
    for (const path of ['/admin', '/admin/', '/admin/trips', '/admin/explore']) {
      expect(accessScreen(production, path)).toBe('login');
      expect(accessScreen({ ...production, authenticated: true }, path)).toBe('editor');
    }
  });

  it('preserves private staging and local development', () => {
    expect(accessScreen({ ...production, publicView: false }, '/')).toBe('login');
    expect(accessScreen({ mode: 'local', authenticated: true }, '/')).toBe('editor');
  });
});
