/**
 * Coalesce fast typing and cancel obsolete reads. Cancellation is best-effort
 * for upstream server work; stale results never reach the active UI.
 */
export function schedulePlaceSearch<T>(
  query: string,
  search: (query: string, signal: AbortSignal) => Promise<T>,
  onResult: (result: T) => void,
  onError: (error: unknown) => void,
  onSettled: () => void,
): () => void {
  const controller = new AbortController();
  const timer = setTimeout(
    () => {
      void search(query, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) onResult(result);
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) onError(error);
        })
        .finally(() => {
          if (!controller.signal.aborted) onSettled();
        });
    },
    query.trim() ? 150 : 0,
  );
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
