import { useEffect, useMemo, useRef, useState } from 'react';
import type { FeatureCollection } from './api';
import { createGeographicBoundsCalculator } from './map-bounds';
import type { MapBounds } from './map-bounds';
import { loadRouteTile, routeTileMinZoom, routeTileProtocol } from './route-tile-transport';

const moduleUrl = 'https://unpkg.com/maplibre-gl@6.16.0/dist/maplibre-gl.mjs';
const styleUrl = 'https://tiles.openfreemap.org/styles/liberty';

interface MapSource {
  setData: (data: FeatureCollection) => void;
}
type MapEvent = { sourceId?: string; error?: Error };

interface MapInstance {
  on: (
    event: string,
    layerOrCallback: string | ((event: MapEvent) => void),
    callback?: (event: {
      features?: Array<{ properties?: Record<string, unknown> }>;
      lngLat?: { lng: number; lat: number };
    }) => void,
  ) => void;
  addSource: (name: string, options: unknown) => void;
  addLayer: (options: unknown, beforeId?: string) => void;
  getLayer: (name: string) => unknown;
  removeLayer: (name: string) => void;
  removeSource: (name: string) => void;
  setLayerZoomRange: (layer: string, minZoom: number, maxZoom: number) => void;
  getSource: (name: string) => MapSource | undefined;
  remove: () => void;
  resize: () => void;
  setPaintProperty: (layer: string, property: string, value: unknown) => void;
  fitBounds: (bounds: [[number, number], [number, number]], options: unknown) => void;
  easeTo: (options: unknown) => void;
}
type MapLibrary = {
  Map: new (options: unknown) => MapInstance;
  addProtocol: (scheme: string, load: typeof loadRouteTile) => void;
};
const registeredLibraries = new WeakSet<MapLibrary>();
const tileSourceId = 'atlas-route-tiles';
const tileLayerId = 'atlas-route-detail';
const tileVisitId = 'atlas-visit-detail';
const tileClusterId = 'atlas-cluster-detail';
const tileCountId = 'atlas-count-detail';
const overviewPointLayers = ['atlas-visits', 'atlas-overview-clusters', 'atlas-overview-counts'];

export type ColorMode = 'trip' | 'transport';
const palette = ['#23617c', '#c16a3b', '#3c8765', '#71549b', '#bc5d75', '#b38b36'];

function colorExpression(data: FeatureCollection, colorBy: ColorMode): unknown {
  if (colorBy === 'transport') {
    return [
      'match',
      ['get', 'transportMode'],
      'walking',
      '#31937b',
      'hiking',
      '#498c3d',
      'cycling',
      '#5a9f5f',
      'train',
      '#b56536',
      'metro',
      '#9a5b9f',
      'tram',
      '#b58a39',
      'car',
      '#52739a',
      'bus',
      '#6a8a9c',
      'taxi',
      '#aa7a61',
      'plane',
      '#507fc2',
      'boat',
      '#498fa2',
      'ferry',
      '#5399a8',
      '#657889',
    ];
  }
  const trips = [
    ...new Set(
      data.features
        .map((feature) => feature.properties.tripId)
        .filter((id): id is string => typeof id === 'string'),
    ),
  ].sort();
  if (trips.length === 0) return '#23617c';
  return [
    'match',
    ['get', 'tripId'],
    ...trips.flatMap((id, index) => [id, palette[index % palette.length]]),
    '#657889',
  ];
}

export function MapCanvas({
  data,
  label,
  colorBy = 'trip',
  onSelect,
  focusKey = 'initial',
  fitData,
  fitBoundsOverride,
  routeTiles,
  zoomOverviewClusters = false,
}: {
  data: FeatureCollection;
  label: string;
  colorBy?: ColorMode;
  onSelect?: (properties: Record<string, string | null>) => void;
  focusKey?: string;
  fitData?: FeatureCollection;
  fitBoundsOverride?: MapBounds;
  routeTiles?: string;
  zoomOverviewClusters?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const map = useRef<MapInstance | null>(null);
  const latest = useRef<FeatureCollection>(data);
  const latestColor = useRef<ColorMode>(colorBy);
  const latestSelect = useRef(onSelect);
  const latestZoomOverview = useRef(zoomOverviewClusters);
  const target = fitData ?? data;
  const calculateBounds = useMemo(createGeographicBoundsCalculator, []);
  const bounds = useMemo(
    () => fitBoundsOverride ?? calculateBounds(target),
    [calculateBounds, target, fitBoundsOverride],
  );
  const focusTarget = useRef(bounds);
  const lastFitted = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failedTiles, setFailedTiles] = useState<string | null>(null);
  const activeTileTemplate = useRef<string | undefined>(undefined);

  function fitToContent(bounds: MapBounds | null) {
    if (!map.current || !loaded || !ref.current?.clientWidth || !ref.current.clientHeight)
      return false;
    if (!bounds) return false;
    if (bounds[0][0] === bounds[1][0] && bounds[0][1] === bounds[1][1]) {
      map.current.easeTo({ center: bounds[0], zoom: 11, duration: 450 });
    } else {
      map.current.fitBounds(bounds, { padding: 48, maxZoom: 13, duration: 450 });
    }
    return true;
  }

  useEffect(() => {
    focusTarget.current = bounds;
    if (loaded && lastFitted.current !== focusKey && fitToContent(focusTarget.current)) {
      lastFitted.current = focusKey;
    }
  }, [bounds, focusKey, loaded]);

  useEffect(() => {
    const container = ref.current;
    if (!container || !loaded) return;
    const resize = () => {
      if (!container.clientWidth || !container.clientHeight) return;
      map.current?.resize();
      if (lastFitted.current !== focusKey && fitToContent(focusTarget.current)) {
        lastFitted.current = focusKey;
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    return () => observer.disconnect();
  }, [loaded, focusKey]);

  useEffect(() => {
    latest.current = data;
    map.current?.getSource('atlas')?.setData(data);
  }, [data]);

  useEffect(() => {
    latestSelect.current = onSelect;
    latestZoomOverview.current = zoomOverviewClusters;
  }, [onSelect, zoomOverviewClusters]);

  useEffect(() => {
    latestColor.current = colorBy;
    if (map.current && loaded) {
      const color = colorExpression(data, colorBy);
      map.current.setPaintProperty('atlas-routes', 'line-color', color);
      if (map.current.getLayer(tileLayerId)) {
        map.current.setPaintProperty(tileLayerId, 'line-color', color);
      }
    }
  }, [data, colorBy, loaded]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !loaded || !routeTiles || failedTiles === routeTiles) return;
    activeTileTemplate.current = routeTiles;
    instance.addSource(tileSourceId, {
      type: 'vector',
      tiles: [routeTiles],
      minzoom: routeTileMinZoom,
      maxzoom: 18,
    });
    instance.addLayer(
      {
        id: tileLayerId,
        type: 'line',
        source: tileSourceId,
        'source-layer': 'routes',
        minzoom: routeTileMinZoom,
        paint: {
          'line-color': colorExpression(latest.current, latestColor.current),
          'line-width': 4,
          'line-opacity': 0.85,
        },
      },
      'atlas-proposals',
    );
    const withVisits =
      new URLSearchParams(routeTiles.split('?')[1]).get('includeVisits') === 'true';
    if (withVisits) {
      instance.addLayer({
        id: tileVisitId,
        source: tileSourceId,
        'source-layer': 'visits',
        type: 'circle',
        filter: ['==', ['get', 'kind'], 'visit'],
        minzoom: routeTileMinZoom,
        paint: {
          'circle-radius': 6,
          'circle-color': '#2677a3',
          'circle-stroke-width': 2,
          'circle-stroke-color': '#ffffff',
        },
      });
      instance.addLayer({
        id: tileClusterId,
        source: tileSourceId,
        'source-layer': 'visits',
        type: 'circle',
        filter: ['==', ['get', 'kind'], 'cluster'],
        minzoom: routeTileMinZoom,
        paint: {
          'circle-radius': ['step', ['to-number', ['get', 'pointCount']], 15, 100, 20, 1000, 26],
          'circle-color': '#23617c',
          'circle-stroke-width': 2,
          'circle-stroke-color': '#ffffff',
        },
      });
      instance.addLayer({
        id: tileCountId,
        source: tileSourceId,
        'source-layer': 'visits',
        type: 'symbol',
        filter: ['==', ['get', 'kind'], 'cluster'],
        minzoom: routeTileMinZoom,
        layout: {
          'text-field': ['get', 'pointCount'],
          'text-size': 11,
          'text-allow-overlap': true,
        },
        paint: { 'text-color': '#ffffff' },
      });
      for (const layer of overviewPointLayers)
        instance.setLayerZoomRange(layer, 0, routeTileMinZoom);
    }
    instance.setLayerZoomRange('atlas-routes', 0, routeTileMinZoom);
    return () => {
      activeTileTemplate.current = undefined;
      if (map.current !== instance) return;
      instance.setLayerZoomRange('atlas-routes', 0, 24);
      for (const layer of overviewPointLayers) instance.setLayerZoomRange(layer, 0, 24);
      for (const layer of [tileCountId, tileClusterId, tileVisitId, tileLayerId]) {
        if (instance.getLayer(layer)) instance.removeLayer(layer);
      }
      if (instance.getSource(tileSourceId)) instance.removeSource(tileSourceId);
    };
  }, [routeTiles, data, loaded, failedTiles]);

  useEffect(() => {
    if (failedTiles && failedTiles !== routeTiles) setFailedTiles(null);
  }, [routeTiles, failedTiles]);

  useEffect(() => {
    if (!ref.current) return;
    let cancelled = false;
    let mapReady = false;
    let created: MapInstance | undefined;
    async function initialize() {
      try {
        // Vite deliberately leaves this documented CDN ESM import unchanged.
        // MapLibre/tile requests happen client-side and can fail independently of the API.
        const lib = (await import(/* @vite-ignore */ moduleUrl)) as MapLibrary;
        if (cancelled || !ref.current) return;
        if (!registeredLibraries.has(lib)) {
          lib.addProtocol(routeTileProtocol, loadRouteTile);
          registeredLibraries.add(lib);
        }
        created = new lib.Map({
          container: ref.current,
          style: styleUrl,
          center: [0, 15],
          zoom: 1.4,
          attributionControl: true,
        });
        map.current = created;
        created.on('error', (event) => {
          if (
            !cancelled &&
            activeTileTemplate.current &&
            (event.sourceId === tileSourceId || event.error?.message.includes('Atlas route tile'))
          ) {
            setFailedTiles(activeTileTemplate.current);
            return;
          }
          if (!cancelled && !mapReady) {
            setError('Map style could not be loaded. Your timeline remains available.');
          }
        });
        created.on('load', () => {
          if (cancelled || !created) return;
          mapReady = true;
          setError(null);
          created.addSource('atlas', { type: 'geojson', data: latest.current });
          created.addLayer({
            id: 'atlas-routes',
            type: 'line',
            source: 'atlas',
            filter: ['==', ['get', 'kind'], 'route'],
            paint: {
              'line-color': colorExpression(latest.current, latestColor.current),
              'line-width': 4,
              'line-opacity': 0.85,
            },
          });
          created.addLayer({
            id: 'atlas-proposals',
            type: 'line',
            source: 'atlas',
            filter: ['==', ['get', 'kind'], 'proposal'],
            paint: {
              'line-color': '#a25115',
              'line-width': 5,
              'line-dasharray': [2, 2],
            },
          });
          created.addLayer({
            id: 'atlas-visits',
            type: 'circle',
            source: 'atlas',
            filter: ['==', ['get', 'kind'], 'visit'],
            paint: {
              'circle-radius': 6,
              'circle-color': '#2677a3',
              'circle-stroke-width': 2,
              'circle-stroke-color': '#ffffff',
            },
          });
          created.addLayer({
            id: 'atlas-overview-clusters',
            type: 'circle',
            source: 'atlas',
            filter: ['==', ['get', 'kind'], 'cluster'],
            paint: {
              'circle-radius': [
                'step',
                ['to-number', ['get', 'pointCount']],
                15,
                100,
                20,
                1000,
                26,
              ],
              'circle-color': '#23617c',
              'circle-stroke-width': 2,
              'circle-stroke-color': '#ffffff',
            },
          });
          created.addLayer({
            id: 'atlas-overview-counts',
            type: 'symbol',
            source: 'atlas',
            filter: ['==', ['get', 'kind'], 'cluster'],
            layout: {
              'text-field': ['get', 'pointCount'],
              'text-size': 11,
              'text-allow-overlap': true,
            },
            paint: { 'text-color': '#ffffff' },
          });
          function registerSelection(layer: string, kind?: string) {
            created?.on('click', layer, (event) => {
              const raw = event.features?.[0]?.properties;
              if (!raw || !latestSelect.current) return;
              const properties = Object.fromEntries(
                Object.entries(raw).map(([key, value]) => [
                  key,
                  value === null || value === undefined ? null : String(value),
                ]),
              );
              if (kind) properties.kind = kind;
              if (
                layer === 'atlas-overview-clusters' &&
                latestZoomOverview.current &&
                event.lngLat
              ) {
                created?.easeTo({
                  center: [event.lngLat.lng, event.lngLat.lat],
                  zoom: routeTileMinZoom + 2,
                  duration: 450,
                });
              }
              if (layer === tileClusterId && event.lngLat) {
                const zoom = Number(properties.tileZoom);
                if (Number.isInteger(zoom) && zoom >= routeTileMinZoom && zoom < 18) {
                  created?.easeTo({
                    center: [event.lngLat.lng, event.lngLat.lat],
                    zoom: Math.min(18, zoom + 2),
                    duration: 450,
                  });
                }
              }
              latestSelect.current(properties);
            });
          }
          registerSelection('atlas-overview-clusters');
          registerSelection('atlas-visits');
          registerSelection('atlas-routes');
          registerSelection(tileLayerId, 'route');
          registerSelection(tileVisitId, 'visit');
          registerSelection(tileClusterId, 'cluster');
          setLoaded(true);
        });
      } catch {
        if (!cancelled)
          setError('Map tiles or MapLibre could not be loaded. Your timeline remains available.');
      }
    }
    void initialize();
    return () => {
      cancelled = true;
      created?.remove();
      map.current = null;
    };
  }, []);

  return (
    <section className="map-shell" aria-label={label}>
      <div ref={ref} className="map-surface" role="img" aria-label={label} />
      {bounds && (
        <button
          type="button"
          className="map-fit-button"
          disabled={!loaded}
          onClick={() => {
            if (fitToContent(bounds)) lastFitted.current = focusKey;
          }}
        >
          Fit to content
        </button>
      )}
      {!loaded && !error && <p className="map-hint">Loading interactive map…</p>}
      {error && (
        <p className="map-hint" role="status">
          {error}
        </p>
      )}
      {routeTiles && failedTiles === routeTiles && (
        <p className="map-hint" role="status">
          {data.routeDisplay === 'tiles-only'
            ? 'Detailed route tiles are unavailable. Select a smaller trip or retry.'
            : 'Detailed route tiles are unavailable. Showing the simplified overview instead.'}
          <button type="button" onClick={() => setFailedTiles(null)}>
            Retry detailed routes
          </button>
        </p>
      )}
      {data.features.length === 0 && data.routeDisplay !== 'tiles-only' && (
        <p className="map-empty">
          No recorded geographic coordinates or saved routes to display yet.
        </p>
      )}
    </section>
  );
}
