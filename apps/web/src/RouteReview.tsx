import { demoMode } from './deployment-mode';
import { useEffect, useRef, useState } from 'react';
import { notifications } from '@mantine/notifications';
import { atlasApi } from './api';
import type { LegRow, RouteList, Feature } from './api';

export function RouteReview({
  leg,
  disabled,
  unsaved,
  onPreview,
  onSaved,
}: {
  leg: LegRow;
  disabled: boolean;
  unsaved: boolean;
  onPreview: (feature: Feature | null) => void;
  onSaved: () => Promise<void>;
}) {
  const [routes, setRoutes] = useState<RouteList | null>(null);
  const mounted = useRef(false);
  const blocked = disabled || unsaved;
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState('non_tgv');
  const [waypointText, setWaypointText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const supported = ['walking', 'hiking', 'cycling', 'car', 'taxi', 'train'].includes(
    leg.transportMode ?? '',
  );

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    mounted.current = true;
    atlasApi
      .routes(leg.id, true, controller.signal)
      .then((value) => {
        if (!active) return;
        setRoutes(value);
        const source =
          value.proposals.find((item) => item.status === 'pending') ??
          value.proposals.find(
            (item) =>
              value.selectedVersionId !== null &&
              item.acceptedRouteVersionId === value.selectedVersionId,
          );
        if (source?.parameters.profile === 'tgv_all') setProfile('tgv_all');
        const waypoints = source?.parameters.waypoints;
        if (Array.isArray(waypoints)) {
          setWaypointText(waypoints.map((point) => point.join(', ')).join('\n'));
        }
      })
      .catch((cause: unknown) => {
        if (active) setError(String(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
      mounted.current = false;
    };
    // A saved edit can invalidate a candidate.
  }, [leg.id, leg.revision]);

  async function run(
    action: () => Promise<unknown>,
    refreshTimeline = false,
    message = 'Route proposal saved',
  ) {
    if (blocked || busy || loading) return;
    setBusy(true);
    setError('');
    try {
      await action();
      notifications.show({ title: message, message: 'Saved to your local atlas.', color: 'teal' });
      const updated = await atlasApi.routes(leg.id, true);
      if (!mounted.current) return;
      setRoutes(updated);
      setPreviewId(null);
      onPreview(null);
      if (refreshTimeline) await onSaved();
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause instanceof Error ? cause.message : 'Route operation failed');
      const updated = await atlasApi.routes(leg.id, true).catch(() => null);
      if (!mounted.current) return;
      setRoutes(updated);
      setPreviewId(null);
      onPreview(null);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function calculate() {
    const lines = waypointText
      .split('\n')
      .map((value) => value.trim())
      .filter(Boolean);
    const waypoints: [number, number][] = [];
    for (const value of lines) {
      const parts = value.split(',').map((part) => part.trim());
      const [lon, lat] = parts.map(Number);
      if (
        parts.length !== 2 ||
        parts.some((part) => !part) ||
        !Number.isFinite(lon) ||
        !Number.isFinite(lat) ||
        Math.abs(lon) > 180 ||
        Math.abs(lat) > 90
      ) {
        setError('Each waypoint must contain valid longitude, latitude coordinates.');
        return;
      }
      waypoints.push([lon, lat]);
    }
    if (waypoints.length > 12) {
      setError('Use at most 12 intermediate waypoints.');
      return;
    }
    void run(() => atlasApi.calculateRoute(leg.id, profile, waypoints));
  }

  if (demoMode)
    return <p className="muted">Network route calculation is unavailable in this demo.</p>;

  return (
    <section className="route-review" aria-label="Route proposals">
      <h3>Route reconstruction</h3>
      <p>
        Calculated routes are estimates, not recorded GPS tracks. Saved endpoints are sent to the
        configured provider only when you calculate, including any intermediate waypoints.
      </p>
      {leg.transportMode === 'train' && (
        <label>
          Railway profile
          <select
            value={profile}
            disabled={blocked || busy || loading}
            onChange={(event) => setProfile(event.target.value)}
          >
            <option value="non_tgv">Conventional railway</option>
            <option value="tgv_all">TGV / high-speed railway</option>
          </select>
        </label>
      )}
      {supported && (
        <details>
          <summary>Edit intermediate waypoints</summary>
          <label>
            Via coordinates (longitude, latitude; one per line)
            <textarea
              value={waypointText}
              disabled={blocked || busy || loading}
              onChange={(event) => setWaypointText(event.target.value)}
              rows={3}
              placeholder="7.123, 47.456"
            />
          </label>
          <small>Recalculate to follow the network through these constraints.</small>
        </details>
      )}
      <button disabled={blocked || busy || loading || !supported} onClick={calculate}>
        Calculate route
      </button>
      {!supported && <p>Save a supported transport first. Other modes are not routed yet.</p>}
      {busy && <p role="status">Working on route…</p>}
      {error && <p role="alert">{error}</p>}
      {loading && <p role="status">Loading route history…</p>}
      {unsaved && <p role="status">Save Leg changes before calculating or reviewing routes.</p>}
      {routes?.proposals
        .filter((proposal) => proposal.status === 'pending')
        .map((proposal) => (
          <article key={proposal.id}>
            <strong>Estimated proposal · {proposal.provider}</strong>
            <p>
              {proposal.distanceMeters == null
                ? 'Distance unknown'
                : (proposal.distanceMeters / 1000).toFixed(2) + ' km'}
            </p>
            <div className="route-actions">
              <button
                disabled={!proposal.geometry || busy}
                onClick={() => {
                  const show = previewId !== proposal.id;
                  setPreviewId(show ? proposal.id : null);
                  onPreview(
                    show && proposal.geometry
                      ? {
                          type: 'Feature',
                          geometry: proposal.geometry,
                          properties: {
                            kind: 'proposal',
                            legId: leg.id,
                            tripId: leg.tripId,
                            confidence: 'estimated',
                          },
                        }
                      : null,
                  );
                }}
              >
                {previewId === proposal.id ? 'Hide preview' : 'Preview on map'}
              </button>
              <button
                disabled={blocked || busy || loading}
                onClick={() =>
                  void run(
                    () => atlasApi.reviewRoute(leg.id, proposal.id, 'accept'),
                    true,
                    'Route accepted',
                  )
                }
              >
                Accept route
              </button>
              <button
                disabled={blocked || busy || loading}
                onClick={() =>
                  void run(
                    () => atlasApi.reviewRoute(leg.id, proposal.id, 'reject'),
                    false,
                    'Proposal rejected',
                  )
                }
              >
                Reject
              </button>
            </div>
            <button
              disabled={busy}
              onClick={() => {
                setPreviewId(null);
                onPreview(null);
              }}
            >
              Review later (keep pending)
            </button>
          </article>
        ))}
      <details>
        <summary>Reviewed proposals</summary>
        {routes?.proposals
          .filter((proposal) => proposal.status !== 'pending')
          .map((proposal) => (
            <p key={proposal.id}>
              {proposal.provider ?? 'Unknown provider'} · {proposal.status}
            </p>
          ))}
      </details>
      <details>
        <summary>Saved route versions ({routes?.versions.length ?? 0})</summary>
        {routes?.versions.map((version) => (
          <article key={version.id}>
            <p>
              Version {version.versionNumber} · {version.confidence} ·{' '}
              {version.provider ?? 'Manual'}
              {version.id === routes.selectedVersionId ? ' · Selected' : ''}
            </p>
            {version.id !== routes.selectedVersionId && (
              <>
                <button
                  disabled={blocked || busy || loading || !version.canSelect}
                  onClick={() =>
                    void run(
                      () => atlasApi.selectRoute(leg.id, leg.revision, version.id),
                      true,
                      'Route version selected',
                    )
                  }
                >
                  Select version {version.versionNumber}
                </button>
                {!version.canSelect && (
                  <small>
                    Saved endpoints or transport do not match, or provenance is unknown.
                  </small>
                )}
              </>
            )}
          </article>
        ))}
      </details>
    </section>
  );
}
