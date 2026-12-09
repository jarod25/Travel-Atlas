import { describe, expect, it, vi } from 'vitest';
import { advanceSession, createOwnerFetch, subscribeSessionLoss } from './session-boundary';

const denied = () =>
  new Response(null, {
    status: 401,
    headers: { 'X-Atlas-Session-Required': '1' },
  });

describe('owner session loss', () => {
  it('does not confuse provider authorization errors with expired owner sessions', async () => {
    const notify = vi.fn();
    const unsubscribe = subscribeSessionLoss(notify);
    try {
      const transport = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(denied());
      const request = createOwnerFetch(transport);
      await request('/api/v1/legs');
      expect(notify).not.toHaveBeenCalled();
      await request('/api/v1/trips', { method: 'POST' });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it('ignores a late denial from an older session', async () => {
    const notify = vi.fn();
    const unsubscribe = subscribeSessionLoss(notify);
    try {
      let finish!: (response: Response) => void;
      const request = createOwnerFetch(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      );
      const pending = request('/api/v1/trips');
      advanceSession();
      finish(denied());
      await pending;
      expect(notify).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });
});
