import { useEffect, useMemo, useState } from 'react';
import { MapCanvas } from './MapCanvas';
import { emptyFeatures, visibleFeatures } from './map-data';
import { loadPublicMap } from './public-data';
import type { FeatureCollection } from './api';
import './public.css';

export function PublicAtlas() {
  const [data, setData] = useState<FeatureCollection>(emptyFeatures);
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [tripId, setTripId] = useState('');
  const [selected, setSelected] = useState<Record<string, string | null> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    loadPublicMap(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setData(result);
          setState('ready');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setState('unavailable');
      });
    return () => controller.abort();
  }, []);

  const trips = useMemo(() => {
    const labels = new Map<string, string>();
    for (const feature of data.features) {
      const { tripId, tripLabel } = feature.properties;
      if (tripId && tripLabel) labels.set(tripId, tripLabel);
    }
    return [...labels.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [data]);
  const displayed = useMemo(() => visibleFeatures(data, tripId || null), [data, tripId]);

  return (
    <main className="public-atlas">
      <header>
        <h1>Travel Atlas</h1>
        <p>Public, read-only map of explicitly shared visits and routes.</p>
        <p>Estimated routes are reconstructions, not confirmed GPS recordings.</p>
      </header>
      {state === 'loading' && <p role="status">Loading published map…</p>}
      {state === 'unavailable' && <p role="status">No published map is available.</p>}
      {state === 'ready' && (
        <>
          <label>
            Published trip
            <select
              value={tripId}
              onChange={(event) => {
                setTripId(event.target.value);
                setSelected(null);
              }}
            >
              <option value="">All published trips</option>
              {trips.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <p role="status">{displayed.features.length} published map features</p>
          <MapCanvas
            data={displayed}
            label="Published visits and routes"
            colorBy="transport"
            focusKey={tripId}
            onSelect={setSelected}
          />
          {selected && (
            <section aria-label="Selected published feature">
              <h2>{selected.tripLabel}</h2>
              <p>
                {selected.kind === 'route' ? (selected.transportMode ?? 'Route') : 'Visit'} ·
                Certainty: {selected.locationConfidence ?? selected.confidence}
              </p>
            </section>
          )}
        </>
      )}
    </main>
  );
}
