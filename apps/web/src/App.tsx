import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Group, Modal, TextInput } from '@mantine/core';
import { modals } from '@mantine/modals';
import { notifications } from '@mantine/notifications';
import { AtlasHttpError, atlasApi, exploreExportUrl } from './api';
import type {
  FeatureCollection,
  ArchivedVisitRow,
  Feature,
  Place,
  Timeline,
  Trip,
  TripDay,
  VisitRow,
} from './api';
import { MapCanvas } from './MapCanvas';
import type { ColorMode } from './MapCanvas';
import { routeTileTemplate } from './route-tile-transport';
import type { MapBounds } from './map-bounds';
import { descendantTripIds, emptyFeatures, visibleFeatures } from './map-data';
import { describeLeg, describeLegTimes } from './leg-display';
import { describeLegDuration } from './time-zones';
import { resolveTripPeriod } from './trip-period';
import { indexFirstBy, orderTrips } from './trip-tree';
import { RouteReview } from './RouteReview';
import { GeocodeSearch } from './GeocodeSearch';
import { schedulePlaceSearch } from './place-search';
import { GeoJsonTools } from './GeoJsonTools';
import { ArchiveTools } from './ArchiveTools';
import { demoMode } from './deployment-mode';

type View = 'explore' | 'trips' | 'editor';
type MobilePanel = 'timeline' | 'map';

const lastEditorTripKey = 'travel-atlas:last-editor-trip';
const colorPreferenceKey = 'travel-atlas:map-colors';

function readColorPreference(): ColorMode {
  if (demoMode) return 'trip';
  try {
    return window.localStorage.getItem(colorPreferenceKey) === 'transport' ? 'transport' : 'trip';
  } catch {
    return 'trip';
  }
}

function isTripActive(trip: Trip): boolean {
  return !trip.isArchived && !trip.archivedByParent;
}

function readLastEditorTrip(): string | null {
  if (demoMode) return null;
  try {
    return window.localStorage.getItem(lastEditorTripKey);
  } catch {
    return null;
  }
}

function exploreParams() {
  return new URLSearchParams(window.location.search);
}

function readLocation(basePath: string): {
  view: View;
  tripId: string | null;
  dayId: string | null;
} {
  const path = window.location.pathname.slice(basePath.length);
  if (path === '/explore' || path === '/') {
    return { view: 'explore', tripId: exploreParams().get('trip'), dayId: null };
  }
  if (path === '/trips') return { view: 'trips', tripId: null, dayId: null };
  if (path === '/editor') return { view: 'editor', tripId: null, dayId: null };
  const match = /^\/trips\/([0-9a-f-]{36})$/i.exec(path);
  if (match) {
    return {
      view: 'editor',
      tripId: match[1],
      dayId: new URLSearchParams(window.location.search).get('day'),
    };
  }
  return { view: 'explore', tripId: null, dayId: null };
}
function urlFor(view: View, tripId: string | null, dayId: string | null): string {
  if (view === 'trips') return '/trips';
  if (view !== 'editor') return '/explore';
  if (!tripId) return '/editor';
  return '/trips/' + tripId + (dayId ? '?day=' + encodeURIComponent(dayId) : '');
}

function TripDateEditor({
  trip,
  disabled,
  onSave,
}: {
  trip: Trip;
  disabled: boolean;
  onSave: (changes: { manualStartDate: string | null; manualEndDate: string | null }) => void;
}) {
  const [start, setStart] = useState(trip.manualStartDate ?? '');
  const [end, setEnd] = useState(trip.manualEndDate ?? '');
  const [invalid, setInvalid] = useState(false);
  const effectiveStart = start || trip.computedStartDate;
  const effectiveEnd = end || trip.computedEndDate;
  const savedConflict = resolveTripPeriod(trip).isConflicting;
  useEffect(() => {
    setStart(trip.manualStartDate ?? '');
    setEnd(trip.manualEndDate ?? '');
    setInvalid(false);
  }, [trip.id, trip.revision, trip.manualStartDate, trip.manualEndDate]);
  return (
    <details className="trip-dates">
      <summary>Edit dates</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (effectiveStart && effectiveEnd && effectiveStart > effectiveEnd) {
            setInvalid(true);
            return;
          }
          setInvalid(false);
          onSave({ manualStartDate: start || null, manualEndDate: end || null });
        }}
      >
        <label>
          Start date override (optional)
          <input
            type="date"
            value={start}
            disabled={disabled}
            onChange={(event) => setStart(event.target.value)}
          />
        </label>
        <label>
          End date override (optional)
          <input
            type="date"
            value={end}
            disabled={disabled}
            onChange={(event) => setEnd(event.target.value)}
          />
        </label>
        <p className="muted">
          Leave empty to use dates calculated from recorded days and subtrips.
        </p>
        {savedConflict && (
          <p role="alert">
            Trip period conflict: saved corrections no longer match the recorded days. Adjust the
            dates or clear an override.
          </p>
        )}
        {invalid && (
          <p role="alert">Trip period conflict: start cannot be after the resulting end date.</p>
        )}
        <button type="submit" disabled={disabled}>
          Save trip dates
        </button>
      </form>
    </details>
  );
}

function TripPeriodSummary({ trip }: { trip: Trip }) {
  const { start, end, isConflicting } = resolveTripPeriod(trip);
  return (
    <>
      <small className="trip-period">
        {isConflicting
          ? 'Period inconsistent'
          : `${start ?? 'Start unknown'} — ${end ?? 'End unknown'}`}
        {trip.parentTripId ? ' · Subtrip' : ''}
      </small>
      {isConflicting && (
        <div className="trip-period-alert" role="alert">
          <strong>Trip period conflict</strong>
          <div>
            Start {start} is later than end {end}. Edit dates to resolve this conflict.
          </div>
          <div>Recorded days are unchanged.</div>
        </div>
      )}
    </>
  );
}

export function App({ basePath = '' }: { basePath?: string } = {}) {
  const addVisitRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>(() => readLocation(basePath).view);
  const [filterFrom, setFilterFrom] = useState(() => exploreParams().get('from') ?? '');
  const [filterTo, setFilterTo] = useState(() => exploreParams().get('to') ?? '');
  const [filterMode, setFilterMode] = useState(() => exploreParams().get('transport') ?? '');
  const [filterConfidence, setFilterConfidence] = useState<
    'all' | 'confirmed' | 'estimated' | 'unknown'
  >(() => {
    const value = exploreParams().get('certainty');
    return value === 'confirmed' || value === 'estimated' || value === 'unknown' ? value : 'all';
  });
  const [colorBy, setColorBy] = useState<ColorMode>(readColorPreference);
  useEffect(() => {
    if (demoMode) return;
    try {
      window.localStorage.setItem(colorPreferenceKey, colorBy);
    } catch {
      // Optional browser preference; filtering still works.
    }
  }, [colorBy]);
  const [routePreview, setRoutePreview] = useState<Feature | null>(null);
  const [selectedMapItem, setSelectedMapItem] = useState<Feature['properties'] | null>(null);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [lastEditorTripId, setLastEditorTripId] = useState(readLastEditorTrip);
  const [tripId, setTripId] = useState<string | null>(() => readLocation(basePath).tripId);
  const [days, setDays] = useState<TripDay[]>([]);
  const [combinedDays, setCombinedDays] = useState<
    (TripDay & { tripTitle: string; depth: number })[]
  >([]);
  const [dayId, setDayId] = useState<string | null>(() => readLocation(basePath).dayId);
  const [loadedTimeline, setTimeline] = useState<Timeline | null>(null);
  const [loadedArchivedVisits, setArchivedVisits] = useState<ArchivedVisitRow[]>([]);
  const timeline =
    loadedTimeline?.day.id === dayId && loadedTimeline.day.tripId === tripId
      ? loadedTimeline
      : null;
  const archivedVisits = timeline ? loadedArchivedVisits : [];
  const [visitVisibility, setVisitVisibility] = useState<'active' | 'archived' | 'all'>('active');
  const [places, setPlaces] = useState<Place[]>([]);
  const [overviewCell, setOverviewCell] = useState<string | undefined>();
  const worldOverview = view === 'explore' && !tripId;
  const scope = useMemo(
    () => ({
      enabled: view === 'explore' || (view === 'editor' && Boolean(tripId)),
      tripId,
      fallbackOverview:
        view === 'explore'
          ? {
              fromDate: filterFrom || undefined,
              toDate: filterTo || undefined,
              transportMode: filterMode || undefined,
              confidence: filterConfidence === 'all' ? undefined : filterConfidence,
            }
          : {},
      overview: worldOverview
        ? {
            cell: overviewCell,
            fromDate: filterFrom || undefined,
            toDate: filterTo || undefined,
            transportMode: filterMode || undefined,
            confidence: filterConfidence === 'all' ? undefined : filterConfidence,
          }
        : undefined,
    }),
    [view, tripId, worldOverview, overviewCell, filterFrom, filterTo, filterMode, filterConfidence],
  );
  const mapKey = JSON.stringify(scope);
  const [loadedMap, setLoadedMap] = useState<{
    key: string;
    data: FeatureCollection;
    aggregated?: boolean;
  } | null>(null);
  const features = loadedMap?.key === mapKey ? loadedMap.data : emptyFeatures;
  const fallbackMap = loadedMap?.key === mapKey && loadedMap.aggregated === true;
  const tilesOnly = features.routeDisplay === 'tiles-only';
  const mapScope = useRef({ scope, key: mapKey });
  const mapRequest = useRef<AbortController | null>(null);
  const [mapLoading, setMapLoading] = useState(false);
  const overviewBounds = useMemo<MapBounds | undefined>(() => {
    if (!worldOverview || !overviewCell) return undefined;
    const [level, x, y] = overviewCell.split(':').map(Number);
    const scale = 0.2 * 10 ** level;
    return [
      [x / scale - 180, y / scale - 90],
      [(x + 1) / scale - 180, (y + 1) / scale - 90],
    ];
  }, [worldOverview, overviewCell]);
  const [tripName, setTripName] = useState('');
  const [newTripParentId, setNewTripParentId] = useState('');
  const [nextDayFirstVisit, setNextDayFirstVisit] = useState<VisitRow | null>(null);
  const [connectionTargetTripId, setConnectionTargetTripId] = useState('');
  const [connectionTargetDayId, setConnectionTargetDayId] = useState('');
  const [connectionTargetDays, setConnectionTargetDays] = useState<TripDay[]>([]);
  const [connectionTargetFirstVisit, setConnectionTargetFirstVisit] = useState<VisitRow | null>(
    null,
  );
  const [showArchived, setShowArchived] = useState(false);
  const [dayDate, setDayDate] = useState('');
  const [editedDayDate, setEditedDayDate] = useState('');
  const [placeQuery, setPlaceQuery] = useState('');
  const [placesLoading, setPlacesLoading] = useState(false);
  const [placeLon, setPlaceLon] = useState('');
  const [placeLat, setPlaceLat] = useState('');
  const [placeConfidence, setPlaceConfidence] = useState<'confirmed' | 'estimated' | 'unknown'>(
    'estimated',
  );
  const [placeId, setPlaceId] = useState('');
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>('timeline');
  const [selectedVisitId, setSelectedVisitId] = useState<string | null>(null);
  const [visitPlaceQuery, setVisitPlaceQuery] = useState('');
  const [visitPlacesLoading, setVisitPlacesLoading] = useState(false);
  const [visitPlaceId, setVisitPlaceId] = useState('');
  const [visitPlaces, setVisitPlaces] = useState<Place[]>([]);
  const [selectedLegId, setSelectedLegId] = useState<string | null>(null);
  const [legMode, setLegMode] = useState('');
  const [departureDate, setDepartureDate] = useState('');
  const [departureTime, setDepartureTime] = useState('');
  const [arrivalDate, setArrivalDate] = useState('');
  const [arrivalTime, setArrivalTime] = useState('');
  const [departureRangeStart, setDepartureRangeStart] = useState('');
  const [departureRangeEnd, setDepartureRangeEnd] = useState('');
  const [arrivalRangeStart, setArrivalRangeStart] = useState('');
  const [arrivalRangeEnd, setArrivalRangeEnd] = useState('');
  const [departureZone, setDepartureZone] = useState('');
  const [arrivalZone, setArrivalZone] = useState('');
  const [suggestedZones, setSuggestedZones] = useState<{
    departure: string[];
    arrival: string[];
  } | null>(null);
  const [departurePrecision, setDeparturePrecision] = useState<
    'exact' | 'approximate' | 'range' | 'unknown'
  >('unknown');
  const [arrivalPrecision, setArrivalPrecision] = useState<
    'exact' | 'approximate' | 'range' | 'unknown'
  >('unknown');
  const [departureCertainty, setDepartureCertainty] = useState<
    'confirmed' | 'estimated' | 'unknown'
  >('unknown');
  const [arrivalCertainty, setArrivalCertainty] = useState<'confirmed' | 'estimated' | 'unknown'>(
    'unknown',
  );
  const [legConfidence, setLegConfidence] = useState<'confirmed' | 'estimated' | 'unknown'>(
    'unknown',
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<Trip | null>(null);
  const [renameValue, setRenameValue] = useState('');

  function navigate(
    nextView: View,
    nextTripId: string | null = tripId,
    nextDayId: string | null = null,
  ) {
    const targetView = nextView;
    if (targetView !== view || nextTripId !== tripId || nextDayId !== dayId) {
      setSelectedVisitId(null);
      setSelectedLegId(null);
    }
    const url = basePath + urlFor(targetView, nextTripId, nextDayId);
    if (window.location.pathname + window.location.search !== url) {
      window.history.pushState(null, '', url);
    }
    setView(targetView);
    if (targetView === 'editor') {
      setTripId(nextTripId);
      setDayId(nextDayId);
    }
  }
  useEffect(() => {
    const onPopState = () => {
      const next = readLocation(basePath);
      setSelectedVisitId(null);
      setSelectedLegId(null);
      setView(next.view);
      setTripId(next.tripId);
      setDayId(next.dayId);
      if (next.view === 'explore') {
        const params = exploreParams();
        setFilterFrom(params.get('from') ?? '');
        setFilterTo(params.get('to') ?? '');
        setFilterMode(params.get('transport') ?? '');
        const certainty = params.get('certainty');
        setFilterConfidence(
          certainty === 'confirmed' || certainty === 'estimated' || certainty === 'unknown'
            ? certainty
            : 'all',
        );
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [basePath]);
  useEffect(() => {
    if (
      view !== 'editor' ||
      !tripId ||
      window.location.pathname !== basePath + '/trips/' + tripId
    ) {
      return;
    }
    const url = basePath + urlFor('editor', tripId, dayId);
    if (window.location.pathname + window.location.search !== url) {
      window.history.replaceState(null, '', url);
    }
  }, [basePath, view, tripId, dayId]);

  useEffect(() => {
    if (view !== 'explore') return;
    const params = new URLSearchParams();
    if (tripId) params.set('trip', tripId);
    if (filterFrom) params.set('from', filterFrom);
    if (filterTo) params.set('to', filterTo);
    if (filterMode) params.set('transport', filterMode);
    if (filterConfidence !== 'all') params.set('certainty', filterConfidence);
    const query = params.toString();
    const url = basePath + '/explore' + (query ? '?' + query : '');
    if (window.location.pathname + window.location.search !== url) {
      window.history.replaceState(null, '', url);
    }
  }, [basePath, view, tripId, filterFrom, filterTo, filterMode, filterConfidence]);

  function confirmAction(
    title: string,
    message: string,
    confirmLabel: string,
    action: () => Promise<void>,
    destructive = false,
  ) {
    modals.openConfirmModal({
      title,
      children: message,
      labels: { confirm: confirmLabel, cancel: 'Cancel' },
      confirmProps: destructive ? { color: 'red' } : undefined,
      onConfirm: () => {
        void action();
      },
    });
  }

  const execute = useCallback(async (action: () => Promise<void>) => {
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Unexpected error';
      setError(message);
      notifications.show({ title: 'Operation failed', message, color: 'red', autoClose: 12000 });
    } finally {
      setPending(false);
    }
  }, []);

  const loadTrips = useCallback(async () => {
    const data = await atlasApi.trips(true);
    setTrips(data);
  }, []);
  const loadDays = useCallback(async (id: string) => {
    const data = await atlasApi.days(id);
    setDays(data);
    return data;
  }, []);
  const loadTimeline = useCallback(async (id: string, day: string) => {
    const [current, archived] = await Promise.all([
      atlasApi.timeline(id, day),
      atlasApi.archivedVisits(id, day),
    ]);
    setTimeline(current);
    setArchivedVisits(archived);
  }, []);
  const loadExplore = useCallback(async () => {
    const { scope, key } = mapScope.current;
    mapRequest.current?.abort();
    if (!scope.enabled) {
      setMapLoading(false);
      return;
    }
    const controller = new AbortController();
    mapRequest.current = controller;
    setMapLoading(true);
    try {
      let data;
      let aggregated = false;
      try {
        data = await atlasApi.explore(scope.tripId, controller.signal, scope.overview);
      } catch (cause) {
        if (
          controller.signal.aborted ||
          scope.overview ||
          !(cause instanceof AtlasHttpError) ||
          cause.status !== 413
        )
          throw cause;
        data = await atlasApi.explore(scope.tripId, controller.signal, scope.fallbackOverview);
        aggregated = true;
      }
      if (!controller.signal.aborted) setLoadedMap({ key, data, aggregated });
    } catch (cause) {
      if (!controller.signal.aborted) throw cause;
    } finally {
      if (!controller.signal.aborted) setMapLoading(false);
    }
  }, []);

  useEffect(() => {
    void execute(loadTrips);
  }, [execute, loadTrips]);

  useEffect(() => {
    mapScope.current = { scope, key: mapKey };
    setLoadedMap(null);
    void loadExplore().catch((cause: unknown) => setError(String(cause)));
    return () => mapRequest.current?.abort();
  }, [scope, mapKey, loadExplore]);

  useEffect(() => {
    if (view !== 'editor') return;
    if (!tripId) {
      setDays([]);
      setDayId(null);
      setTimeline(null);
      return;
    }
    let active = true;
    const controller = new AbortController();
    atlasApi
      .days(tripId, controller.signal)
      .then((result) => {
        if (!active) return;
        setDays(result);
        setDayId((current) =>
          result.some((day) => day.id === current) ? current : (result[0]?.id ?? null),
        );
      })
      .catch((cause: unknown) => {
        if (active) setError(String(cause));
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [tripId, view]);

  useEffect(() => {
    if (view !== 'editor') {
      setTimeline(null);
      setArchivedVisits([]);
      return;
    }
    if (!tripId || !dayId) {
      setTimeline(null);
      setArchivedVisits([]);
      return;
    }
    let active = true;
    const controller = new AbortController();
    Promise.all([
      atlasApi.timeline(tripId, dayId, controller.signal),
      atlasApi.archivedVisits(tripId, dayId, controller.signal),
    ])
      .then(([result, archived]) => {
        if (active) {
          setTimeline(result);
          setArchivedVisits(archived);
        }
      })
      .catch((cause: unknown) => {
        if (active) setError(String(cause));
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [tripId, dayId, view]);

  useEffect(() => {
    if (view !== 'editor' || !tripId || !dayId) {
      setPlacesLoading(false);
      return;
    }
    setPlacesLoading(true);
    return schedulePlaceSearch(
      placeQuery,
      atlasApi.places,
      setPlaces,
      (cause) => setError(String(cause)),
      () => setPlacesLoading(false),
    );
  }, [view, tripId, dayId, placeQuery]);

  useEffect(() => {
    let active = true;
    setCombinedDays([]);
    const controller = new AbortController();
    if (view === 'editor' && tripId)
      atlasApi
        .combinedDays(tripId, controller.signal)
        .then((result) => {
          if (active) setCombinedDays(result);
        })
        .catch(() => {
          if (active) setCombinedDays([]);
        });
    return () => {
      active = false;
      controller.abort();
    };
  }, [view, tripId, trips, days]);
  const selectedTrip = trips.find((trip) => trip.id === tripId);
  useEffect(() => {
    if (view !== 'editor' || !selectedTrip || !isTripActive(selectedTrip)) return;
    setLastEditorTripId(selectedTrip.id);
    if (demoMode) return;
    try {
      window.localStorage.setItem(lastEditorTripKey, selectedTrip.id);
    } catch {
      // Storage is optional; the URL remains authoritative.
    }
  }, [view, selectedTrip]);
  const relatedTrips = useMemo(() => {
    const byId = new Map(trips.map((trip) => [trip.id, trip]));
    const root = (id: string): string => {
      const seen = new Set<string>();
      let current = id;
      while (byId.get(current)?.parentTripId && !seen.has(current)) {
        seen.add(current);
        current = byId.get(current)!.parentTripId!;
      }
      return current;
    };
    return tripId
      ? trips.filter(
          (trip) => trip.id !== tripId && isTripActive(trip) && root(trip.id) === root(tripId),
        )
      : [];
  }, [tripId, trips]);
  useEffect(() => {
    let active = true;
    setConnectionTargetDays([]);
    setConnectionTargetDayId('');
    setConnectionTargetFirstVisit(null);
    const controller = new AbortController();
    if (view === 'editor' && !demoMode && connectionTargetTripId) {
      atlasApi
        .days(connectionTargetTripId, controller.signal)
        .then((result) => {
          if (active) setConnectionTargetDays(result.filter((day) => !day.isArchived));
        })
        .catch(() => {
          if (active) setConnectionTargetDays([]);
        });
    }
    return () => {
      active = false;
      controller.abort();
    };
  }, [view, connectionTargetTripId]);
  useEffect(() => {
    let active = true;
    setConnectionTargetFirstVisit(null);
    const controller = new AbortController();
    if (view === 'editor' && !demoMode && connectionTargetTripId && connectionTargetDayId) {
      atlasApi
        .timeline(connectionTargetTripId, connectionTargetDayId, controller.signal)
        .then((result) => {
          if (active) setConnectionTargetFirstVisit(result.visits[0] ?? null);
        })
        .catch(() => {
          if (active) setConnectionTargetFirstVisit(null);
        });
    }
    return () => {
      active = false;
      controller.abort();
    };
  }, [view, connectionTargetTripId, connectionTargetDayId]);
  const selectedDay = days.find((day) => day.id === dayId);
  const dayReadOnly = Boolean(
    selectedDay?.isArchived || selectedTrip?.isArchived || selectedTrip?.archivedByParent,
  );
  const followingDay = days.find((day) => selectedDay && day.position === selectedDay.position + 1);
  useEffect(() => {
    let active = true;
    setNextDayFirstVisit(null);
    const controller = new AbortController();
    if (view === 'editor' && !demoMode && tripId && followingDay && !followingDay.isArchived) {
      atlasApi
        .timeline(tripId, followingDay.id, controller.signal)
        .then((next) => {
          if (active) setNextDayFirstVisit(next.visits[0] ?? null);
        })
        .catch(() => {
          if (active) setNextDayFirstVisit(null);
        });
    }
    return () => {
      active = false;
      controller.abort();
    };
  }, [view, tripId, followingDay?.id, followingDay?.revision, followingDay?.isArchived]);
  const activeTrips = useMemo(() => trips.filter(isTripActive), [trips]);
  const recentTrips = activeTrips.slice(0, 3);
  const lastEditorTrip = activeTrips.find((trip) => trip.id === lastEditorTripId);
  const visibleSubtrips = trips.filter(
    (trip) => trip.parentTripId === tripId && (showArchived || isTripActive(trip)),
  );
  const displayedTrips = showArchived ? trips : activeTrips;
  const orderedTrips = useMemo(() => orderTrips(displayedTrips), [displayedTrips]);
  const incomingLegs = useMemo(
    () => indexFirstBy(timeline?.legs ?? [], (leg) => leg.toVisitId),
    [timeline],
  );
  const timelineVisitIds = useMemo(
    () => new Set(timeline?.visits.map((visit) => visit.id)),
    [timeline],
  );
  useEffect(() => {
    setEditedDayDate(selectedDay?.localDate ?? '');
  }, [selectedDay?.id, selectedDay?.revision]);
  const outgoingCrossDay = timeline?.crossDayLegs.find((leg) =>
    timelineVisitIds.has(leg.fromVisitId),
  );
  const selectedVisit = timeline?.visits.find((visit) => visit.id === selectedVisitId);
  const selectedLeg = [...(timeline?.legs ?? []), ...(timeline?.crossDayLegs ?? [])].find(
    (leg) => leg.id === selectedLegId,
  );
  useEffect(() => {
    setVisitPlaceQuery(selectedVisit?.placeName ?? '');
    setVisitPlaceId(selectedVisit?.placeId ?? '');
  }, [selectedVisit?.id, selectedVisit?.revision]);
  useEffect(() => {
    if (view !== 'editor' || !selectedVisit?.id) {
      setVisitPlacesLoading(false);
      return;
    }
    setVisitPlacesLoading(true);
    return schedulePlaceSearch(
      visitPlaceQuery,
      atlasApi.places,
      setVisitPlaces,
      (cause) => setError(String(cause)),
      () => setVisitPlacesLoading(false),
    );
  }, [view, selectedVisit?.id, visitPlaceQuery]);
  const sameDayLeg = Boolean(
    selectedLeg &&
    timelineVisitIds.has(selectedLeg.fromVisitId) &&
    timelineVisitIds.has(selectedLeg.toVisitId),
  );
  const suggestedLegDate = sameDayLeg ? (selectedDay?.localDate ?? '') : '';
  const datetimeInput = (value: string | null) =>
    value ? value.slice(0, 16).replace(' ', 'T') : '';
  const legDraftDirty = Boolean(
    selectedLeg &&
    (legMode !== (selectedLeg.transportMode ?? '') ||
      legConfidence !== selectedLeg.transportConfidence ||
      departureDate !== (selectedLeg.departureLocalDate ?? suggestedLegDate) ||
      departureTime !== (selectedLeg.departureLocalTime?.slice(0, 5) ?? '') ||
      arrivalDate !== (selectedLeg.arrivalLocalDate ?? suggestedLegDate) ||
      arrivalTime !== (selectedLeg.arrivalLocalTime?.slice(0, 5) ?? '') ||
      departureRangeStart !== datetimeInput(selectedLeg.departureRangeStart) ||
      departureRangeEnd !== datetimeInput(selectedLeg.departureRangeEnd) ||
      arrivalRangeStart !== datetimeInput(selectedLeg.arrivalRangeStart) ||
      arrivalRangeEnd !== datetimeInput(selectedLeg.arrivalRangeEnd) ||
      departureZone !== (selectedLeg.departureTimeZone ?? '') ||
      arrivalZone !== (selectedLeg.arrivalTimeZone ?? '') ||
      departurePrecision !== selectedLeg.departureTimePrecision ||
      arrivalPrecision !== selectedLeg.arrivalTimePrecision ||
      departureCertainty !== selectedLeg.departureTimeConfidence ||
      arrivalCertainty !== selectedLeg.arrivalTimeConfidence),
  );

  useEffect(() => {
    if (!selectedLeg) return;
    const suggestedDate = suggestedLegDate;
    setLegMode(selectedLeg.transportMode ?? '');
    setDepartureDate(selectedLeg.departureLocalDate ?? suggestedDate);
    setDepartureTime(selectedLeg.departureLocalTime?.slice(0, 5) ?? '');
    setArrivalDate(selectedLeg.arrivalLocalDate ?? suggestedDate);
    setArrivalTime(selectedLeg.arrivalLocalTime?.slice(0, 5) ?? '');
    setDepartureRangeStart(datetimeInput(selectedLeg.departureRangeStart));
    setDepartureRangeEnd(datetimeInput(selectedLeg.departureRangeEnd));
    setArrivalRangeStart(datetimeInput(selectedLeg.arrivalRangeStart));
    setArrivalRangeEnd(datetimeInput(selectedLeg.arrivalRangeEnd));
    setDepartureZone(selectedLeg.departureTimeZone ?? '');
    setArrivalZone(selectedLeg.arrivalTimeZone ?? '');
    setDeparturePrecision(selectedLeg.departureTimePrecision);
    setArrivalPrecision(selectedLeg.arrivalTimePrecision);
    setDepartureCertainty(selectedLeg.departureTimeConfidence);
    setArrivalCertainty(selectedLeg.arrivalTimeConfidence);
    setLegConfidence(selectedLeg.transportConfidence as 'confirmed' | 'estimated' | 'unknown');
  }, [selectedLeg?.id, selectedLeg?.revision, suggestedLegDate]);

  useEffect(() => {
    let active = true;
    setSuggestedZones(null);
    if (selectedLeg?.id) {
      atlasApi
        .suggestLegTimeZones(selectedLeg.id)
        .then((suggestions) => {
          if (active) setSuggestedZones(suggestions);
        })
        .catch(() => {
          if (active) setSuggestedZones(null);
        });
    }
    return () => {
      active = false;
    };
  }, [selectedLeg?.id]);
  const displayed = useMemo(
    () =>
      worldOverview || fallbackMap
        ? features
        : visibleFeatures(features, {
            tripId,
            tripIds: tripId ? descendantTripIds(tripId, trips) : undefined,
            fromDate: view === 'explore' ? filterFrom : '',
            toDate: view === 'explore' ? filterTo : '',
            transportMode: view === 'explore' ? filterMode : '',
            confidence: view === 'explore' ? filterConfidence : 'all',
          }),
    [
      features,
      worldOverview,
      fallbackMap,
      tripId,
      trips,
      view,
      filterFrom,
      filterTo,
      filterMode,
      filterConfidence,
    ],
  );

  useEffect(
    () => setSelectedMapItem(null),
    [tripId, view, filterFrom, filterTo, filterMode, filterConfidence],
  );

  useEffect(
    () => setRoutePreview(null),
    [selectedLegId, selectedLeg?.revision, tripId, dayId, view],
  );
  const activePreview =
    view === 'editor' && routePreview?.properties.legId === selectedLegId ? routePreview : null;
  const editorFeatures = useMemo(() => {
    if (!activePreview) return displayed;
    return { ...displayed, features: [...displayed.features, activePreview] };
  }, [displayed, activePreview]);
  const mapFocusKey = [tripId, dayId, selectedVisitId, selectedLegId, Boolean(activePreview)].join(
    ':',
  );

  const focusFeatures = useMemo(() => {
    if (activePreview) return { type: 'FeatureCollection' as const, features: [activePreview] };
    if (view !== 'editor') return displayed;
    const bySelection = selectedVisitId
      ? displayed.features.filter((feature) => feature.properties.visitId === selectedVisitId)
      : selectedLegId
        ? displayed.features.filter((feature) => feature.properties.legId === selectedLegId)
        : [];
    const byDay = dayId
      ? displayed.features.filter((feature) => feature.properties.dayId === dayId)
      : [];
    const hasMatchingSelection = (selectedVisitId || selectedLegId) && bySelection.length > 0;
    return {
      type: 'FeatureCollection' as const,
      features: hasMatchingSelection ? bySelection : byDay.length ? byDay : displayed.features,
    };
  }, [displayed, view, dayId, selectedVisitId, selectedLegId, activePreview]);

  function selectExploreFeature(properties: Feature['properties']) {
    if (worldOverview && properties.kind === 'cluster' && properties.clusterCell) {
      setOverviewCell(properties.clusterCell);
      setSelectedMapItem(null);
      return;
    }
    setSelectedMapItem(properties);
  }

  function openMapFeature(properties: Feature['properties']) {
    if (!properties.tripId) return;
    navigate('editor', properties.tripId, properties.dayId ?? null);
    setSelectedVisitId(properties.kind === 'visit' ? (properties.visitId ?? null) : null);
    setSelectedLegId(properties.kind === 'route' ? (properties.legId ?? null) : null);
    setMobilePanel('map');
  }

  function selectEditorMapFeature(properties: Feature['properties']) {
    if (properties.kind === 'cluster') return;
    if (properties.tripId && properties.tripId !== tripId) {
      navigate('editor', properties.tripId, properties.dayId ?? null);
    } else if (properties.dayId && days.some((day) => day.id === properties.dayId)) {
      setDayId(properties.dayId);
    }
    setSelectedVisitId(properties.kind === 'visit' ? (properties.visitId ?? null) : null);
    setSelectedLegId(properties.kind === 'route' ? (properties.legId ?? null) : null);
    setMobilePanel('map');
  }

  async function addTrip() {
    const title = tripName.trim();
    if (!title) return;
    await execute(async () => {
      const trip = await atlasApi.addTrip(title, newTripParentId || null);
      await loadTrips();
      setTripName('');
      setNewTripParentId('');
      navigate('editor', trip.id);
      notifications.show({
        title: 'Trip created',
        message: title,
        color: 'teal',
      });
    });
  }
  async function changeTrip(
    trip: Trip,
    changes: {
      title?: string;
      isArchived?: boolean;
      parentTripId?: string | null;
      manualStartDate?: string | null;
      manualEndDate?: string | null;
    },
  ) {
    await execute(async () => {
      await atlasApi.updateTrip(trip.id, trip.revision, changes);
      await Promise.all([loadTrips(), loadExplore()]);
      if (changes.isArchived && tripId === trip.id) {
        setTripId(null);
        navigate('trips');
      }
      if (changes.title) setRenameTarget(null);
      notifications.show({
        title: 'Trip saved',
        message: changes.title
          ? 'Trip renamed successfully.'
          : changes.isArchived === true
            ? 'Trip archived.'
            : changes.isArchived === false
              ? 'Trip restored.'
              : 'Trip details updated.',
        color: 'teal',
      });
    });
  }

  function renameTrip(trip: Trip) {
    setRenameTarget(trip);
    setRenameValue(trip.title);
  }

  async function submitRename() {
    if (!renameTarget) return;
    const title = renameValue.trim();
    if (!title || title === renameTarget.title) {
      setRenameTarget(null);
      return;
    }
    await changeTrip(renameTarget, { title });
  }

  async function toggleTripArchive(trip: Trip) {
    if (!trip.isArchived) {
      confirmAction(
        'Archive trip',
        'Archive this trip? Its history will remain saved.',
        'Archive',
        () => changeTrip(trip, { isArchived: true }),
        true,
      );
      return;
    }
    await changeTrip(trip, { isArchived: false });
  }

  async function addDay() {
    if (!tripId) return;
    await execute(async () => {
      const created = await atlasApi.addDay(tripId, dayDate || null);
      await Promise.all([loadDays(tripId), loadTrips()]);
      setSelectedVisitId(null);
      setSelectedLegId(null);
      setDayId(created.id);
      setDayDate('');
      notifications.show({
        title: 'Day created',
        message: 'Day saved.',
        color: 'teal',
      });
    });
  }
  async function toggleDayArchive() {
    if (!tripId || !dayId || !selectedDay) return;
    if (!selectedDay.isArchived) {
      confirmAction(
        'Archive day',
        'Archive this day? Its Visits and historical Legs will be preserved.',
        'Archive',
        async () => {
          await performDayArchive();
        },
        true,
      );
      return;
    }
    await performDayArchive();
  }

  async function performDayArchive() {
    if (!tripId || !dayId || !selectedDay) return;
    await execute(async () => {
      await atlasApi.archiveDay(tripId, dayId, selectedDay.revision, !selectedDay.isArchived);
      setSelectedVisitId(null);
      setSelectedLegId(null);
      await Promise.all([
        loadDays(tripId),
        loadTimeline(tripId, dayId),
        loadExplore(),
        loadTrips(),
      ]);
      notifications.show({
        title: 'Day saved',
        message: selectedDay.isArchived ? 'Day restored.' : 'Day archived.',
        color: 'teal',
      });
    });
  }
  async function updateDayDate() {
    if (!tripId || !dayId || !selectedDay) return;
    await execute(async () => {
      await atlasApi.editDay(tripId, dayId, selectedDay.revision, editedDayDate || null);
      await Promise.all([loadDays(tripId), loadTimeline(tripId, dayId), loadTrips()]);
      notifications.show({
        title: 'Day date saved',
        message: 'Changes saved.',
        color: 'teal',
      });
    });
  }

  async function connectToFollowingDay() {
    if (!tripId || !selectedDay || !followingDay) return;
    confirmAction(
      'Connect days',
      'Connect the last Visit of this day to the first of the next day?',
      'Connect',
      performConnectToFollowingDay,
    );
  }

  async function performConnectToFollowingDay() {
    if (!tripId || !selectedDay || !followingDay) return;
    await execute(async () => {
      await atlasApi.connectDays(tripId, selectedDay.id, followingDay.id);
      await Promise.all([loadTimeline(tripId, selectedDay.id), loadExplore(), loadTrips()]);
      notifications.show({
        title: 'Days connected',
        message: 'Travel Leg created.',
        color: 'teal',
      });
    });
  }

  function proposeCrossTripConnection() {
    if (
      !tripId ||
      !selectedDay ||
      !connectionTargetTripId ||
      !connectionTargetDayId ||
      !connectionTargetFirstVisit ||
      !timeline?.visits.length
    )
      return;
    confirmAction(
      'Connect trips',
      `Connect the last Visit of this day to ${connectionTargetFirstVisit.placeName ?? 'the first Visit of the selected day'}? No travel route or transport will be assumed.`,
      'Connect',
      async () => {
        await execute(async () => {
          await atlasApi.connectTrips(
            tripId,
            selectedDay.id,
            connectionTargetTripId,
            connectionTargetDayId,
          );
          await Promise.all([loadTimeline(tripId, selectedDay.id), loadExplore(), loadTrips()]);
          notifications.show({
            title: 'Trips connected',
            message: 'Unknown draft Leg created or restored.',
            color: 'teal',
          });
        });
      },
    );
  }
  function proposeCrossTripDisconnect(leg: NonNullable<typeof selectedLeg>) {
    confirmAction(
      'Disconnect trips',
      'Disconnect this cross-trip Leg? Its route history and evidence will be retained.',
      'Disconnect',
      async () => {
        await execute(async () => {
          await atlasApi.disconnectTrips(leg.id, leg.revision);
          if (tripId && dayId) {
            await Promise.all([loadTimeline(tripId, dayId), loadExplore(), loadTrips()]);
          }
          setSelectedLegId(null);
        });
      },
    );
  }
  async function disconnectFromFollowingDay() {
    if (!tripId || !selectedDay || !followingDay || !outgoingCrossDay) return;
    confirmAction(
      'Disconnect days',
      'Disconnect these days? The previous Leg and its evidence remain saved.',
      'Disconnect',
      performDisconnectFromFollowingDay,
      true,
    );
  }

  async function performDisconnectFromFollowingDay() {
    if (!tripId || !selectedDay || !followingDay || !outgoingCrossDay) return;
    await execute(async () => {
      await atlasApi.disconnectDays(
        tripId,
        selectedDay.id,
        followingDay.id,
        outgoingCrossDay.id,
        outgoingCrossDay.revision,
      );
      await Promise.all([loadTimeline(tripId, selectedDay.id), loadExplore(), loadTrips()]);
      notifications.show({
        title: 'Days disconnected',
        message: 'Historical travel details remain saved.',
        color: 'teal',
      });
    });
  }

  async function addPlace() {
    const name = placeQuery.trim();
    if (!name || placeId) return;
    await execute(async () => {
      const place = await atlasApi.addPlace(name);
      setPlaceQuery(name);
      setPlaceId(place.id);
      setPlaces((previous) => [
        ...previous.filter((candidate) => candidate.id !== place.id),
        place,
      ]);
      notifications.show({ title: 'Place created', message: name, color: 'teal' });
    });
  }
  async function saveCoordinates() {
    if (!placeId || !tripId || !dayId) return;
    if (!placeLon.trim() || !placeLat.trim()) {
      setError('Enter both longitude and latitude.');
      return;
    }
    const lon = Number(placeLon),
      lat = Number(placeLat);
    if (
      !Number.isFinite(lon) ||
      !Number.isFinite(lat) ||
      lon < -180 ||
      lon > 180 ||
      lat < -90 ||
      lat > 90
    ) {
      setError('Coordinates are outside valid longitude/latitude bounds.');
      return;
    }
    const currentPlace = places.find((place) => place.id === placeId);
    if (!currentPlace) {
      setError('Select an existing Place before editing its coordinates.');
      return;
    }
    await execute(async () => {
      const updated = await atlasApi.updatePlace(
        placeId,
        currentPlace.revision,
        [lon, lat],
        placeConfidence,
      );
      setPlaces((previous) => previous.map((place) => (place.id === updated.id ? updated : place)));
      await Promise.all([loadTimeline(tripId, dayId), loadExplore(), loadTrips()]);
      notifications.show({
        title: 'Coordinates saved',
        message: 'Place updated.',
        color: 'teal',
      });
    });
  }

  async function addVisit() {
    if (!tripId || !dayId || selectedDay?.isArchived) return;
    await execute(async () => {
      await atlasApi.addVisit(tripId, dayId, placeId || null);
      await Promise.all([loadTimeline(tripId, dayId), loadExplore(), loadTrips()]);
      notifications.show({
        title: 'Visit added',
        message: 'Visit saved.',
        color: 'teal',
      });
    });
  }
  async function moveVisit(index: number, direction: -1 | 1) {
    if (!tripId || !dayId || !timeline || selectedDay?.isArchived) return;
    const next = timeline.visits.map((visit) => visit.id);
    const other = index + direction;
    if (other < 0 || other >= next.length) return;
    [next[index], next[other]] = [next[other], next[index]];
    await execute(async () => {
      await atlasApi.reorder(tripId, dayId, next);
      await Promise.all([loadTimeline(tripId, dayId), loadExplore(), loadTrips()]);
      notifications.show({
        title: 'Visit order saved',
        message: 'Timeline updated.',
        color: 'teal',
      });
    });
  }
  async function saveLeg() {
    if (!selectedLeg || !tripId || !dayId) return;
    if ((!departureDate && departureTime) || (!arrivalDate && arrivalTime)) {
      setError('A clock time needs a date; leave both empty if unknown.');
      return;
    }
    for (const [precision, start, end] of [
      [departurePrecision, departureRangeStart, departureRangeEnd],
      [arrivalPrecision, arrivalRangeStart, arrivalRangeEnd],
    ]) {
      if (precision === 'range' && (!start || !end || start > end)) {
        setError('A time range needs ordered start and end local datetimes.');
        return;
      }
    }
    for (const zone of [departureZone, arrivalZone]) {
      if (!zone) continue;
      try {
        new Intl.DateTimeFormat('en', { timeZone: zone });
      } catch {
        setError('Invalid IANA time zone: ' + zone);
        return;
      }
    }
    await execute(async () => {
      await atlasApi.updateLeg(selectedLeg.id, selectedLeg.revision, {
        transportMode: legMode || null,
        transportConfidence: legConfidence,
        departureLocalDate: departureDate || null,
        departureLocalTime: departureDate && departureTime ? departureTime + ':00' : null,
        departureTimeConfidence: departureCertainty,
        departureTimeZone: departureZone || null,
        departureTimePrecision:
          departurePrecision === 'range' ? 'range' : departureTime ? departurePrecision : 'unknown',
        departureRangeStart: departurePrecision === 'range' ? departureRangeStart : null,
        departureRangeEnd: departurePrecision === 'range' ? departureRangeEnd : null,
        arrivalLocalDate: arrivalDate || null,
        arrivalLocalTime: arrivalDate && arrivalTime ? arrivalTime + ':00' : null,
        arrivalTimeConfidence: arrivalCertainty,
        arrivalTimeZone: arrivalZone || null,
        arrivalTimePrecision:
          arrivalPrecision === 'range' ? 'range' : arrivalTime ? arrivalPrecision : 'unknown',
        arrivalRangeStart: arrivalPrecision === 'range' ? arrivalRangeStart : null,
        arrivalRangeEnd: arrivalPrecision === 'range' ? arrivalRangeEnd : null,
      });
      await Promise.all([loadTimeline(tripId, dayId), loadExplore(), loadTrips()]);
      notifications.show({
        title: 'Leg saved',
        message: 'Travel details updated.',
        color: 'teal',
      });
    });
  }

  async function saveVisitPlace() {
    if (
      !tripId ||
      !dayId ||
      !selectedVisit ||
      selectedDay?.isArchived ||
      selectedTrip?.isArchived
    ) {
      return;
    }
    await execute(async () => {
      await atlasApi.editVisitPlace(
        tripId,
        dayId,
        selectedVisit.id,
        selectedVisit.revision,
        visitPlaceId || null,
      );
      await Promise.all([loadTimeline(tripId, dayId), loadExplore(), loadTrips()]);
      notifications.show({
        title: 'Visit place saved',
        message: 'Visit updated.',
        color: 'teal',
      });
    });
  }

  async function restoreArchivedVisit(visit: ArchivedVisitRow) {
    if (!tripId || !dayId || selectedDay?.isArchived) return;
    await execute(async () => {
      await atlasApi.restoreVisit(tripId, dayId, visit.id);
      await Promise.all([loadTimeline(tripId, dayId), loadExplore(), loadTrips()]);
      notifications.show({
        title: 'Visit restored',
        message: 'Visit active again.',
        color: 'teal',
      });
    });
  }

  async function archiveVisit(visit: VisitRow) {
    if (!tripId || !dayId || selectedDay?.isArchived) return;
    confirmAction(
      'Archive visit',
      'Archive this Visit? Historical Legs will be preserved.',
      'Archive',
      async () => {
        await performArchiveVisit(visit);
      },
      true,
    );
  }

  async function performArchiveVisit(visit: VisitRow) {
    if (!tripId || !dayId || selectedDay?.isArchived) return;
    await execute(async () => {
      await atlasApi.archiveVisit(tripId, dayId, visit.id);
      setSelectedVisitId(null);
      await Promise.all([loadTimeline(tripId, dayId), loadExplore(), loadTrips()]);
      notifications.show({
        title: 'Visit archived',
        message: 'Visit history saved.',
        color: 'teal',
      });
    });
  }

  return (
    <div className="atlas-app">
      <header className="app-header">
        <div className="brand">
          <span className="brand-icon">◎</span>
          <span>Travel Atlas</span>
        </div>
        <nav aria-label="Main navigation">
          <button
            className={view === 'explore' ? 'active' : ''}
            onClick={() => navigate('explore')}
          >
            Explore
          </button>
          <button className={view === 'trips' ? 'active' : ''} onClick={() => navigate('trips')}>
            Trips
          </button>
          <button className={view === 'editor' ? 'active' : ''} onClick={() => navigate('editor')}>
            Trip Editor
          </button>
        </nav>
        <span className="local-label">Local workspace</span>
      </header>

      <Modal
        opened={Boolean(renameTarget)}
        onClose={() => setRenameTarget(null)}
        title="Rename trip"
        centered
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submitRename();
          }}
        >
          <TextInput
            label="Trip name"
            value={renameValue}
            onChange={(event) => setRenameValue(event.currentTarget.value)}
            maxLength={200}
            required
            autoFocus
          />
          <Group justify="flex-end" mt="md">
            <Button variant="default" onClick={() => setRenameTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={pending} disabled={!renameValue.trim()}>
              Save
            </Button>
          </Group>
        </form>
      </Modal>

      {error && (
        <div className="error-banner" role="alert">
          {error}
          <button onClick={() => setError(null)} aria-label="Dismiss error">
            ×
          </button>
        </div>
      )}

      {view === 'explore' && (
        <main className="explore">
          <div className="section-heading">
            <div>
              <span className="eyebrow">Your travel history</span>
              <h1>Explore the atlas</h1>
              <p>Only stored locations and route geometries appear on the map.</p>
            </div>
            <select
              aria-label="Filter map by trip"
              value={tripId ?? ''}
              onChange={(e) => {
                setOverviewCell(undefined);
                setTripId(e.target.value || null);
              }}
            >
              <option value="">All trips</option>
              {activeTrips.map((trip) => (
                <option value={trip.id} key={trip.id}>
                  {trip.title}
                </option>
              ))}
            </select>
          </div>
          <div className="explore-filters">
            <label htmlFor="explore-from">
              From date
              <input
                id="explore-from"
                type="date"
                value={filterFrom}
                onChange={(e) => setFilterFrom(e.target.value)}
              />
            </label>
            <label htmlFor="explore-to">
              To date
              <input
                id="explore-to"
                type="date"
                value={filterTo}
                onChange={(e) => setFilterTo(e.target.value)}
              />
            </label>
            <label htmlFor="explore-transport">
              Transport
              <select
                id="explore-transport"
                value={filterMode}
                onChange={(e) => setFilterMode(e.target.value)}
              >
                <option value="">All transports</option>
                {[
                  'walking',
                  'hiking',
                  'cycling',
                  'train',
                  'metro',
                  'tram',
                  'car',
                  'bus',
                  'taxi',
                  'plane',
                  'boat',
                  'ferry',
                ].map((mode) => (
                  <option key={mode} value={mode}>
                    {mode}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="explore-certainty">
              Geometry certainty
              <select
                id="explore-certainty"
                value={filterConfidence}
                onChange={(e) =>
                  setFilterConfidence(
                    e.target.value as 'all' | 'confirmed' | 'estimated' | 'unknown',
                  )
                }
              >
                <option value="all">All certainty</option>
                <option value="confirmed">Confirmed</option>
                <option value="estimated">Estimated</option>
                <option value="unknown">Unknown</option>
              </select>
            </label>
            <label htmlFor="explore-colors">
              Colors
              <select
                id="explore-colors"
                value={colorBy}
                onChange={(e) => setColorBy(e.target.value as ColorMode)}
              >
                <option value="trip">By trip</option>
                <option value="transport">By transport</option>
              </select>
            </label>
            <button
              onClick={() => {
                setFilterFrom('');
                setFilterTo('');
                setFilterMode('');
                setFilterConfidence('all');
              }}
            >
              Clear filters
            </button>
          </div>
          {mapLoading && <p role="status">Loading map data…</p>}
          <GeoJsonTools
            exportUrl={exploreExportUrl(tripId, {
              fromDate: filterFrom || undefined,
              toDate: filterTo || undefined,
              transportMode: filterMode || undefined,
              confidence: filterConfidence === 'all' ? undefined : filterConfidence,
            })}
            exportDisabled={
              mapLoading || (!worldOverview && !tilesOnly && displayed.features.length === 0)
            }
            onImported={loadExplore}
          />
          {fallbackMap && (
            <p role="status">
              Large trip: showing a simplified map. Zoom in for detail; exports retain original
              geometry.
            </p>
          )}
          {tilesOnly && (
            <p role="status">
              Too many routes for the overview. Zoom in to load route tiles; original routes remain
              available in the export. Regional tiles may include matching routes outside the
              selected overview cell.
            </p>
          )}
          {worldOverview && (
            <p className="map-filter-note">
              World overview: visit clusters and simplified routes. Zoom in for detailed route
              tiles, or select a trip for original geometry. Export includes all matching original
              geometry, not just the region.
              {overviewCell && (
                <button onClick={() => setOverviewCell(undefined)}>Back to world overview</button>
              )}
            </p>
          )}
          <ArchiveTools />
          {filterMode && (
            <p className="map-filter-note">
              Transport filters show saved route geometries only. Visits without a route are not
              assigned a transport.
            </p>
          )}
          <MapCanvas
            data={displayed}
            label="Interactive world map of saved visits and routes"
            colorBy={colorBy}
            focusKey={[
              tripId,
              filterFrom,
              filterTo,
              filterMode,
              filterConfidence,
              overviewCell,
            ].join(':')}
            fitBoundsOverride={overviewBounds}
            routeTiles={
              demoMode
                ? undefined
                : fallbackMap
                  ? routeTileTemplate(scope.fallbackOverview, true, tripId)
                  : worldOverview &&
                      (!overviewCell || tilesOnly) &&
                      loadedMap?.key === mapKey &&
                      scope.overview
                    ? routeTileTemplate(scope.overview, true)
                    : undefined
            }
            zoomOverviewClusters={fallbackMap || tilesOnly}
            onSelect={selectExploreFeature}
          />
          {selectedMapItem && (
            <section className="map-selection" aria-label="Selected map feature">
              <div>
                <span className="eyebrow">Selected {selectedMapItem.kind ?? 'feature'}</span>
                <h2>
                  {selectedMapItem.kind === 'cluster'
                    ? selectedMapItem.pointCount + ' visits in this cell'
                    : (selectedMapItem.name ?? selectedMapItem.transportMode ?? 'Saved route')}
                </h2>
                <p>
                  Date: {selectedMapItem.localDate ?? 'Unknown'} · Certainty:{' '}
                  {selectedMapItem.locationConfidence ?? selectedMapItem.confidence ?? 'Unknown'}
                </p>
              </div>
              {selectedMapItem.kind === 'cluster' && selectedMapItem.tripId && (
                <button onClick={() => setTripId(selectedMapItem.tripId)}>Show this trip</button>
              )}
              {selectedMapItem.kind !== 'cluster' && selectedMapItem.tripId && (
                <button onClick={() => openMapFeature(selectedMapItem)}>
                  Open selected item in editor
                </button>
              )}
              <button aria-label="Close map details" onClick={() => setSelectedMapItem(null)}>
                Close
              </button>
            </section>
          )}
          <div className="info-strip">
            <span>
              {displayed.features.reduce(
                (count, feature) =>
                  count +
                  (feature.properties.kind === 'visit'
                    ? 1
                    : feature.properties.kind === 'cluster'
                      ? Number(feature.properties.pointCount)
                      : 0),
                0,
              )}{' '}
              mapped visits
            </span>
            <span>
              {displayed.features.filter((feature) => feature.properties.kind === 'route').length}{' '}
              saved routes
            </span>
            <span>Missing geometry is not drawn</span>
          </div>
        </main>
      )}

      {view === 'trips' && (
        <main className="trips-page">
          <div className="section-heading">
            <div>
              <span className="eyebrow">Travel library</span>
              <h1>Trips</h1>
              <p>Create a trip once, then add your days and visits.</p>
            </div>
          </div>
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void addTrip();
            }}
          >
            <label htmlFor="trip-title">New trip</label>
            <input
              id="trip-title"
              value={tripName}
              onChange={(e) => setTripName(e.target.value)}
              placeholder="Trip name"
              maxLength={200}
              required
            />
            <label htmlFor="parent-trip">Inside trip (optional)</label>
            <select
              id="parent-trip"
              disabled={demoMode}
              value={newTripParentId}
              onChange={(event) => setNewTripParentId(event.target.value)}
            >
              <option value="">Top-level trip</option>
              {activeTrips.map((trip) => (
                <option key={trip.id} value={trip.id}>
                  {trip.title}
                </option>
              ))}
            </select>
            <button type="submit" disabled={pending}>
              Create trip
            </button>
          </form>
          <label className="archived-toggle">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
            />
            Show archived trips
          </label>
          <div className="trip-grid">
            {orderedTrips.map(({ trip, depth }) => (
              <div
                className="trip-card"
                data-trip-id={trip.id}
                key={trip.id}
                style={{ marginLeft: Math.min(depth, 6) * 12 }}
              >
                <span>{isTripActive(trip) ? 'TRIP' : 'ARCHIVED TRIP'}</span>
                <strong>
                  {depth ? '↳ '.repeat(depth) : ''}
                  {trip.title}
                </strong>
                <TripPeriodSummary trip={trip} />
                <div className="trip-actions">
                  {!trip.isArchived && !trip.archivedByParent && (
                    <button
                      onClick={() => {
                        navigate('editor', trip.id);
                      }}
                    >
                      Open timeline
                    </button>
                  )}
                  <TripDateEditor
                    trip={trip}
                    disabled={demoMode || pending || trip.isArchived || trip.archivedByParent}
                    onSave={(dates) => void changeTrip(trip, dates)}
                  />
                  <label>
                    Parent trip
                    <select
                      aria-label={`Parent trip for ${trip.title}`}
                      value={trip.parentTripId ?? ''}
                      disabled={demoMode || pending || trip.isArchived || trip.archivedByParent}
                      onChange={(event) => {
                        const next = event.target.value || null;
                        confirmAction(
                          'Move trip',
                          'Move this trip and its subtrips? Existing days and journeys will be preserved.',
                          'Move',
                          () => changeTrip(trip, { parentTripId: next }),
                        );
                      }}
                    >
                      <option value="">Top-level trip</option>
                      {activeTrips
                        .filter((candidate) => candidate.id !== trip.id)
                        .map((candidate) => (
                          <option key={candidate.id} value={candidate.id}>
                            {candidate.title}
                          </option>
                        ))}
                    </select>
                  </label>
                  <button onClick={() => void renameTrip(trip)} disabled={pending}>
                    Rename
                  </button>
                  <button
                    onClick={() => void toggleTripArchive(trip)}
                    disabled={demoMode || pending || trip.archivedByParent}
                  >
                    {trip.archivedByParent
                      ? 'Restore parent first'
                      : trip.isArchived
                        ? 'Restore'
                        : 'Archive'}
                  </button>
                </div>
              </div>
            ))}
          </div>
          {activeTrips.length === 0 && !showArchived && (
            <p className="empty-state">No trips yet. Create your first one above.</p>
          )}
        </main>
      )}

      {view === 'editor' && (
        <main className="editor">
          <div className="editor-top">
            <div>
              <span className="eyebrow">Trip Editor</span>
              <h1>{selectedTrip?.title ?? 'Choose a trip'}</h1>
            </div>
            <select
              aria-label="Select trip"
              value={tripId ?? ''}
              onChange={(e) => navigate('editor', e.target.value || null)}
            >
              <option value="">Select trip</option>
              {trips
                .filter((trip) => showArchived || isTripActive(trip) || trip.id === tripId)
                .map((trip) => (
                  <option value={trip.id} key={trip.id}>
                    {trip.title}
                    {trip.isArchived || trip.archivedByParent ? ' (archived)' : ''}
                  </option>
                ))}
            </select>
            <label className="archived-toggle">
              <input
                type="checkbox"
                checked={showArchived}
                onChange={(event) => setShowArchived(event.target.checked)}
              />
              Include archived trips
            </label>
          </div>
          {!tripId ? (
            <section className="recent-trips" aria-label="Recently modified trips">
              <h2>Recently modified trips</h2>
              {lastEditorTrip && (
                <button
                  className="resume-trip"
                  onClick={() => navigate('editor', lastEditorTrip.id)}
                >
                  Resume last opened trip: {lastEditorTrip.title}
                </button>
              )}
              {recentTrips.length > 0 ? (
                <div className="recent-trip-grid">
                  {recentTrips.map((trip) => (
                    <button key={trip.id} onClick={() => navigate('editor', trip.id)}>
                      <strong>{trip.title}</strong>
                      <span>Open timeline</span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="empty-state">No active trips yet. Create one in Trips.</p>
              )}
            </section>
          ) : (
            <>
              {visibleSubtrips.length > 0 && (
                <section className="recent-trips" aria-label="Subtrips of selected trip">
                  <h2>Subtrips</h2>
                  <div className="recent-trip-grid">
                    {visibleSubtrips.map((candidate) => (
                      <button key={candidate.id} onClick={() => navigate('editor', candidate.id)}>
                        <strong>{candidate.title}</strong>
                        <span>
                          {candidate.isArchived || candidate.archivedByParent
                            ? 'Archived subtrip'
                            : 'Open subtrip timeline'}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {!demoMode && relatedTrips.length > 0 && selectedDay && !dayReadOnly && (
                <details className="connect-day">
                  <summary>Connect to another trip (review required)</summary>
                  <p>Connect recorded Visits only. No movement is created until you approve.</p>
                  <label htmlFor="connection-target-trip">Destination trip</label>
                  <select
                    id="connection-target-trip"
                    value={connectionTargetTripId}
                    onChange={(event) => setConnectionTargetTripId(event.target.value)}
                  >
                    <option value="">Choose a related trip</option>
                    {relatedTrips.map((candidate) => (
                      <option value={candidate.id} key={candidate.id}>
                        {candidate.title}
                      </option>
                    ))}
                  </select>
                  <label htmlFor="connection-target-day">Destination day</label>
                  <select
                    id="connection-target-day"
                    value={connectionTargetDayId}
                    onChange={(event) => setConnectionTargetDayId(event.target.value)}
                  >
                    <option value="">Choose a day</option>
                    {connectionTargetDays.map((candidate) => (
                      <option value={candidate.id} key={candidate.id}>
                        {candidate.localDate ?? 'Undated day'} (day {candidate.position + 1})
                      </option>
                    ))}
                  </select>
                  <p>
                    {connectionTargetFirstVisit
                      ? `First destination Visit: ${connectionTargetFirstVisit.placeName ?? 'Unknown Place'}`
                      : 'Select a day with at least one recorded Visit.'}
                  </p>
                  <button
                    disabled={pending || !connectionTargetFirstVisit || !timeline?.visits.length}
                    onClick={proposeCrossTripConnection}
                  >
                    Review trip connection
                  </button>
                </details>
              )}
              <details className="recent-trips" aria-label="Complete trip family timeline">
                <summary>All days in this trip and its subtrips ({combinedDays.length})</summary>
                <p>Only recorded days are included. Select one to open its editable timeline.</p>
                <div className="recent-trip-grid">
                  {combinedDays.map((entry) => (
                    <button
                      key={entry.id}
                      onClick={() => navigate('editor', entry.tripId, entry.id)}
                    >
                      <strong>
                        {'↳ '.repeat(entry.depth)}
                        {entry.tripTitle}
                      </strong>
                      <span>
                        {entry.localDate ?? 'Date unknown'} · Day {entry.position + 1}
                      </span>
                    </button>
                  ))}
                </div>
              </details>
              <div className="day-bar">
                <div className="day-tabs">
                  {days.map((day) => (
                    <button
                      key={day.id}
                      className={[
                        dayId === day.id ? 'selected' : '',
                        day.isArchived ? 'archived-day' : '',
                      ].join(' ')}
                      onClick={() => {
                        if (day.id !== dayId) {
                          setSelectedVisitId(null);
                          setSelectedLegId(null);
                        }
                        setDayId(day.id);
                      }}
                    >
                      {day.localDate ?? `Day ${day.position + 1} · date unknown`}
                      {day.isArchived ? ' (archived)' : ''}
                    </button>
                  ))}
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void addDay();
                  }}
                  className="day-add"
                >
                  <label htmlFor="day-date">Add day (optional date)</label>
                  <input
                    id="day-date"
                    type="date"
                    value={dayDate}
                    onChange={(e) => setDayDate(e.target.value)}
                  />
                  <button
                    type="submit"
                    disabled={pending || selectedTrip?.isArchived || selectedTrip?.archivedByParent}
                  >
                    + Day
                  </button>
                </form>
              </div>
              {selectedDay && (
                <div className="edit-day-date">
                  <label htmlFor="edit-day-date">Selected day's date (optional)</label>
                  <input
                    id="edit-day-date"
                    disabled={dayReadOnly}
                    type="date"
                    value={editedDayDate}
                    onChange={(e) => setEditedDayDate(e.target.value)}
                  />
                  <button disabled={pending || dayReadOnly} onClick={() => void updateDayDate()}>
                    Save date
                  </button>
                  <button
                    disabled={
                      demoMode ||
                      pending ||
                      selectedTrip?.isArchived ||
                      selectedTrip?.archivedByParent
                    }
                    onClick={() => void toggleDayArchive()}
                  >
                    {selectedDay.isArchived ? 'Restore day' : 'Archive day'}
                  </button>
                </div>
              )}
              {selectedDay?.isArchived && (
                <p className="archived-day-note" role="status">
                  This day is archived. Restore it before editing visits or reconnecting journeys.
                  Historical Legs remain saved.
                </p>
              )}
              {!demoMode &&
                selectedDay &&
                !dayReadOnly &&
                followingDay &&
                !followingDay.isArchived && (
                  <div className="connect-day">
                    <span>
                      {outgoingCrossDay
                        ? 'The selected day is connected to the next day.'
                        : timeline?.visits.length && nextDayFirstVisit
                          ? 'Suggested connection: last recorded Visit → first Visit of the next day. Review before creating.'
                          : 'No complete candidate endpoints recorded; no connection is suggested.'}
                    </span>
                    {outgoingCrossDay ? (
                      <button disabled={pending} onClick={() => void disconnectFromFollowingDay()}>
                        Disconnect from next day
                      </button>
                    ) : (
                      <button
                        disabled={pending || !timeline?.visits.length || !nextDayFirstVisit}
                        onClick={() => void connectToFollowingDay()}
                      >
                        Connect to next day
                      </button>
                    )}
                  </div>
                )}
              <div className="mobile-tabs" aria-label="Editor panels">
                <button
                  className={mobilePanel === 'timeline' ? 'selected' : ''}
                  onClick={() => setMobilePanel('timeline')}
                >
                  Timeline
                </button>
                <button
                  className={mobilePanel === 'map' ? 'selected' : ''}
                  onClick={() => setMobilePanel('map')}
                >
                  Map
                </button>
              </div>
              <div className="editor-layout">
                <aside className={`timeline-panel mobile-${mobilePanel}`}>
                  <div className="panel-heading">
                    <h2>Timeline</h2>
                    <div className="timeline-heading-actions">
                      <span>{timeline?.visits.length ?? 0} active visits</span>
                      {dayId && (
                        <button
                          className="jump-to-add-visit"
                          disabled={dayReadOnly}
                          onClick={() =>
                            addVisitRef.current?.scrollIntoView({
                              behavior: 'smooth',
                              block: 'start',
                            })
                          }
                        >
                          Go to Add visit
                        </button>
                      )}
                    </div>
                  </div>
                  <label htmlFor="visit-visibility">Show visits</label>
                  <select
                    id="visit-visibility"
                    value={visitVisibility}
                    onChange={(event) =>
                      setVisitVisibility(event.target.value as 'active' | 'archived' | 'all')
                    }
                  >
                    <option value="active">Active</option>
                    <option value="archived">Archived</option>
                    <option value="all">All</option>
                  </select>
                  {!dayId && <p className="empty-state">Add a day to begin.</p>}
                  {dayId && (
                    <>
                      {visitVisibility !== 'archived' && (
                        <div className="visit-list">
                          {timeline?.crossDayLegs
                            .filter((leg) => timelineVisitIds.has(leg.toVisitId))
                            .map((leg) => (
                              <button
                                key={leg.id}
                                className="leg-pill cross-day-leg"
                                data-leg-id={leg.id}
                                onClick={() => {
                                  setSelectedLegId(leg.id);
                                  setSelectedVisitId(null);
                                  setMobilePanel('map');
                                }}
                              >
                                <span className="leg-main">
                                  <strong className="leg-summary">
                                    From previous day · {describeLeg(leg)}
                                  </strong>
                                  <span className="leg-edit">Edit</span>
                                </span>
                                <small className="leg-schedule">{describeLegTimes(leg)}</small>
                              </button>
                            ))}
                          {timeline?.visits.map((visit, index) => {
                            const incoming = incomingLegs.get(visit.id);
                            return (
                              <div key={visit.id}>
                                {index > 0 && (
                                  <button
                                    className="leg-pill"
                                    data-leg-id={incoming?.id ?? ''}
                                    disabled={!incoming}
                                    onClick={() => {
                                      setSelectedLegId(incoming?.id ?? null);
                                      setSelectedVisitId(null);
                                      setMobilePanel('map');
                                    }}
                                  >
                                    <span className="leg-main">
                                      <strong className="leg-summary">
                                        {describeLeg(incoming)}
                                      </strong>
                                      <span className="leg-edit">Edit</span>
                                    </span>
                                    {incoming && (
                                      <small className="leg-schedule">
                                        {describeLegTimes(incoming)}
                                      </small>
                                    )}
                                  </button>
                                )}
                                <div
                                  className={`visit-row ${selectedVisitId === visit.id ? 'selected' : ''}`}
                                  data-visit-id={visit.id}
                                >
                                  <button
                                    className="visit-title"
                                    onClick={() => {
                                      setSelectedVisitId(visit.id);
                                      setSelectedLegId(null);
                                      setMobilePanel('map');
                                    }}
                                  >
                                    <span className="visit-number">{index + 1}</span>
                                    <strong>{visit.placeName ?? 'Unknown place'}</strong>
                                    <small>
                                      {visit.placeLocation
                                        ? 'Mapped location'
                                        : 'Coordinates unknown'}
                                    </small>
                                  </button>
                                  <div className="order-controls">
                                    <button
                                      aria-label={`Move visit ${index + 1} up`}
                                      disabled={pending || dayReadOnly || index === 0}
                                      onClick={() => void moveVisit(index, -1)}
                                    >
                                      ↑
                                    </button>
                                    <button
                                      aria-label={`Move visit ${index + 1} down`}
                                      disabled={
                                        pending ||
                                        dayReadOnly ||
                                        index === timeline.visits.length - 1
                                      }
                                      onClick={() => void moveVisit(index, 1)}
                                    >
                                      ↓
                                    </button>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                          {timeline?.crossDayLegs
                            .filter((leg) => timelineVisitIds.has(leg.fromVisitId))
                            .map((leg) => (
                              <button
                                key={leg.id}
                                className="leg-pill cross-day-leg"
                                data-leg-id={leg.id}
                                onClick={() => {
                                  setSelectedLegId(leg.id);
                                  setSelectedVisitId(null);
                                  setMobilePanel('map');
                                }}
                              >
                                <span className="leg-main">
                                  <strong className="leg-summary">
                                    To next day · {describeLeg(leg)}
                                  </strong>
                                  <span className="leg-edit">Edit</span>
                                </span>
                                <small className="leg-schedule">{describeLegTimes(leg)}</small>
                              </button>
                            ))}
                        </div>
                      )}
                      {visitVisibility !== 'active' && (
                        <div className="archived-visits" aria-label="Archived visits">
                          <h3>Archived visits</h3>
                          {archivedVisits.length === 0 && <p>No archived visits in this day.</p>}
                          {archivedVisits.map((visit) => (
                            <div className="visit-row" key={visit.id}>
                              <span>{visit.placeName ?? 'Unknown place'}</span>
                              <button
                                disabled={pending || dayReadOnly}
                                onClick={() => void restoreArchivedVisit(visit)}
                              >
                                Restore visit
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="composer" ref={addVisitRef}>
                        <h3>Add a visit</h3>
                        <label htmlFor="place-search">Search or name a Place</label>
                        <input
                          id="place-search"
                          disabled={dayReadOnly}
                          value={placeQuery}
                          onChange={(e) => {
                            setPlaceQuery(e.target.value);
                            setPlaceId('');
                          }}
                          placeholder="Search existing Places or enter a new name"
                        />
                        <select
                          aria-label="Existing place"
                          aria-busy={placesLoading}
                          disabled={dayReadOnly}
                          value={placeId}
                          onChange={(e) => setPlaceId(e.target.value)}
                        >
                          <option value="">Unknown place</option>
                          {places.map((place) => (
                            <option key={place.id} value={place.id}>
                              {place.name ?? 'Unnamed place'}
                            </option>
                          ))}
                        </select>
                        <button
                          disabled={pending || dayReadOnly || (!placeId && !!placeQuery.trim())}
                          onClick={() => void addVisit()}
                        >
                          + Add visit
                        </button>
                        {placesLoading && <small role="status">Searching saved Places…</small>}
                        {placeQuery.trim() && !placeId && (
                          <>
                            <button
                              disabled={pending || dayReadOnly}
                              onClick={() => void addPlace()}
                            >
                              Create new Place from this name
                            </button>
                            <button
                              disabled={pending || dayReadOnly}
                              onClick={() => {
                                setPlaceQuery('');
                                setPlaceId('');
                              }}
                            >
                              Use unknown place
                            </button>
                            <p className="muted">
                              Select a Place, create one, or record an unknown location.
                            </p>
                            <GeocodeSearch
                              key={placeQuery}
                              query={placeQuery}
                              disabled={pending || dayReadOnly}
                              onCreated={(place) => {
                                setPlaceQuery(place.name ?? '');
                                setPlaceId(place.id);
                                setPlaces((previous) => [
                                  ...previous.filter((candidate) => candidate.id !== place.id),
                                  place,
                                ]);
                              }}
                            />
                          </>
                        )}
                        <details className="coordinate-editor">
                          <summary>Coordinates (optional)</summary>
                          <p className="muted">
                            Changes this reusable Place for every Visit linked to it.
                          </p>
                          <label htmlFor="place-lon">Longitude</label>
                          <input
                            id="place-lon"
                            disabled={dayReadOnly}
                            type="number"
                            min="-180"
                            max="180"
                            step="any"
                            value={placeLon}
                            onChange={(e) => setPlaceLon(e.target.value)}
                          />
                          <label htmlFor="place-lat">Latitude</label>
                          <input
                            id="place-lat"
                            disabled={dayReadOnly}
                            type="number"
                            min="-90"
                            max="90"
                            step="any"
                            value={placeLat}
                            onChange={(e) => setPlaceLat(e.target.value)}
                          />
                          <label htmlFor="place-coord-confidence">Location confidence</label>
                          <select
                            id="place-coord-confidence"
                            disabled={dayReadOnly}
                            value={placeConfidence}
                            onChange={(e) =>
                              setPlaceConfidence(
                                e.target.value as 'confirmed' | 'estimated' | 'unknown',
                              )
                            }
                          >
                            <option value="estimated">Estimated</option>
                            <option value="confirmed">Confirmed</option>
                            <option value="unknown">Unknown</option>
                          </select>
                          <button
                            disabled={pending || dayReadOnly || !placeId}
                            onClick={() => void saveCoordinates()}
                          >
                            Save coordinates
                          </button>
                        </details>
                        <p className="muted">
                          Adding visits creates unknown draft legs within this day only.
                        </p>
                      </div>
                    </>
                  )}
                </aside>
                <section className={`editor-map mobile-${mobilePanel}`}>
                  {mapLoading && <p role="status">Loading map data…</p>}
                  {fallbackMap && (
                    <p role="status">
                      Large trip: showing a simplified map. Zoom in for detail; the timeline is
                      unchanged.
                    </p>
                  )}
                  {tilesOnly && (
                    <p role="status">Too many routes for the overview. Zoom in for route tiles.</p>
                  )}
                  <MapCanvas
                    data={editorFeatures}
                    label="Map of selected trip and its saved geometry"
                    onSelect={selectEditorMapFeature}
                    fitData={focusFeatures}
                    focusKey={mapFocusKey}
                    routeTiles={
                      !demoMode && fallbackMap ? routeTileTemplate({}, true, tripId) : undefined
                    }
                    zoomOverviewClusters={fallbackMap}
                  />
                  {selectedLeg && (
                    <div className="details-panel leg-details">
                      <div>
                        <span className="eyebrow">Leg details</span>
                        <h2>Travel between visits</h2>
                        <p>Transport and geometry have independent certainty.</p>
                        <p role="status">{describeLegDuration(selectedLeg)}</p>
                      </div>
                      <label htmlFor="leg-transport">Transport mode</label>
                      <select
                        id="leg-transport"
                        disabled={dayReadOnly}
                        value={legMode}
                        onChange={(e) => setLegMode(e.target.value)}
                      >
                        <option value="">Unknown</option>
                        {[
                          'walking',
                          'hiking',
                          'cycling',
                          'train',
                          'metro',
                          'tram',
                          'car',
                          'bus',
                          'taxi',
                          'plane',
                          'boat',
                          'ferry',
                        ].map((mode) => (
                          <option key={mode} value={mode}>
                            {mode}
                          </option>
                        ))}
                      </select>
                      <label htmlFor="leg-confidence">Transport certainty</label>
                      <select
                        id="leg-confidence"
                        disabled={dayReadOnly}
                        value={legConfidence}
                        onChange={(e) =>
                          setLegConfidence(e.target.value as 'confirmed' | 'estimated' | 'unknown')
                        }
                      >
                        <option value="unknown">Unknown</option>
                        <option value="estimated">Estimated</option>
                        <option value="confirmed">Confirmed</option>
                      </select>
                      {demoMode && (
                        <p className="muted">Advanced time editing is unavailable in the demo.</p>
                      )}
                      <details className="time-details" hidden={demoMode}>
                        <summary>Departure and arrival times (optional)</summary>
                        <p className="muted">
                          Local time at each endpoint. Enter an IANA zone if known (e.g.
                          Europe/Paris, Asia/Tokyo). No zone is guessed.
                        </p>
                        <label htmlFor="departure-date">Departure date</label>
                        <input
                          id="departure-date"
                          disabled={dayReadOnly}
                          type="date"
                          value={departureDate}
                          onChange={(e) => setDepartureDate(e.target.value)}
                        />
                        <label htmlFor="departure-time">Departure clock time</label>
                        <input
                          id="departure-time"
                          disabled={dayReadOnly}
                          type="time"
                          value={departureTime}
                          onChange={(e) => setDepartureTime(e.target.value)}
                        />
                        <label htmlFor="departure-zone">Departure time zone (IANA, optional)</label>
                        <input
                          id="departure-zone"
                          disabled={dayReadOnly}
                          value={departureZone}
                          placeholder="Europe/Paris"
                          onChange={(e) => setDepartureZone(e.target.value)}
                        />
                        {suggestedZones?.departure.map((zone) => (
                          <button
                            key={zone}
                            type="button"
                            disabled={dayReadOnly}
                            onClick={() => setDepartureZone(zone)}
                          >
                            Use suggested departure zone: {zone}
                          </button>
                        ))}
                        <label htmlFor="departure-precision">Departure precision</label>
                        <select
                          id="departure-precision"
                          disabled={dayReadOnly}
                          value={departurePrecision}
                          onChange={(e) =>
                            setDeparturePrecision(
                              e.target.value as 'exact' | 'approximate' | 'range' | 'unknown',
                            )
                          }
                        >
                          <option value="unknown">Unknown</option>
                          <option value="approximate">Approximate</option>
                          <option value="range">Range</option>
                          <option value="exact">Exact</option>
                        </select>
                        {departurePrecision === 'range' && (
                          <>
                            <label htmlFor="departure-range-start">
                              Earliest departure (local)
                            </label>
                            <input
                              id="departure-range-start"
                              type="datetime-local"
                              disabled={dayReadOnly}
                              value={departureRangeStart}
                              onChange={(e) => setDepartureRangeStart(e.target.value)}
                            />
                            <label htmlFor="departure-range-end">Latest departure (local)</label>
                            <input
                              id="departure-range-end"
                              type="datetime-local"
                              disabled={dayReadOnly}
                              value={departureRangeEnd}
                              onChange={(e) => setDepartureRangeEnd(e.target.value)}
                            />
                          </>
                        )}
                        <label htmlFor="departure-confidence">Departure certainty</label>
                        <select
                          id="departure-confidence"
                          disabled={dayReadOnly}
                          value={departureCertainty}
                          onChange={(e) =>
                            setDepartureCertainty(
                              e.target.value as 'confirmed' | 'estimated' | 'unknown',
                            )
                          }
                        >
                          <option value="unknown">Unknown</option>
                          <option value="estimated">Estimated</option>
                          <option value="confirmed">Confirmed</option>
                        </select>
                        <label htmlFor="arrival-date">Arrival date</label>
                        <input
                          id="arrival-date"
                          disabled={dayReadOnly}
                          type="date"
                          value={arrivalDate}
                          onChange={(e) => setArrivalDate(e.target.value)}
                        />
                        <label htmlFor="arrival-time">Arrival clock time</label>
                        <input
                          id="arrival-time"
                          disabled={dayReadOnly}
                          type="time"
                          value={arrivalTime}
                          onChange={(e) => setArrivalTime(e.target.value)}
                        />
                        <label htmlFor="arrival-zone">Arrival time zone (IANA, optional)</label>
                        <input
                          id="arrival-zone"
                          disabled={dayReadOnly}
                          value={arrivalZone}
                          placeholder="Asia/Tokyo"
                          onChange={(e) => setArrivalZone(e.target.value)}
                        />
                        {suggestedZones?.arrival.map((zone) => (
                          <button
                            key={zone}
                            type="button"
                            disabled={dayReadOnly}
                            onClick={() => setArrivalZone(zone)}
                          >
                            Use suggested arrival zone: {zone}
                          </button>
                        ))}
                        <label htmlFor="arrival-precision">Arrival precision</label>
                        <select
                          id="arrival-precision"
                          disabled={dayReadOnly}
                          value={arrivalPrecision}
                          onChange={(e) =>
                            setArrivalPrecision(
                              e.target.value as 'exact' | 'approximate' | 'range' | 'unknown',
                            )
                          }
                        >
                          <option value="unknown">Unknown</option>
                          <option value="approximate">Approximate</option>
                          <option value="range">Range</option>
                          <option value="exact">Exact</option>
                        </select>
                        {arrivalPrecision === 'range' && (
                          <>
                            <label htmlFor="arrival-range-start">Earliest arrival (local)</label>
                            <input
                              id="arrival-range-start"
                              type="datetime-local"
                              disabled={dayReadOnly}
                              value={arrivalRangeStart}
                              onChange={(e) => setArrivalRangeStart(e.target.value)}
                            />
                            <label htmlFor="arrival-range-end">Latest arrival (local)</label>
                            <input
                              id="arrival-range-end"
                              type="datetime-local"
                              disabled={dayReadOnly}
                              value={arrivalRangeEnd}
                              onChange={(e) => setArrivalRangeEnd(e.target.value)}
                            />
                          </>
                        )}
                        <label htmlFor="arrival-confidence">Arrival certainty</label>
                        <select
                          id="arrival-confidence"
                          disabled={dayReadOnly}
                          value={arrivalCertainty}
                          onChange={(e) =>
                            setArrivalCertainty(
                              e.target.value as 'confirmed' | 'estimated' | 'unknown',
                            )
                          }
                        >
                          <option value="unknown">Unknown</option>
                          <option value="estimated">Estimated</option>
                          <option value="confirmed">Confirmed</option>
                        </select>
                      </details>
                      {selectedLeg.tripId !== selectedLeg.toTripId && (
                        <button
                          disabled={pending || dayReadOnly}
                          onClick={() => proposeCrossTripDisconnect(selectedLeg)}
                        >
                          Disconnect cross-trip Leg
                        </button>
                      )}
                      <button disabled={pending || dayReadOnly} onClick={() => void saveLeg()}>
                        Save Leg
                      </button>
                      <GeoJsonTools
                        key={selectedLeg.id}
                        leg={selectedLeg}
                        disabled={pending || dayReadOnly || legDraftDirty}
                        onImported={async () => {
                          if (tripId && dayId) {
                            await Promise.all([
                              loadTimeline(tripId, dayId),
                              loadExplore(),
                              loadTrips(),
                            ]);
                          }
                        }}
                      />
                      <RouteReview
                        key={selectedLeg.id + ':' + selectedLeg.revision}
                        leg={selectedLeg}
                        disabled={pending || dayReadOnly}
                        unsaved={legDraftDirty}
                        onPreview={setRoutePreview}
                        onSaved={async () => {
                          if (tripId && dayId) {
                            await Promise.all([
                              loadTimeline(tripId, dayId),
                              loadExplore(),
                              loadTrips(),
                            ]);
                          }
                        }}
                      />
                    </div>
                  )}
                  {selectedVisit && (
                    <div className="details-panel">
                      <div>
                        <span className="eyebrow">Details</span>
                        <h2>{selectedVisit.placeName ?? 'Unknown place'}</h2>
                        <p>
                          {selectedVisit.placeLocation
                            ? 'Coordinates recorded'
                            : 'No recorded coordinates'}
                        </p>
                      </div>
                      <details className="visit-place-editor">
                        <summary>Change place</summary>
                        <p>
                          Current place:{' '}
                          <strong>{selectedVisit.placeName ?? 'Unknown place'}</strong>
                        </p>
                        <label htmlFor="visit-place-search">Search an existing Place</label>
                        <input
                          id="visit-place-search"
                          value={visitPlaceQuery}
                          onChange={(event) => setVisitPlaceQuery(event.target.value)}
                          placeholder="Search existing Places"
                          disabled={pending || dayReadOnly}
                        />
                        <select
                          aria-label="Place for selected visit"
                          aria-busy={visitPlacesLoading}
                          value={visitPlaceId}
                          onChange={(event) => setVisitPlaceId(event.target.value)}
                          disabled={pending || dayReadOnly}
                        >
                          <option value="">Unknown Place</option>
                          {selectedVisit.placeId &&
                            !visitPlaces.some((place) => place.id === selectedVisit.placeId) && (
                              <option value={selectedVisit.placeId}>
                                {selectedVisit.placeName ?? 'Current Place'}
                              </option>
                            )}
                          {visitPlaces.map((place) => (
                            <option key={place.id} value={place.id}>
                              {place.name ?? 'Unnamed Place'}
                            </option>
                          ))}
                        </select>
                        <button
                          disabled={
                            pending ||
                            selectedDay?.isArchived ||
                            selectedTrip?.isArchived ||
                            visitPlaceId === (selectedVisit.placeId ?? '')
                          }
                          onClick={() => void saveVisitPlace()}
                        >
                          Save Place correction
                        </button>
                        {visitPlacesLoading && <small role="status">Searching saved Places…</small>}
                        <p>This updates the Visit, not the reusable Place or its saved history.</p>
                      </details>
                      <button
                        onClick={() => void archiveVisit(selectedVisit)}
                        disabled={demoMode || pending || dayReadOnly}
                      >
                        Archive visit
                      </button>
                    </div>
                  )}
                </section>
              </div>
            </>
          )}
        </main>
      )}
      <footer className="app-footer">Private local atlas · Unknown means not recorded</footer>
    </div>
  );
}
