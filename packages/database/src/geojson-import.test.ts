import { describe, expect, it } from 'vitest';
import { inspectGeoJson } from './geojson-import.js';

function feature(type: string, coordinates: unknown, name = 'Synthetic') {
  return { type: 'Feature', properties: { name }, geometry: { type, coordinates } };
}

describe('GeoJSON inspection', () => {
  it('preserves exact 2D coordinates and [0, 0] without inventing visits', () => {
    const document = {
      type: 'FeatureCollection',
      features: [
        feature('Point', [0, 0]),
        feature('MultiLineString', [
          [
            [0, 0],
            [1, 1],
          ],
          [
            [2, 2],
            [3, 3],
          ],
        ]),
      ],
    };
    const inspected = inspectGeoJson(document);
    expect(inspected.map((item) => item.kind)).toEqual(['point', 'route']);
    expect(inspected[0].geometry?.coordinates).toEqual([0, 0]);
    expect(inspected[1].geometry?.coordinates).toEqual(document.features[1].geometry.coordinates);
  });

  it('reports unsupported and malformed features instead of modifying them', () => {
    const result = inspectGeoJson({
      type: 'FeatureCollection',
      features: [
        feature('Polygon', []),
        feature('Point', [180.1, 0]),
        feature('Point', [7, 47, 500]),
        feature('LineString', [
          [0, 0],
          [0, 0],
        ]),
      ],
    });
    expect(result.map((item) => item.kind)).toEqual([
      'unsupported',
      'invalid',
      'invalid',
      'invalid',
    ]);
    expect(result.every((item) => item.geometry === null)).toBe(true);
  });

  it('rejects names that cannot be represented in PostgreSQL text', () => {
    expect(inspectGeoJson(feature('Point', [0, 0], 'Invalid\0name'))[0].kind).toBe('invalid');
  });

  it('rejects non-GeoJSON and legacy coordinate reference systems', () => {
    expect(() => inspectGeoJson({ type: 'Point', coordinates: [0, 0] })).toThrow('Feature');
    expect(() => inspectGeoJson({ ...feature('Point', [0, 0]), crs: {} })).toThrow('CRS');
  });
});
