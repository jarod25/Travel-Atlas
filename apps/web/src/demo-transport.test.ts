import { describe, expect, it, vi } from 'vitest';
import { createAtlasApi } from './api';
import { createDemoTransport } from './demo-transport';

describe('temporary browser demo', () => {
  it('edits an isolated timeline without contacting the network', async () => {
    const globalFetch = vi.spyOn(globalThis, 'fetch');
    try {
      const demo = createAtlasApi(createDemoTransport());
      const second = createAtlasApi(createDemoTransport());
      const initial = await demo.trips();
      expect(initial).toHaveLength(1);
      const trip = await demo.addTrip('Temporary edit');
      const day = await demo.addDay(trip.id, null);
      const place = await demo.addPlace('Temporary location');
      await demo.updatePlace(place.id, place.revision, [1, 2], 'estimated');
      await demo.addVisit(trip.id, day.id, place.id);
      await demo.addVisit(trip.id, day.id, null);
      const timeline = await demo.timeline(trip.id, day.id);
      expect(timeline.visits).toHaveLength(2);
      expect(timeline.legs).toHaveLength(1);
      expect(timeline.legs[0].geometryConfidence).toBe('unknown');
      expect((await demo.explore(trip.id)).features).toHaveLength(1);
      expect(await second.trips()).toHaveLength(1);
      expect(await createAtlasApi(createDemoTransport()).trips()).toHaveLength(1);
      await expect(second.trip(trip.id)).rejects.toMatchObject({ status: 404 });
      await expect(demo.exportArchive()).rejects.toMatchObject({ status: 403 });
      await expect(demo.calculateRoute(timeline.legs[0].id, 'tgv_all')).rejects.toMatchObject({
        status: 403,
      });
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      globalFetch.mockRestore();
    }
  });

  it('refuses arbitrary URLs, unimplemented writes and stale revisions', async () => {
    const transport = createDemoTransport();
    const demo = createAtlasApi(transport);
    expect((await transport('https://private.example.test/api/v1/trips')).status).toBe(403);
    const trip = (await demo.trips())[0];
    await expect(
      demo.updateTrip(trip.id, trip.revision + 1, { title: 'New' }),
    ).rejects.toMatchObject({ status: 412 });
    await expect(demo.addTrip('Child', trip.id)).rejects.toMatchObject({ status: 403 });
    expect((await demo.trips())[0].title).toBe(trip.title);
  });
});

it('reorders Visits without transferring travel certainty to a different directed Leg', async () => {
  const demo = createAtlasApi(createDemoTransport());
  const [trip] = await demo.trips();
  const [day] = await demo.days(trip.id);
  const initial = await demo.timeline(trip.id, day.id);
  const [first, second] = initial.visits;
  const [recorded] = initial.legs;
  await demo.updateLeg(recorded.id, recorded.revision, {
    transportMode: 'train',
    transportConfidence: 'confirmed',
  });
  await expect(demo.reorder(trip.id, day.id, [first.id, first.id])).rejects.toMatchObject({
    status: 400,
  });
  await demo.reorder(trip.id, day.id, [second.id, first.id]);
  const reversed = await demo.timeline(trip.id, day.id);
  expect(reversed.legs[0]).toMatchObject({
    fromVisitId: second.id,
    toVisitId: first.id,
    transportMode: null,
    transportConfidence: 'unknown',
  });
  await demo.reorder(trip.id, day.id, [first.id, second.id]);
  const restored = await demo.timeline(trip.id, day.id);
  expect(restored.legs[0]).toMatchObject({
    id: recorded.id,
    transportMode: 'train',
    transportConfidence: 'confirmed',
    geometryConfidence: 'unknown',
  });
  const changed = await demo.editVisitPlace(
    trip.id,
    day.id,
    first.id,
    restored.visits[0].revision,
    null,
  );
  expect(changed.placeId).toBeNull();
  expect((await demo.explore(trip.id)).features).toHaveLength(1);
  await expect(demo.addDay(trip.id, '2026-02-30')).rejects.toMatchObject({ status: 400 });
});
