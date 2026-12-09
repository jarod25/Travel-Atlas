import { describe, expect, it } from 'vitest';
import { colorExpression } from './map-colors';

describe('Map color expressions', () => {
  it('uses a fixed UUID prefix mapping for exact and tile-only data', () => {
    const expression = colorExpression('trip') as unknown[];
    expect(expression.slice(0, 2)).toEqual([
      'match',
      ['slice', ['to-string', ['get', 'tripId']], 0, 1],
    ]);
    expect(expression).toHaveLength(35);
    expect(expression.filter((_, i) => i >= 2 && i < 34 && i % 2 === 0)).toEqual(
      Array.from('0123456789abcdef'),
    );
    expect(expression.at(-1)).toBe('#657889');
    expect(new Set(expression.filter((_, i) => i >= 3 && i < 34 && i % 2 === 1)).size).toBe(6);
  });

  it('retains transport styling independent of trip counts', () => {
    const expression = colorExpression('transport') as unknown[];
    expect(expression.slice(0, 2)).toEqual(['match', ['get', 'transportMode']]);
    expect(expression).toContain('train');
    expect(expression).toContain('walking');
  });
});
