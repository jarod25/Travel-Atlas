import { useMemo, useRef, useState } from 'react';
import { Modal } from '@mantine/core';
import { atlasApi } from './api';
import type {
  FeatureCollection,
  GeoJsonPlan,
  GeoJsonRequest,
  GeoJsonResult,
  ImportFeature,
  LegRow,
} from './api';
import { MapCanvas } from './MapCanvas';

export function GeoJsonTools({
  leg,
  disabled = false,
  exportFeatures,
  loadExportFeatures,
  onImported,
}: {
  leg?: LegRow;
  disabled?: boolean;
  exportFeatures?: FeatureCollection;
  loadExportFeatures?: () => Promise<FeatureCollection>;
  onImported: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<{ name: string; document: unknown } | null>(null);
  const [features, setFeatures] = useState<ImportFeature[]>([]);
  const [points, setPoints] = useState<number[]>([]);
  const [line, setLine] = useState<number | null>(null);
  const [allowDistinct, setAllowDistinct] = useState(false);
  const [plan, setPlan] = useState<GeoJsonPlan | null>(null);
  const [reviewed, setReviewed] = useState<GeoJsonRequest | null>(null);
  const [result, setResult] = useState<GeoJsonResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState(false);
  const selectablePoints = useMemo(
    () => features.filter((feature) => feature.kind === 'point').map((feature) => feature.index),
    [features],
  );
  const selectedPoints = useMemo(() => new Set(points), [points]);
  const staleTarget = Boolean(
    reviewed?.legId && (reviewed.legId !== leg?.id || reviewed.legRevision !== leg?.revision),
  );
  const fileInput = useRef<HTMLInputElement>(null);

  function reset() {
    setSource(null);
    setFeatures([]);
    setPoints([]);
    setLine(null);
    setAllowDistinct(false);
    setPlan(null);
    setReviewed(null);
    setResult(null);
    setError('');
    setRefreshError(false);
    if (fileInput.current) fileInput.current.value = '';
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'GeoJSON operation failed');
    } finally {
      setBusy(false);
    }
  }

  async function download() {
    setExporting(true);
    setExportError('');
    try {
      const original = loadExportFeatures ? await loadExportFeatures() : exportFeatures;
      if (!original) return;
      const blob = new Blob([JSON.stringify(original)], {
        type: 'application/geo+json',
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'travel-atlas-visible.geojson';
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setExportError(cause instanceof Error ? cause.message : 'GeoJSON export failed');
    } finally {
      setExporting(false);
    }
  }

  async function selectFile(file: File) {
    reset();
    await run(async () => {
      if (file.size > 2 * 1024 * 1024) throw new Error('GeoJSON exceeds the 2 MiB limit');
      const document: unknown = JSON.parse(await file.text());
      const inspected = await atlasApi.inspectGeoJson(document);
      setSource({ name: file.name, document });
      setFeatures(inspected);
      setPoints(inspected.filter((item) => item.kind === 'point').map((item) => item.index));
    });
  }

  function analyze() {
    if (!source) return;
    const input: GeoJsonRequest = {
      sourceName: source.name,
      document: source.document,
      pointIndexes: points,
      allowDistinct,
      ...(leg && line !== null
        ? { lineIndex: line, legId: leg.id, legRevision: leg.revision }
        : {}),
    };
    void run(async () => {
      setPlan(await atlasApi.analyzeGeoJson(input));
      setReviewed(input);
    });
  }

  function confirm() {
    if (!plan || !reviewed || disabled || staleTarget) return;
    void run(async () => {
      const imported = await atlasApi.confirmGeoJson(reviewed, plan.token);
      setResult(imported);
      try {
        await onImported();
      } catch {
        // The write already succeeded. Never present a refresh failure as a failed import.
        setRefreshError(true);
      }
    });
  }

  const preview = useMemo<FeatureCollection>(
    () => ({
      type: 'FeatureCollection',
      features: features.flatMap((feature) =>
        feature.geometry && (selectedPoints.has(feature.index) || feature.index === line)
          ? [
              {
                type: 'Feature' as const,
                geometry: feature.geometry,
                properties: {
                  kind: feature.kind === 'point' ? 'visit' : 'proposal',
                  name: feature.name,
                },
              },
            ]
          : [],
      ),
    }),
    [features, selectedPoints, line],
  );

  return (
    <div className="geojson-actions">
      <button
        disabled={disabled}
        onClick={() => {
          reset();
          setOpen(true);
        }}
      >
        Import GeoJSON
      </button>
      {(exportFeatures || loadExportFeatures) && (
        <button
          onClick={() => void download()}
          disabled={exporting || (!loadExportFeatures && !exportFeatures?.features.length)}
        >
          {exporting ? 'Exporting original GeoJSON…' : 'Export visible GeoJSON'}
        </button>
      )}
      {exportError && <p role="alert">{exportError}</p>}
      <Modal
        opened={open}
        onClose={() => {
          if (!busy) setOpen(false);
        }}
        closeOnClickOutside={!busy}
        closeOnEscape={!busy}
        withCloseButton={!busy}
        title="Import GeoJSON"
        size="lg"
      >
        <div className="geojson-wizard">
          <p>
            Import only reviewed geometry. Points become reusable Places, not Visits. A line can
            only be attached to the Leg you explicitly opened. Times and transport are not inferred.
          </p>
          {leg && <p>Target Leg: {leg.transportMode ?? 'Unknown transport'}</p>}
          {!source && (
            <>
              <h3>1. Select file</h3>
              <input
                ref={fileInput}
                aria-label="GeoJSON file"
                type="file"
                accept=".geojson,.json,application/json,application/geo+json"
                disabled={busy}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  if (file) void selectFile(file);
                }}
              />
              <small>2 MiB, 250 features, 2D longitude/latitude only.</small>
            </>
          )}
          {source && !plan && !result && (
            <>
              <h3>2. Analyze and map features</h3>
              <p>{source.name}</p>
              {selectablePoints.length > 0 && (
                <div className="geojson-selection-actions">
                  <span role="status">
                    {points.length} of {selectablePoints.length} points selected
                  </span>
                  <button
                    disabled={busy || points.length === selectablePoints.length}
                    onClick={() => setPoints(selectablePoints)}
                  >
                    Select all points
                  </button>
                  <button disabled={busy || points.length === 0} onClick={() => setPoints([])}>
                    Deselect all points
                  </button>
                </div>
              )}
              <div className="geojson-feature-list" aria-label="Available features">
                {features.map((feature) => (
                  <div className="geojson-feature" key={feature.index}>
                    <strong>
                      Feature {feature.index + 1}: {feature.name ?? feature.kind}
                    </strong>
                    <small>
                      {feature.geometry?.type ?? feature.kind} · {feature.coordinateCount}{' '}
                      coordinates
                    </small>
                    {feature.kind === 'point' && (
                      <label>
                        <input
                          type="checkbox"
                          checked={selectedPoints.has(feature.index)}
                          onChange={(event) =>
                            setPoints((old) =>
                              event.target.checked
                                ? [...old, feature.index]
                                : old.filter((index) => index !== feature.index),
                            )
                          }
                          disabled={busy}
                        />
                        Create or reuse Place
                      </label>
                    )}
                    {feature.kind === 'route' &&
                      (leg ? (
                        <label>
                          <input
                            type="radio"
                            name="geojson-line"
                            checked={line === feature.index}
                            onChange={() => setLine(feature.index)}
                            disabled={busy}
                          />
                          Attach this line to the selected Leg
                        </label>
                      ) : (
                        <small>Skipped: open a Leg in Trip Editor to import a line.</small>
                      ))}
                    {feature.reason && <small>Skipped: {feature.reason}</small>}
                  </div>
                ))}
              </div>
              {leg && line !== null && (
                <button disabled={busy} onClick={() => setLine(null)}>
                  Skip line
                </button>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={allowDistinct}
                  onChange={(event) => setAllowDistinct(event.target.checked)}
                  disabled={busy}
                />
                Allow distinct Places sharing a name or coordinates (never overwrite)
              </label>
              <button disabled={busy} onClick={() => reset()}>
                Choose another file
              </button>
              <button disabled={busy || (!points.length && line === null)} onClick={analyze}>
                Review selected features
              </button>
            </>
          )}
          {plan && !result && (
            <>
              <h3>3. Review planned changes</h3>
              <p>
                {plan.createCount} new · {plan.duplicateCount} duplicate(s) skipped ·{' '}
                {plan.conflictCount} conflict(s)
              </p>
              <p>{features.length - plan.items.length} unselected or unsupported feature(s).</p>
              <div className="geojson-feature-list" aria-label="Reviewed features">
                {plan.items.map((item) => (
                  <div className="geojson-feature" key={item.index}>
                    <strong>
                      Feature {item.index + 1}: {item.status}
                    </strong>
                    <small>{item.reason}</small>
                  </div>
                ))}
              </div>
              {plan.target && (
                <p>
                  Target Leg: {plan.target.transportMode} from {plan.target.from.join(', ')} to{' '}
                  {plan.target.to.join(', ')}. Verify that the line belongs to this Leg.
                </p>
              )}
              <p>All newly imported geometry is Unknown until independently established.</p>
              {preview.features.length > 0 && (
                <div className="geojson-preview">
                  <MapCanvas data={preview} label="GeoJSON import preview" focusKey={plan.token} />
                </div>
              )}
              <button
                disabled={busy}
                onClick={() => {
                  setPlan(null);
                  setReviewed(null);
                  setError('');
                }}
              >
                Back to selection
              </button>
              <h3>4. Confirm</h3>
              {staleTarget && (
                <p role="alert">The selected Leg changed. Return to selection and review again.</p>
              )}
              <button
                disabled={
                  busy ||
                  disabled ||
                  staleTarget ||
                  plan.conflictCount > 0 ||
                  plan.createCount === 0
                }
                onClick={confirm}
              >
                Confirm GeoJSON import
              </button>
            </>
          )}
          {result && (
            <div role="status">
              <h3>Import saved</h3>
              <p>
                {result.placesCreated} Place(s), {result.routesCreated} route version(s),{' '}
                {result.duplicatesSkipped} duplicate(s) skipped.
              </p>
              {refreshError && (
                <>
                  <p role="alert">
                    Import saved, but the view could not refresh. Do not import again.
                  </p>
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await onImported();
                        setRefreshError(false);
                      })
                    }
                  >
                    Retry view refresh
                  </button>
                </>
              )}
              <button disabled={busy} onClick={() => setOpen(false)}>
                Close
              </button>
            </div>
          )}
          {busy && <p role="status">Working on GeoJSON…</p>}
          {error && <p role="alert">{error}</p>}
        </div>
      </Modal>
    </div>
  );
}
