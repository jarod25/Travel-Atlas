export const adminBasePath = '/admin';

type Session = { mode: 'local' | 'owner'; authenticated: boolean; publicView?: boolean };

export function accessScreen(session: Session, pathname: string): 'public' | 'login' | 'editor' {
  if (session.mode === 'local') return 'editor';
  const adminPath = pathname === adminBasePath || pathname.startsWith(adminBasePath + '/');
  if (session.publicView && !adminPath) return 'public';
  return session.authenticated ? 'editor' : 'login';
}
