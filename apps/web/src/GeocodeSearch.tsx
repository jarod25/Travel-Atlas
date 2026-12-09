import { demoMode } from './deployment-mode';
import { useEffect, useRef, useState } from 'react';
import { notifications } from '@mantine/notifications';
import { atlasApi } from './api';
import type { GeocodeResult, Place } from './api';

export function GeocodeSearch({
  query,
  disabled,
  onCreated,
}: {
  query: string;
  disabled: boolean;
  onCreated: (place: Place) => void;
}) {
  const [results, setResults] = useState<GeocodeResult[]>([]);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function search() {
    setBusy(true);
    setError('');
    setResults([]);
    setSearched(false);
    try {
      setResults(await atlasApi.geocode(query.trim()));
      setSearched(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Search failed');
    } finally {
      setBusy(false);
    }
  }

  async function save(result: GeocodeResult) {
    setBusy(true);
    setError('');
    try {
      const place = await atlasApi.addGeocodedPlace(result);
      if (!mounted.current) return;
      notifications.show({
        title: 'Place saved',
        message: 'The reusable Place is selected. Add a Visit to record your stop.',
        color: 'teal',
      });
      onCreated(place);
      setResults([]);
      setSearched(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Place creation failed');
    } finally {
      setBusy(false);
    }
  }

  if (demoMode) return <p className="muted">External place search is disabled in this demo.</p>;

  return (
    <section className="route-review" aria-label="External place search">
      <p>Search Photon only when a saved Place does not match. Your query is sent externally.</p>
      <button disabled={disabled || busy || query.trim().length < 3} onClick={() => void search()}>
        Search external map
      </button>
      {busy && <p role="status">Working…</p>}
      {error && <p role="alert">{error}</p>}
      {searched && !results.length && <p>No matching external places.</p>}
      {results.map((result, index) => (
        <article key={index}>
          <strong>{result.label}</strong>
          <small>{result.coordinates.join(', ')} · Estimated · Photon</small>
          <button disabled={disabled || busy} onClick={() => void save(result)}>
            Use Place from suggestion
          </button>
        </article>
      ))}
    </section>
  );
}
