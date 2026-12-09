let generation = 0;
const listeners = new Set<() => void>();

export function sessionGeneration() {
  return generation;
}

export function advanceSession() {
  generation++;
}

export function subscribeSessionLoss(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Never retry mutations; only the API's explicit authentication marker ends a session. */
export function createOwnerFetch(transport: typeof fetch): typeof fetch {
  return async (input, init) => {
    const started = generation;
    const response = await transport(input, init);
    if (
      response.status === 401 &&
      response.headers.get('X-Atlas-Session-Required') === '1' &&
      started === generation
    ) {
      advanceSession();
      for (const listener of listeners) listener();
    }
    return response;
  };
}

export const ownerFetch = createOwnerFetch((input, init) => fetch(input, init));
