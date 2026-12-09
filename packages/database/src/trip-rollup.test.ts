import { describe, expect, it } from 'vitest';
import { rollupTripBounds } from './trip-rollup.js';

describe('Trip period rollup', () => {
  it('preserves result order, archived boundaries and direct dates without mutating input', () => {
    const rows = [
      {
        id: 'grandchild',
        parentTripId: 'archived',
        isArchived: false,
        computedStartDate: '2026-01-01',
        computedEndDate: '2026-12-31',
      },
      {
        id: 'root',
        parentTripId: null,
        isArchived: false,
        computedStartDate: null,
        computedEndDate: null,
      },
      {
        id: 'archived',
        parentTripId: 'root',
        isArchived: true,
        computedStartDate: null,
        computedEndDate: null,
      },
      {
        id: 'active',
        parentTripId: 'root',
        isArchived: false,
        computedStartDate: '2026-03-01',
        computedEndDate: '2026-04-01',
      },
    ];
    const before = structuredClone(rows);
    const result = rollupTripBounds(rows);
    expect(rows).toEqual(before);
    expect(result.map((row) => row.id)).toEqual(rows.map((row) => row.id));
    expect(result[0].archivedByParent).toBe(true);
    expect(result[1]).toMatchObject({
      computedStartDate: '2026-03-01',
      computedEndDate: '2026-04-01',
      archivedByParent: false,
    });
    expect(result[2]).toMatchObject({
      computedStartDate: '2026-01-01',
      computedEndDate: '2026-12-31',
      archivedByParent: false,
    });
  });

  it('handles a 100,000-node chain without repeated descendant traversal', () => {
    const rows = Array.from({ length: 100000 }, (_, index) => ({
      id: String(index),
      parentTripId: index ? String(index - 1) : null,
      isArchived: false,
      computedStartDate: index === 99999 ? '2026-01-01' : null,
      computedEndDate: index === 99999 ? '2026-12-31' : null,
    })).reverse();
    const result = rollupTripBounds(rows);
    expect(result).toHaveLength(rows.length);
    expect(result.every((row) => row.computedStartDate === '2026-01-01')).toBe(true);
    expect(result.every((row) => row.computedEndDate === '2026-12-31')).toBe(true);
  });
});
