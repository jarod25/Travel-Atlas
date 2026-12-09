import type { Feature, LegRow, Place, Trip, TripDay, VisitRow } from './api';

const limit = 500;
const legHistoryLimit = 1500;
const transportModes = new Set([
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
]);
const json = (value: unknown, status = 200) => Response.json(value, { status });
const unavailable = () =>
  json({ error: 'This operation is unavailable in the temporary demo.' }, 403);
const invalid = () => json({ error: 'Invalid demo request' }, 400);
const missing = () => json({ error: 'Demo record not found' }, 404);
const conflict = () => json({ error: 'Demo record changed; reload it' }, 412);
const full = () => json({ error: 'Demo record limit reached' }, 422);

function name(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
}

function date(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function point(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
    Math.abs(value[0]) <= 180 &&
    Math.abs(value[1]) <= 90
  );
}

function certainty(value: unknown): value is 'unknown' | 'estimated' | 'confirmed' {
  return value === 'unknown' || value === 'estimated' || value === 'confirmed';
}

function newLeg(tripId: string, fromVisitId: string, toVisitId: string): LegRow {
  return {
    id: crypto.randomUUID(),
    fromVisitId,
    toVisitId,
    transportMode: null,
    tripId,
    toTripId: tripId,
    revision: 1,
    departureLocalDate: null,
    departureLocalTime: null,
    departureTimeZone: null,
    departureTimePrecision: 'unknown',
    departureRangeStart: null,
    departureRangeEnd: null,
    departureTimeConfidence: 'unknown',
    arrivalLocalDate: null,
    arrivalLocalTime: null,
    arrivalTimeZone: null,
    arrivalTimePrecision: 'unknown',
    arrivalRangeStart: null,
    arrivalRangeEnd: null,
    arrivalTimeConfidence: 'unknown',
    movementConfidence: 'unknown',
    transportConfidence: 'unknown',
    geometryConfidence: 'unknown',
  };
}

/** One independent ephemeral workspace. No network, storage, or production fallback. */
export function createDemoTransport(): typeof fetch {
  const trips: Trip[] = [];
  const days: TripDay[] = [];
  const places: Place[] = [];
  const visits = new Map<string, VisitRow[]>();
  const legs = new Map<string, LegRow[]>();

  function addTrip(title: string): Trip {
    const trip: Trip = {
      id: crypto.randomUUID(),
      title,
      parentTripId: null,
      archivedByParent: false,
      manualStartDate: null,
      manualEndDate: null,
      computedStartDate: null,
      computedEndDate: null,
      revision: 1,
      isArchived: false,
    };
    trips.push(trip);
    return trip;
  }

  function addDay(trip: Trip, localDate: string | null): TripDay {
    const day: TripDay = {
      id: crypto.randomUUID(),
      tripId: trip.id,
      localDate,
      position: days.filter((item) => item.tripId === trip.id).length,
      revision: 1,
      isArchived: false,
    };
    days.push(day);
    visits.set(day.id, []);
    legs.set(day.id, []);
    return day;
  }

  function addPlace(title: string, location: [number, number] | null): Place {
    const place: Place = {
      id: crypto.randomUUID(),
      revision: 1,
      name: title,
      location,
      locationConfidence: location ? 'estimated' : 'unknown',
    };
    places.push(place);
    return place;
  }

  function addVisit(day: TripDay, placeId: string | null) {
    const list = visits.get(day.id)!;
    const visit: VisitRow = {
      id: crypto.randomUUID(),
      revision: 1,
      position: list.length,
      placeId,
      placeName: null,
      placeLocation: null,
    };
    const previous = list.at(-1);
    const draftLeg = previous ? newLeg(day.tripId, previous.id, visit.id) : null;
    list.push(visit);
    if (draftLeg) legs.get(day.id)!.push(draftLeg);
    return { visit, draftLeg };
  }

  function historySize() {
    return [...legs.values()].reduce((count, list) => count + list.length, 0);
  }

  function currentLegs(day: TripDay) {
    const ordered = visits.get(day.id)!;
    const byPair = new Map(
      legs.get(day.id)!.map((leg) => [leg.fromVisitId + ':' + leg.toVisitId, leg]),
    );
    return ordered.slice(1).map((visit, index) => {
      const leg = byPair.get(ordered[index].id + ':' + visit.id);
      if (!leg) throw new Error('Missing demo Leg');
      return leg;
    });
  }

  function currentVisit(visit: VisitRow): VisitRow {
    const place = places.find((item) => item.id === visit.placeId);
    return { ...visit, placeName: place?.name ?? null, placeLocation: place?.location ?? null };
  }

  function tripSummary(trip: Trip): Trip {
    const dates = days
      .filter((day) => day.tripId === trip.id && !day.isArchived)
      .flatMap((day) => (day.localDate ? [day.localDate] : []))
      .sort();
    return {
      ...trip,
      computedStartDate: dates[0] ?? null,
      computedEndDate: dates.at(-1) ?? null,
    };
  }

  const sample = addTrip('Synthetic example trip');
  const firstDay = addDay(sample, '2026-01-01');
  addVisit(firstDay, addPlace('Synthetic location A', [0, 0]).id);
  addVisit(firstDay, addPlace('Synthetic location B', [0.1, 0.1]).id);

  return async (input, init) => {
    init?.signal?.throwIfAborted();
    if (typeof input !== 'string' || !input.startsWith('/api/v1/')) return unavailable();
    const url = new URL(input, 'https://demo.invalid');
    const path = url.pathname.slice('/api/v1/'.length).split('/');
    const method = init?.method ?? 'GET';
    let body: Record<string, unknown> = {};
    if (init?.body != null) {
      if (typeof init.body !== 'string' || init.body.length > 16_384) return unavailable();
      try {
        const parsed: unknown = JSON.parse(init.body);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalid();
        body = parsed as Record<string, unknown>;
      } catch {
        return invalid();
      }
    }
    const revision = new Headers(init?.headers).get('If-Match');

    if (path.join('/') === 'explore/geojson' && method === 'GET') {
      const features: Feature[] = [];
      const tripId = url.searchParams.get('tripId');
      const confidence = url.searchParams.get('confidence');
      const from = url.searchParams.get('fromDate');
      const to = url.searchParams.get('toDate');
      if (!url.searchParams.get('transportMode')) {
        for (const day of days) {
          const trip = trips.find((item) => item.id === day.tripId);
          if (!trip || trip.isArchived || day.isArchived || (tripId && trip.id !== tripId))
            continue;
          if (from && (!day.localDate || day.localDate < from)) continue;
          if (to && (!day.localDate || day.localDate > to)) continue;
          for (const visit of visits.get(day.id)!) {
            const place = places.find((item) => item.id === visit.placeId);
            if (!place?.location || (confidence && place.locationConfidence !== confidence))
              continue;
            features.push({
              type: 'Feature',
              geometry: { type: 'Point', coordinates: place.location },
              properties: {
                kind: 'visit',
                tripId: trip.id,
                dayId: day.id,
                visitId: visit.id,
                placeId: place.id,
                name: place.name,
                localDate: day.localDate,
                locationConfidence: place.locationConfidence,
              },
            });
          }
        }
      }
      return json({ type: 'FeatureCollection', features });
    }

    if (path[0] === 'places') {
      if (path.length === 1 && method === 'GET') {
        const q = (url.searchParams.get('q') ?? '').toLowerCase();
        return json(places.filter((place) => place.name?.toLowerCase().includes(q)));
      }
      if (path.length === 1 && method === 'POST') {
        if (!name(body.name)) return invalid();
        if (places.length >= limit) return full();
        return json(addPlace(body.name.trim(), null), 201);
      }
      const place = places.find((item) => item.id === path[1]);
      if (path.length === 2 && method === 'PATCH') {
        if (!place) return missing();
        if (revision !== '"' + place.revision + '"') return conflict();
        if (!certainty(body.confidence)) return invalid();
        if (body.coordinates !== null && !point(body.coordinates)) return invalid();
        if (body.coordinates === null && body.confidence !== 'unknown') return invalid();
        place.location = body.coordinates;
        place.locationConfidence = body.confidence;
        place.revision++;
        return json(place);
      }
      return unavailable();
    }

    if (path[0] === 'legs') {
      const leg = days.flatMap(currentLegs).find((item) => item.id === path[1]);
      if (!leg) return missing();
      if (path.length === 3 && path[2] === 'routes' && method === 'GET') {
        return json({ selectedVersionId: null, proposals: [], versions: [] });
      }
      if (path.length === 3 && path[2] === 'time-zone-suggestions' && method === 'GET') {
        return json({ departure: [], arrival: [], source: 'demo-unavailable', confirmed: false });
      }
      if (path.length === 2 && method === 'PATCH') {
        if (revision !== '"' + leg.revision + '"') return conflict();
        // This increment supports mode editing only, never approximates advanced time fields.
        if (
          Object.entries(body).some(
            ([key, value]) =>
              /^(departure|arrival)/.test(key) && value !== null && value !== 'unknown',
          )
        )
          return unavailable();
        if (
          body.transportMode !== undefined &&
          body.transportMode !== null &&
          (typeof body.transportMode !== 'string' || !transportModes.has(body.transportMode))
        )
          return invalid();
        if (body.transportConfidence !== undefined && !certainty(body.transportConfidence))
          return invalid();
        if (body.transportMode !== undefined) leg.transportMode = body.transportMode;
        if (body.transportConfidence !== undefined)
          leg.transportConfidence = body.transportConfidence;
        leg.revision++;
        return json(leg);
      }
      return unavailable();
    }

    if (path[0] !== 'trips') return unavailable();
    if (path.length === 1 && method === 'GET') {
      return json(
        trips
          .filter((trip) => !trip.isArchived || url.searchParams.get('includeArchived') === 'true')
          .map(tripSummary),
      );
    }
    if (path.length === 1 && method === 'POST') {
      if (body.parentTripId != null) return unavailable();
      if (!name(body.title)) return invalid();
      if (trips.length >= limit) return full();
      return json(addTrip(body.title.trim()), 201);
    }
    const trip = trips.find((item) => item.id === path[1]);
    if (!trip) return missing();
    if (path.length === 2 && method === 'GET') return json(tripSummary(trip));
    if (path.length === 2 && method === 'PATCH') {
      if (revision !== '"' + trip.revision + '"') return conflict();
      if (Object.keys(body).some((key) => key !== 'title')) return unavailable();
      if (!name(body.title)) return invalid();
      trip.title = body.title.trim();
      trip.revision++;
      return json(tripSummary(trip));
    }
    const tripDays = days.filter((day) => day.tripId === trip.id);
    if (path.length === 3 && path[2] === 'combined-days' && method === 'GET') {
      return json(tripDays.map((day) => ({ ...day, tripTitle: trip.title, depth: 0 })));
    }
    if (path[2] !== 'days') return unavailable();
    if (path.length === 3 && method === 'GET') return json(tripDays);
    if (path.length === 3 && method === 'POST') {
      if (!date(body.localDate ?? null)) return invalid();
      if (days.length >= limit) return full();
      return json(addDay(trip, (body.localDate ?? null) as string | null), 201);
    }
    const day = tripDays.find((item) => item.id === path[3]);
    if (!day) return missing();
    if (path.length === 4 && method === 'PATCH') {
      if (revision !== '"' + day.revision + '"') return conflict();
      if (!date(body.localDate)) return invalid();
      day.localDate = body.localDate;
      day.revision++;
      return json(day);
    }
    if (path.length === 5 && path[4] === 'timeline' && method === 'GET') {
      return json({
        day,
        visits: visits.get(day.id)!.map(currentVisit),
        legs: currentLegs(day),
        crossDayLegs: [],
      });
    }
    if (path.length === 5 && path[4] === 'archived-visits' && method === 'GET') return json([]);
    if (path.length === 5 && path[4] === 'visits' && method === 'POST') {
      const placeId = body.placeId ?? null;
      if (placeId !== null && !places.some((place) => place.id === placeId)) return invalid();
      if ([...visits.values()].reduce((count, list) => count + list.length, 0) >= limit)
        return full();
      if (visits.get(day.id)!.length > 0 && historySize() >= legHistoryLimit) return full();
      return json(addVisit(day, placeId as string | null), 201);
    }
    if (path.length === 5 && path[4] === 'reorder' && method === 'POST') {
      const list = visits.get(day.id)!;
      const ids = body.visitIds;
      const byId = new Map(list.map((visit) => [visit.id, visit]));
      if (
        !Array.isArray(ids) ||
        ids.length !== list.length ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => typeof id !== 'string' || !byId.has(id))
      )
        return invalid();
      const next = ids.map((id) => byId.get(id)!);
      const history = legs.get(day.id)!;
      const existing = new Set(history.map((leg) => leg.fromVisitId + ':' + leg.toVisitId));
      const missingPairs = next.slice(1).filter((visit, index) => {
        return !existing.has(next[index].id + ':' + visit.id);
      });
      if (historySize() + missingPairs.length > legHistoryLimit) return full();
      for (let index = 1; index < next.length; index++) {
        const from = next[index - 1].id;
        const to = next[index].id;
        if (!existing.has(from + ':' + to)) history.push(newLeg(trip.id, from, to));
      }
      next.forEach((visit, index) => {
        if (visit.position !== index) {
          visit.position = index;
          visit.revision++;
        }
      });
      visits.set(day.id, next);
      return json({ updated: true });
    }
    if (path.length === 6 && path[4] === 'visits' && method === 'PATCH') {
      const visit = visits.get(day.id)!.find((item) => item.id === path[5]);
      if (!visit) return missing();
      if (revision !== '"' + visit.revision + '"') return conflict();
      const placeId = body.placeId;
      if (
        placeId !== null &&
        (typeof placeId !== 'string' || !places.some((place) => place.id === placeId))
      )
        return invalid();
      visit.placeId = placeId;
      visit.revision++;
      return json(currentVisit(visit));
    }
    return unavailable();
  };
}
