import Fastify from 'fastify';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { registerHeavyReadGate } from './heavy-read-gate.js';
import { registerOwnerAccess } from './owner-access.js';
import type { AccessConfig } from './owner-access.js';
import {
  ArchiveError,
  archiveLimit,
  archiveJsonChunks,
  GeoJsonError,
  ExploreBudgetError,
  inspectArchive,
  inspectGeoJson,
  validRouteTile,
} from '@travel-atlas/database';
import type { AtlasStore, GeoJsonRequest } from '@travel-atlas/database';

const uuid = { type: 'string', format: 'uuid' } as const;
const nonblank = { type: 'string', minLength: 1, maxLength: 200 } as const;
const idParams = {
  type: 'object',
  required: ['tripId'],
  properties: { tripId: uuid },
  additionalProperties: false,
} as const;
const dayParams = {
  type: 'object',
  required: ['tripId', 'dayId'],
  properties: { tripId: uuid, dayId: uuid },
  additionalProperties: false,
} as const;

import { configuredProviders, ProviderError } from './providers.js';
import type { Providers, RailProfile } from './providers.js';

export function buildApp(
  store?: AtlasStore,
  providers: Providers = configuredProviders(),
  access: AccessConfig = { mode: 'local' },
) {
  const app = Fastify({ logger: false });
  registerOwnerAccess(app, access);
  app.get('/health', async () => ({ status: 'ok' }));

  if (!store) return app;
  registerHeavyReadGate(app);

  app.get<{ Querystring: { includeArchived?: boolean } }>(
    '/api/v1/trips',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { includeArchived: { type: 'boolean' } },
        },
      },
    },
    async (request) => store.listTrips(request.query.includeArchived ?? false),
  );
  app.patch<{
    Params: { tripId: string };
    Headers: { 'if-match'?: string };
    Body: {
      title?: string;
      isArchived?: boolean;
      parentTripId?: string | null;
      manualStartDate?: string | null;
      manualEndDate?: string | null;
    };
  }>(
    '/api/v1/trips/:tripId',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: false,
          properties: {
            title: nonblank,
            isArchived: { type: 'boolean' },
            parentTripId: { anyOf: [uuid, { type: 'null' }] },
            manualStartDate: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
            manualEndDate: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
          },
        },
      },
    },
    async (request, reply) => {
      const header = request.headers['if-match'];
      if (!header) return reply.code(428).send({ error: 'If-Match is required' });
      const match = /^"([1-9][0-9]*)"$/.exec(header);
      if (!match) return reply.code(400).send({ error: 'Invalid revision' });
      const title = request.body.title?.trim();
      if (title !== undefined && !title) {
        return reply.code(400).send({ error: 'Invalid trip title' });
      }
      const result = await store.editTrip(request.params.tripId, Number(match[1]), {
        ...request.body,
        ...(title === undefined ? {} : { title }),
      });
      if (result.status === 'invalid') return reply.code(422).send({ error: result.reason });
      if (result.status === 'not_found') {
        return reply.code(404).send({ error: 'Trip not found' });
      }
      if (result.status === 'conflict') {
        return reply
          .code(412)
          .header('ETag', `"${result.currentRevision}"`)
          .send({ error: 'Trip was modified; reload before editing' });
      }
      return reply.header('ETag', `"${result.trip.revision}"`).send(result.trip);
    },
  );

  app.post<{ Body: { title: string; parentTripId?: string | null } }>(
    '/api/v1/trips',
    {
      schema: {
        body: {
          type: 'object',
          required: ['title'],
          properties: { title: nonblank, parentTripId: { anyOf: [uuid, { type: 'null' }] } },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const title = request.body.title.trim();
      if (!title) return reply.code(400).send({ error: 'Invalid title' });
      const created = await store.createTrip(title, request.body.parentTripId ?? null);
      return created
        ? reply.code(201).send(created)
        : reply.code(400).send({ error: 'Parent trip not found or archived' });
    },
  );
  app.get<{ Params: { tripId: string } }>(
    '/api/v1/trips/:tripId',
    {
      schema: { params: idParams },
    },
    async (request, reply) => {
      const trip = await store.getTrip(request.params.tripId);
      return trip ?? reply.code(404).send({ error: 'Trip not found' });
    },
  );
  app.get<{ Params: { tripId: string } }>(
    '/api/v1/trips/:tripId/days',
    {
      schema: { params: idParams },
    },
    async (request, reply) => {
      const days = await store.listDays(request.params.tripId);
      return days ?? reply.code(404).send({ error: 'Trip not found' });
    },
  );
  app.get<{ Params: { tripId: string } }>(
    '/api/v1/trips/:tripId/combined-days',
    { schema: { params: idParams } },
    async (request) => store.listCombinedDays(request.params.tripId),
  );
  app.post<{ Params: { tripId: string }; Body: { localDate: string | null } }>(
    '/api/v1/trips/:tripId/days',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          properties: {
            localDate: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const created = await store.createDay(request.params.tripId, request.body.localDate ?? null);
      return created
        ? reply.code(201).send(created)
        : reply.code(404).send({ error: 'Trip not found' });
    },
  );
  app.patch<{
    Params: { tripId: string; dayId: string };
    Headers: { 'if-match'?: string };
    Body: { localDate: string | null };
  }>(
    '/api/v1/trips/:tripId/days/:dayId',
    {
      schema: {
        params: dayParams,
        body: {
          type: 'object',
          required: ['localDate'],
          additionalProperties: false,
          properties: {
            localDate: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
          },
        },
      },
    },
    async (request, reply) => {
      const header = request.headers['if-match'];
      if (!header) return reply.code(428).send({ error: 'If-Match is required' });
      const match = /^"([1-9][0-9]*)"$/.exec(header);
      if (!match) return reply.code(400).send({ error: 'Invalid revision' });
      const result = await store.editDay(
        request.params.tripId,
        request.params.dayId,
        Number(match[1]),
        request.body.localDate,
      );
      if (result.status === 'not_found') {
        return reply.code(404).send({ error: 'Day not found' });
      }
      if (result.status === 'archived') {
        return reply.code(409).send({ error: 'Restore the Trip before editing its days' });
      }
      if (result.status === 'conflict') {
        return reply
          .code(412)
          .header('ETag', `"${result.currentRevision}"`)
          .send({ error: 'Day was modified; reload before editing' });
      }
      return reply.header('ETag', `"${result.day.revision}"`).send(result.day);
    },
  );
  app.patch<{
    Params: { tripId: string; dayId: string };
    Headers: { 'if-match'?: string };
    Body: { isArchived: boolean };
  }>(
    '/api/v1/trips/:tripId/days/:dayId/archive',
    {
      schema: {
        params: dayParams,
        body: {
          type: 'object',
          required: ['isArchived'],
          additionalProperties: false,
          properties: { isArchived: { type: 'boolean' } },
        },
      },
    },
    async (request, reply) => {
      const header = request.headers['if-match'];
      if (!header) return reply.code(428).send({ error: 'If-Match is required' });
      const match = /^"([1-9][0-9]*)"$/.exec(header);
      if (!match) return reply.code(400).send({ error: 'Invalid revision' });
      const result = await store.archiveDay(
        request.params.tripId,
        request.params.dayId,
        Number(match[1]),
        request.body.isArchived,
      );
      if (result.status === 'not_found') {
        return reply.code(404).send({ error: 'Day not found' });
      }
      if (result.status === 'archived') {
        return reply.code(409).send({ error: 'Restore the Trip before editing its days' });
      }
      if (result.status === 'conflict') {
        return reply
          .code(412)
          .header('ETag', `"${result.currentRevision}"`)
          .send({ error: 'Day was modified; reload before editing' });
      }
      return reply.header('ETag', `"${result.day.revision}"`).send(result.day);
    },
  );
  app.get<{ Params: { tripId: string; dayId: string } }>(
    '/api/v1/trips/:tripId/days/:dayId/timeline',
    { schema: { params: dayParams } },
    async (request, reply) => {
      const result = await store.getTimeline(request.params.tripId, request.params.dayId);
      return result ?? reply.code(404).send({ error: 'Day not found' });
    },
  );
  app.get<{ Querystring: { q?: string } }>(
    '/api/v1/places',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            q: { type: 'string', maxLength: 100 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request) => store.listPlaces(request.query.q ?? ''),
  );
  app.post<{ Body: { name: string } }>(
    '/api/v1/places',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: { name: nonblank },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const name = request.body.name.trim();
      if (!name) return reply.code(400).send({ error: 'Invalid name' });
      return reply.code(201).send(await store.createPlace(name));
    },
  );
  app.patch<{
    Params: { placeId: string };
    Headers: { 'if-match'?: string };
    Body: {
      coordinates: [number, number] | null;
      confidence: 'confirmed' | 'estimated' | 'unknown';
    };
  }>(
    '/api/v1/places/:placeId',
    {
      schema: {
        params: {
          type: 'object',
          required: ['placeId'],
          properties: { placeId: uuid },
          additionalProperties: false,
        },
        body: {
          type: 'object',
          required: ['coordinates', 'confidence'],
          additionalProperties: false,
          properties: {
            coordinates: {
              anyOf: [
                {
                  type: 'array',
                  minItems: 2,
                  maxItems: 2,
                  items: { type: 'number', minimum: -180, maximum: 180 },
                },
                { type: 'null' },
              ],
            },
            confidence: { type: 'string', enum: ['confirmed', 'estimated', 'unknown'] },
          },
        },
      },
    },
    async (request, reply) => {
      if (
        request.body.coordinates !== null &&
        (request.body.coordinates[1] < -90 || request.body.coordinates[1] > 90)
      ) {
        return reply.code(400).send({ error: 'Latitude must be between -90 and 90' });
      }
      if (request.body.coordinates === null && request.body.confidence !== 'unknown') {
        return reply.code(400).send({ error: 'Missing coordinates must be Unknown' });
      }
      const header = request.headers['if-match'];
      if (!header) return reply.code(428).send({ error: 'If-Match is required' });
      const match = /^"([1-9][0-9]*)"$/.exec(header);
      if (!match) return reply.code(400).send({ error: 'Invalid Place revision' });
      const result = await store.updatePlace(
        request.params.placeId,
        Number(match[1]),
        request.body.coordinates,
        request.body.confidence,
      );
      if (result.status === 'not_found') {
        return reply.code(404).send({ error: 'Place not found' });
      }
      if (result.status === 'conflict') {
        return reply
          .code(412)
          .header('ETag', `"${result.currentRevision}"`)
          .send({ error: 'Place was modified; reload before editing' });
      }
      return reply.header('ETag', `"${result.place.revision}"`).send(result.place);
    },
  );
  app.patch<{
    Params: { tripId: string; dayId: string; visitId: string };
    Headers: { 'if-match'?: string };
    Body: { placeId: string | null };
  }>(
    '/api/v1/trips/:tripId/days/:dayId/visits/:visitId',
    {
      schema: {
        params: {
          type: 'object',
          required: ['tripId', 'dayId', 'visitId'],
          additionalProperties: false,
          properties: { tripId: uuid, dayId: uuid, visitId: uuid },
        },
        body: {
          type: 'object',
          required: ['placeId'],
          additionalProperties: false,
          properties: { placeId: { anyOf: [uuid, { type: 'null' }] } },
        },
      },
    },
    async (request, reply) => {
      const header = request.headers['if-match'];
      if (!header) return reply.code(428).send({ error: 'If-Match is required' });
      const match = /^"([1-9][0-9]*)"$/.exec(header);
      if (!match) return reply.code(400).send({ error: 'Invalid Visit revision' });
      const result = await store.editVisitPlace(
        request.params.tripId,
        request.params.dayId,
        request.params.visitId,
        Number(match[1]),
        request.body.placeId,
      );
      if (result.status === 'not_found' || result.status === 'place_not_found') {
        return reply.code(404).send({ error: 'Visit, day or Place not found' });
      }
      if (result.status === 'archived') {
        return reply.code(409).send({ error: 'Restore the trip and day before editing Visits' });
      }
      if (result.status === 'conflict') {
        return reply
          .code(412)
          .header('ETag', `"${result.currentRevision}"`)
          .send({ error: 'Visit was modified; reload before editing' });
      }
      return reply.header('ETag', `"${result.visit.revision}"`).send(result.visit);
    },
  );

  app.post<{ Params: { tripId: string; dayId: string }; Body: { placeId?: string | null } }>(
    '/api/v1/trips/:tripId/days/:dayId/visits',
    {
      schema: {
        params: dayParams,
        body: {
          type: 'object',
          properties: {
            placeId: { anyOf: [uuid, { type: 'null' }] },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      try {
        return reply
          .code(201)
          .send(
            await store.addVisit(
              request.params.tripId,
              request.params.dayId,
              request.body.placeId ?? null,
            ),
          );
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'Trip day is archived' || error.message === 'Trip is archived')
        ) {
          return reply.code(409).send({ error: error.message });
        }
        if (error instanceof Error && error.message.includes('Trip day not found')) {
          return reply.code(404).send({ error: 'Day not found' });
        }
        throw error;
      }
    },
  );
  app.post<{ Params: { tripId: string; dayId: string }; Body: { visitIds: string[] } }>(
    '/api/v1/trips/:tripId/days/:dayId/reorder',
    {
      schema: {
        params: dayParams,
        body: {
          type: 'object',
          required: ['visitIds'],
          properties: { visitIds: { type: 'array', items: uuid, uniqueItems: true } },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      try {
        return await store.reorderVisits(
          request.params.tripId,
          request.params.dayId,
          request.body.visitIds,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'Trip day is archived' || error.message === 'Trip is archived')
        ) {
          return reply.code(409).send({ error: error.message });
        }
        if (error instanceof Error && error.message.includes('exact permutation')) {
          return reply.code(409).send({ error: error.message });
        }
        throw error;
      }
    },
  );
  app.delete<{ Params: { tripId: string; dayId: string; visitId: string } }>(
    '/api/v1/trips/:tripId/days/:dayId/visits/:visitId',
    {
      schema: {
        params: {
          type: 'object',
          required: ['tripId', 'dayId', 'visitId'],
          properties: { tripId: uuid, dayId: uuid, visitId: uuid },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      try {
        return await store.archiveVisit(
          request.params.tripId,
          request.params.dayId,
          request.params.visitId,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'Trip day is archived' || error.message === 'Trip is archived')
        ) {
          return reply.code(409).send({ error: error.message });
        }
        if (error instanceof Error && error.message.includes('not found')) {
          return reply.code(404).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.get<{ Params: { tripId: string; dayId: string } }>(
    '/api/v1/trips/:tripId/days/:dayId/archived-visits',
    { schema: { params: dayParams } },
    async (request) => store.listArchivedVisits(request.params.tripId, request.params.dayId),
  );
  app.post<{ Params: { tripId: string; dayId: string; visitId: string } }>(
    '/api/v1/trips/:tripId/days/:dayId/visits/:visitId/restore',
    {
      schema: {
        params: {
          type: 'object',
          required: ['tripId', 'dayId', 'visitId'],
          properties: { tripId: uuid, dayId: uuid, visitId: uuid },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      try {
        return await store.restoreVisit(
          request.params.tripId,
          request.params.dayId,
          request.params.visitId,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'Trip day is archived' ||
            error.message === 'Trip is archived' ||
            error.message.includes('cross-day Leg'))
        ) {
          return reply.code(409).send({ error: error.message });
        }
        if (error instanceof Error && error.message.includes('not found')) {
          return reply.code(404).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.get<{ Params: { legId: string } }>(
    '/api/v1/legs/:legId/time-zone-suggestions',
    {
      schema: {
        params: {
          type: 'object',
          required: ['legId'],
          properties: { legId: uuid },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const positions = await store.getLegEndpointCoordinates(request.params.legId);
      if (!positions) return reply.code(404).send({ error: 'Current Leg not found' });
      // Load the geographic timezone dataset only when recorded coordinates need it.
      const findTimeZones = positions.from || positions.to ? (await import('geo-tz')).find : null;
      const suggest = (point: [number, number] | null) =>
        point && findTimeZones ? findTimeZones(point[1], point[0]) : [];
      return {
        departure: suggest(positions.from),
        arrival: suggest(positions.to),
        source: 'recorded-place-coordinates',
        confirmed: false,
      };
    },
  );
  app.patch<{
    Params: { legId: string };
    Body: {
      transportMode?:
        | 'walking'
        | 'hiking'
        | 'cycling'
        | 'train'
        | 'metro'
        | 'tram'
        | 'car'
        | 'bus'
        | 'taxi'
        | 'plane'
        | 'boat'
        | 'ferry'
        | null;
      movementConfidence?: 'confirmed' | 'estimated' | 'unknown';
      transportConfidence?: 'confirmed' | 'estimated' | 'unknown';
      departureLocalDate?: string | null;
      departureLocalTime?: string | null;
      departureTimeZone?: string | null;
      departureTimePrecision?: 'exact' | 'approximate' | 'range' | 'unknown';
      departureRangeStart?: string | null;
      departureRangeEnd?: string | null;
      departureTimeConfidence?: 'confirmed' | 'estimated' | 'unknown';
      arrivalLocalDate?: string | null;
      arrivalLocalTime?: string | null;
      arrivalTimeZone?: string | null;
      arrivalTimePrecision?: 'exact' | 'approximate' | 'range' | 'unknown';
      arrivalRangeStart?: string | null;
      arrivalRangeEnd?: string | null;
      arrivalTimeConfidence?: 'confirmed' | 'estimated' | 'unknown';
    };
    Headers: { 'if-match'?: string };
  }>(
    '/api/v1/legs/:legId',
    {
      schema: {
        params: {
          type: 'object',
          required: ['legId'],
          properties: { legId: uuid },
          additionalProperties: false,
        },
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: false,
          properties: {
            transportMode: {
              anyOf: [
                {
                  type: 'string',
                  enum: [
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
                  ],
                },
                { type: 'null' },
              ],
            },
            movementConfidence: { type: 'string', enum: ['confirmed', 'estimated', 'unknown'] },
            transportConfidence: { type: 'string', enum: ['confirmed', 'estimated', 'unknown'] },
            departureLocalDate: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
            departureLocalTime: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            departureTimeZone: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
            departureTimePrecision: {
              type: 'string',
              enum: ['exact', 'approximate', 'range', 'unknown'],
            },
            departureRangeStart: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            departureRangeEnd: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            departureTimeConfidence: {
              type: 'string',
              enum: ['confirmed', 'estimated', 'unknown'],
            },
            arrivalLocalDate: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
            arrivalLocalTime: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            arrivalTimeZone: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
            arrivalTimePrecision: {
              type: 'string',
              enum: ['exact', 'approximate', 'range', 'unknown'],
            },
            arrivalRangeStart: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            arrivalRangeEnd: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            arrivalTimeConfidence: { type: 'string', enum: ['confirmed', 'estimated', 'unknown'] },
          },
        },
      },
    },
    async (request, reply) => {
      const header = request.headers['if-match'];
      if (!header) return reply.code(428).send({ error: 'If-Match is required' });
      const match = /^"([1-9][0-9]*)"$/.exec(header);
      if (!match) return reply.code(400).send({ error: 'Invalid If-Match revision' });
      // Fastify's AJV coercion may turn JSON null into an empty string when
      // validating a nullable string. Store unknown calendar values as SQL NULL,
      // never as an invalid empty PostgreSQL DATE/TIME.
      const changes = { ...request.body };
      for (const field of [
        'departureLocalDate',
        'departureLocalTime',
        'arrivalLocalDate',
        'arrivalLocalTime',
        'departureRangeStart',
        'departureRangeEnd',
        'arrivalRangeStart',
        'arrivalRangeEnd',
        'departureTimeZone',
        'arrivalTimeZone',
      ] as const) {
        if (changes[field] === '') changes[field] = null;
      }
      const validZone = (zone: string): boolean => {
        if (!/^(?:[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)+|UTC)$/.test(zone)) return false;
        try {
          new Intl.DateTimeFormat('en', { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      };
      for (const zone of [changes.departureTimeZone, changes.arrivalTimeZone]) {
        if (zone != null && !validZone(zone)) {
          return reply.code(400).send({ error: 'Invalid IANA time zone' });
        }
      }
      const localTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;
      for (const key of ['departure', 'arrival'] as const) {
        const precision = changes[`${key}TimePrecision`];
        const start = changes[`${key}RangeStart`];
        const end = changes[`${key}RangeEnd`];
        if (start !== undefined || end !== undefined || precision === 'range') {
          if (precision === 'range') {
            if (
              !start ||
              !end ||
              !localTimestamp.test(start) ||
              !localTimestamp.test(end) ||
              start > end
            ) {
              return reply.code(400).send({ error: 'Invalid local time range' });
            }
          } else if (start != null || end != null) {
            return reply.code(400).send({ error: 'Time range must have range precision' });
          }
        }
      }
      const result = await store.updateLeg(request.params.legId, Number(match[1]), changes);
      if (result.status === 'invalid_times') {
        return reply.code(400).send({ error: 'Invalid time precision or local range' });
      }
      if (result.status === 'not_found') return reply.code(404).send({ error: 'Leg not found' });
      if (result.status === 'conflict') {
        return reply
          .code(412)
          .header('ETag', `"${result.currentRevision}"`)
          .send({ error: 'Leg was modified; reload before editing' });
      }
      return reply.header('ETag', `"${result.leg.revision}"`).send(result.leg);
    },
  );
  app.post<{
    Params: { tripId: string };
    Body: { fromDayId: string; toDayId: string };
  }>(
    '/api/v1/trips/:tripId/connect-days',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['fromDayId', 'toDayId'],
          properties: { fromDayId: uuid, toDayId: uuid },
        },
      },
    },
    async (request, reply) => {
      const result = await store.connectDays(
        request.params.tripId,
        request.body.fromDayId,
        request.body.toDayId,
      );
      if (result.status === 'not_found') {
        return reply.code(404).send({ error: 'Day not found in this trip' });
      }
      if (result.status === 'invalid') {
        return reply.code(409).send({ error: result.reason });
      }
      return reply.code(result.created ? 201 : 200).send(result);
    },
  );
  app.post<{
    Params: { tripId: string };
    Body: { fromDayId: string; toDayId: string; legId: string };
    Headers: { 'if-match'?: string };
  }>(
    '/api/v1/trips/:tripId/disconnect-days',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['fromDayId', 'toDayId', 'legId'],
          properties: { fromDayId: uuid, toDayId: uuid, legId: uuid },
        },
      },
    },
    async (request, reply) => {
      const header = request.headers['if-match'];
      if (!header) return reply.code(428).send({ error: 'If-Match is required' });
      const match = /^"([1-9][0-9]*)"$/.exec(header);
      if (!match) return reply.code(400).send({ error: 'Invalid If-Match revision' });
      const result = await store.disconnectDays(
        request.params.tripId,
        request.body.fromDayId,
        request.body.toDayId,
        request.body.legId,
        Number(match[1]),
      );
      if (result.status === 'not_found') return reply.code(404).send({ error: 'Day not found' });
      if (result.status === 'invalid') return reply.code(409).send({ error: result.reason });
      if (result.status === 'conflict') {
        return reply
          .code(412)
          .header('ETag', `"${result.currentRevision}"`)
          .send({ error: 'Leg was modified; reload before disconnecting' });
      }
      return reply.header('ETag', `"${result.leg.revision}"`).send(result);
    },
  );
  app.post<{
    Params: { tripId: string };
    Body: { fromDayId: string; toTripId: string; toDayId: string };
  }>(
    '/api/v1/trips/:tripId/connect-trip',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['fromDayId', 'toTripId', 'toDayId'],
          additionalProperties: false,
          properties: { fromDayId: uuid, toTripId: uuid, toDayId: uuid },
        },
      },
    },
    async (request, reply) => {
      const result = await store.connectTrips(
        request.params.tripId,
        request.body.fromDayId,
        request.body.toTripId,
        request.body.toDayId,
      );
      if (result.status === 'not_found') return reply.code(404).send({ error: 'Day not found' });
      if (result.status === 'invalid') return reply.code(409).send({ error: result.reason });
      if (result.status !== 'connected')
        return reply.code(409).send({ error: 'Unexpected connection status' });
      return reply.code(result.created ? 201 : 200).send(result);
    },
  );
  app.post<{
    Params: { legId: string };
    Headers: { 'if-match'?: string };
  }>(
    '/api/v1/legs/:legId/disconnect-trip',
    {
      schema: {
        params: {
          type: 'object',
          required: ['legId'],
          properties: { legId: uuid },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const match = /^"([1-9][0-9]*)"$/.exec(request.headers['if-match'] ?? '');
      if (!request.headers['if-match'])
        return reply.code(428).send({ error: 'If-Match is required' });
      if (!match) return reply.code(400).send({ error: 'Invalid revision' });
      const result = await store.disconnectTrips(request.params.legId, Number(match[1]));
      if (result.status === 'not_found') return reply.code(404).send({ error: 'Leg not found' });
      if (result.status === 'invalid') return reply.code(409).send({ error: result.reason });
      if (result.status === 'conflict')
        return reply
          .code(412)
          .header('ETag', `"${result.currentRevision}"`)
          .send({ error: 'Leg changed; reload' });
      if (result.status !== 'disconnected')
        return reply.code(409).send({ error: 'Unexpected disconnection status' });
      return reply.header('ETag', `"${result.leg.revision}"`).send(result);
    },
  );
  const legParams = {
    type: 'object',
    required: ['legId'],
    properties: { legId: uuid },
  } as const;
  app.get<{ Params: { legId: string }; Querystring: { summary?: boolean } }>(
    '/api/v1/legs/:legId/routes',
    {
      schema: {
        params: legParams,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { summary: { type: 'boolean' } },
        },
      },
    },
    async (request, reply) => {
      const result = await store.listRoutes(request.params.legId, request.query.summary ?? false);
      return result ?? reply.code(404).send({ error: 'Leg not found' });
    },
  );
  app.patch<{
    Params: { legId: string };
    Headers: { 'if-match'?: string };
    Body: { versionId: string };
  }>(
    '/api/v1/legs/:legId/selected-route',
    {
      schema: {
        params: legParams,
        body: {
          type: 'object',
          required: ['versionId'],
          additionalProperties: false,
          properties: { versionId: uuid },
        },
      },
    },
    async (request, reply) => {
      const header = request.headers['if-match'];
      if (!header) return reply.code(428).send({ error: 'If-Match is required' });
      const match = /^"([1-9][0-9]*)"$/.exec(header);
      if (!match || !Number.isSafeInteger(Number(match[1]))) {
        return reply.code(400).send({ error: 'Invalid revision' });
      }
      const result = await store.selectRouteVersion(
        request.params.legId,
        request.body.versionId,
        Number(match[1]),
      );
      if (result.status === 'missing') return reply.code(404).send({ error: 'Route not found' });
      if (result.status === 'conflict') {
        return reply
          .code(412)
          .header('ETag', '"' + result.currentRevision + '"')
          .send({ error: 'Leg was modified; reload before selecting a route' });
      }
      if (result.status !== 'ok') {
        return reply.code(409).send({ error: 'Route does not match the current saved endpoints' });
      }
      return reply.header('ETag', '"' + result.revision + '"').send(result);
    },
  );
  app.post<{
    Params: { legId: string };
    Body: { railProfile?: RailProfile; waypoints?: [number, number][] };
  }>(
    '/api/v1/legs/:legId/route-proposals',
    {
      schema: {
        params: legParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            railProfile: { type: 'string', enum: ['non_tgv', 'tgv_all'] },
            waypoints: {
              type: 'array',
              maxItems: 12,
              items: {
                type: 'array',
                minItems: 2,
                maxItems: 2,
                items: { type: 'number' },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const input = await store.routeInput(request.params.legId);
      if (!input) {
        return reply
          .code(422)
          .send({ error: 'Save a transport and both endpoint coordinates first' });
      }
      try {
        const candidate = await providers.route(
          input,
          request.body.railProfile,
          request.body.waypoints,
        );
        const result = await store.saveCandidate(input, candidate);
        if (result.status !== 'ok') {
          return reply.code(409).send({ error: 'Route inputs changed during calculation; retry' });
        }
        return reply.send(result);
      } catch (error) {
        if (error instanceof ProviderError) {
          return reply.code(error.status).send({ error: error.message });
        }
        throw error;
      }
    },
  );
  app.post<{
    Params: { legId: string; proposalId: string };
    Body: { action: 'accept' | 'reject' };
  }>(
    '/api/v1/legs/:legId/route-proposals/:proposalId/review',
    {
      schema: {
        params: {
          type: 'object',
          required: ['legId', 'proposalId'],
          properties: { legId: uuid, proposalId: uuid },
        },
        body: {
          type: 'object',
          required: ['action'],
          additionalProperties: false,
          properties: { action: { type: 'string', enum: ['accept', 'reject'] } },
        },
      },
    },
    async (request, reply) => {
      const result = await store.reviewCandidate(
        request.params.legId,
        request.params.proposalId,
        request.body.action,
      );
      if (result.status === 'missing') return reply.code(404).send({ error: 'Proposal not found' });
      if (result.status === 'stale') {
        return reply.code(409).send({ error: 'Proposal is no longer current; reload' });
      }
      return result;
    },
  );
  app.get<{ Querystring: { q: string } }>(
    '/api/v1/providers/geocode',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['q'],
          properties: { q: { type: 'string', minLength: 3, maxLength: 200 } },
        },
      },
    },
    async (request, reply) => {
      const query = request.query.q.trim();
      if (query.length < 3) return reply.code(400).send({ error: 'Enter at least 3 characters' });
      try {
        return await providers.search(query);
      } catch (error) {
        if (error instanceof ProviderError) {
          return reply.code(error.status).send({ error: error.message });
        }
        throw error;
      }
    },
  );
  app.post<{ Body: { name: string; coordinates: [number, number]; externalId?: string } }>(
    '/api/v1/places/geocoded',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'coordinates'],
          additionalProperties: false,
          properties: {
            name: nonblank,
            coordinates: {
              type: 'array',
              minItems: 2,
              maxItems: 2,
              items: { type: 'number' },
            },
            externalId: { type: 'string', pattern: '^[NWR]:[0-9]+$', maxLength: 30 },
          },
        },
      },
    },
    async (request, reply) => {
      const name = request.body.name.trim();
      const [lon, lat] = request.body.coordinates;
      if (!name || Math.abs(lon) > 180 || Math.abs(lat) > 90) {
        return reply.code(400).send({ error: 'Invalid place coordinates or name' });
      }
      if (!store.createGeocodedPlace) return reply.code(503).send({ error: 'Not available' });
      const place = await store.createGeocodedPlace(name, [lon, lat], request.body.externalId);
      return reply.code(201).send(place);
    },
  );
  app.get('/api/v1/archives/native', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      const archive = await store.exportArchive();
      const stream = Readable.from(archiveJsonChunks(archive.manifest, archive.tables), {
        objectMode: false,
        highWaterMark: 64 * 1024,
      });
      const completion = finished(stream, { cleanup: true });
      reply
        .header('Content-Disposition', 'attachment; filename="travel-atlas.atlas-backup.json"')
        .type('application/json')
        .send(stream);
      try {
        await completion;
      } catch {
        // Fastify handles stream errors and closes the partial response.
      }
      return reply;
    } catch (error) {
      if (error instanceof ArchiveError) {
        return reply.code(422).send({ error: error.message });
      }
      throw error;
    }
  });
  app.post<{ Body: unknown }>(
    '/api/v1/archives/verify',
    { bodyLimit: archiveLimit },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      try {
        return inspectArchive(request.body);
      } catch (error) {
        if (error instanceof ArchiveError) {
          return reply.code(422).send({ error: error.message });
        }
        throw error;
      }
    },
  );
  // There is intentionally no HTTP restore route for the active database.
  const importBody = {
    type: 'object',
    additionalProperties: false,
    required: ['sourceName', 'document', 'pointIndexes'],
    properties: {
      sourceName: nonblank,
      document: {},
      pointIndexes: {
        type: 'array',
        maxItems: 250,
        items: { type: 'integer', minimum: 0, maximum: 249 },
      },
      lineIndex: { type: 'integer', minimum: 0, maximum: 249 },
      legId: uuid,
      legRevision: { type: 'integer', minimum: 1 },
      allowDistinct: { type: 'boolean' },
    },
  } as const;
  const importLimit = 3 * 1024 * 1024;
  app.post<{ Body: { document: unknown } }>(
    '/api/v1/geojson/inspect',
    {
      bodyLimit: importLimit,
      schema: {
        body: {
          type: 'object',
          required: ['document'],
          additionalProperties: false,
          properties: { document: {} },
        },
      },
    },
    async (request, reply) => {
      try {
        return inspectGeoJson(request.body.document);
      } catch (error) {
        if (error instanceof GeoJsonError) {
          return reply.code(error.status).send({ error: error.message });
        }
        throw error;
      }
    },
  );
  app.post<{ Body: GeoJsonRequest }>(
    '/api/v1/geojson/analyze',
    { bodyLimit: importLimit, schema: { body: importBody } },
    async (request, reply) => {
      try {
        return await store.analyzeGeoJson(request.body);
      } catch (error) {
        if (error instanceof GeoJsonError) {
          return reply.code(error.status).send({ error: error.message });
        }
        throw error;
      }
    },
  );
  app.post<{ Body: GeoJsonRequest & { reviewToken: string } }>(
    '/api/v1/geojson/confirm',
    {
      bodyLimit: importLimit,
      schema: {
        body: {
          ...importBody,
          required: [...importBody.required, 'reviewToken'],
          properties: {
            ...importBody.properties,
            reviewToken: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const { reviewToken, ...input } = request.body;
        return await store.confirmGeoJson(input, reviewToken);
      } catch (error) {
        if (error instanceof GeoJsonError) {
          return reply.code(error.status).send({ error: error.message });
        }
        throw error;
      }
    },
  );
  app.get<{
    Querystring: {
      tripId?: string;
      overview?: boolean;
      cell?: string;
      fromDate?: string;
      toDate?: string;
      transportMode?: string;
      confidence?: string;
    };
  }>(
    '/api/v1/explore/geojson',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tripId: uuid,
            overview: { type: 'boolean' },
            cell: { type: 'string', pattern: '^[0-2]:[0-9]{1,5}:[0-9]{1,5}$' },
            fromDate: { type: 'string', format: 'date' },
            toDate: { type: 'string', format: 'date' },
            transportMode: { type: 'string', maxLength: 32 },
            confidence: { type: 'string', enum: ['confirmed', 'estimated', 'unknown'] },
          },
        },
      },
    },
    async (request, reply) => {
      const { tripId, overview, cell, fromDate, toDate, transportMode, confidence } = request.query;
      if (!overview) {
        try {
          return await store.getExplore(tripId);
        } catch (error) {
          if (error instanceof ExploreBudgetError) {
            return reply.code(413).send({ error: error.message });
          }
          throw error;
        }
      }
      let region;
      if (cell) {
        const [level, x, y] = cell.split(':').map(Number);
        const scale = 0.2 * 10 ** level;
        if (x >= 360 * scale || y >= 180 * scale) {
          return reply.code(400).send({ error: 'Invalid overview cell' });
        }
        region = { level, x, y };
      }
      return store.getExplore(tripId, {
        fromDate,
        toDate,
        transportMode,
        confidence,
        cell: region,
      });
    },
  );
  app.get<{
    Querystring: {
      tripId?: string;
      fromDate?: string;
      toDate?: string;
      transportMode?: string;
      confidence?: string;
    };
  }>(
    '/api/v1/explore/export.geojson',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tripId: uuid,
            fromDate: { type: 'string', format: 'date' },
            toDate: { type: 'string', format: 'date' },
            transportMode: { type: 'string', maxLength: 32 },
            confidence: { type: 'string', enum: ['confirmed', 'estimated', 'unknown'] },
          },
        },
      },
    },
    async (request, reply) => {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);
      const stream = Readable.from(store.streamExploreExport(request.query, signal), {
        objectMode: false,
        highWaterMark: 64 * 1024,
        signal,
      });
      const abort = () => {
        if (!reply.raw.writableFinished) controller.abort();
      };
      reply.raw.once('close', abort);
      const completion = finished(stream, { cleanup: true });
      reply
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', 'attachment; filename="travel-atlas-visible.geojson"')
        .type('application/geo+json')
        .send(stream);
      try {
        // Keep the heavy read slot until cursor cleanup completes, even on disconnect.
        await completion;
      } catch {
        // Fastify owns stream error handling (including partial HTTP responses).
      } finally {
        reply.raw.off('close', abort);
      }
      return reply;
    },
  );
  // Vector route tiles are display-only; retain the existing exact GeoJSON API.
  app.get<{
    Params: { z: number; x: number; y: number };
    Querystring: {
      tripId?: string;
      fromDate?: string;
      toDate?: string;
      transportMode?: string;
      confidence?: string;
      includeVisits?: boolean;
    };
  }>(
    '/api/v1/explore/routes/tiles/:z/:x/:y',
    {
      schema: {
        params: {
          type: 'object',
          required: ['z', 'x', 'y'],
          properties: {
            z: { type: 'integer', minimum: 5, maximum: 18 },
            x: { type: 'integer', minimum: 0 },
            y: { type: 'integer', minimum: 0 },
          },
          additionalProperties: false,
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tripId: uuid,
            includeVisits: { type: 'boolean' },
            fromDate: { type: 'string', format: 'date' },
            toDate: { type: 'string', format: 'date' },
            transportMode: { type: 'string', maxLength: 32 },
            confidence: { type: 'string', enum: ['confirmed', 'estimated', 'unknown'] },
          },
        },
      },
    },
    async (request, reply) => {
      const { z, x, y } = request.params;
      if (!validRouteTile(z, x, y)) {
        return reply.code(400).send({ error: 'Invalid route tile' });
      }
      reply.header('Cache-Control', 'private, no-store');
      const tile = await store.getRouteTile({ ...request.query, z, x, y });
      if (tile.status === 'too_large') {
        return reply.code(413).send({ error: 'Route tile too dense; zoom in or select a trip' });
      }
      return reply.type('application/vnd.mapbox-vector-tile').send(tile.data);
    },
  );
  return app;
}
