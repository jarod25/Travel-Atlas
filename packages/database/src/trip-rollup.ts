type TripBounds = {
  id: string;
  parentTripId: string | null;
  isArchived: boolean;
  computedStartDate: string | null;
  computedEndDate: string | null;
};

/** Roll up direct day bounds through active child edges in linear time. */
export function rollupTripBounds<T extends TripBounds>(rows: readonly T[]) {
  const result = rows.map((row) => ({ ...row, archivedByParent: false }));
  const byId = new Map(result.map((row) => [row.id, row]));
  const children = new Map<string, typeof result>();
  const order: typeof result = [];
  for (const row of result) {
    if (row.parentTripId === null || !byId.has(row.parentTripId)) {
      order.push(row);
      continue;
    }
    const siblings = children.get(row.parentTripId);
    if (siblings) siblings.push(row);
    else children.set(row.parentTripId, [row]);
  }
  for (let index = 0; index < order.length; index++) {
    const parent = order[index];
    for (const child of children.get(parent.id) ?? []) {
      child.archivedByParent = parent.isArchived || parent.archivedByParent;
      order.push(child);
    }
  }
  if (order.length !== result.length) throw new Error('Invalid cyclic trip hierarchy');
  for (let index = order.length - 1; index >= 0; index--) {
    const child = order[index];
    if (child.isArchived || child.parentTripId === null) continue;
    const parent = byId.get(child.parentTripId);
    if (!parent) continue;
    const start = child.computedStartDate;
    const end = child.computedEndDate;
    if (start !== null && (parent.computedStartDate === null || start < parent.computedStartDate)) {
      parent.computedStartDate = start;
    }
    if (end !== null && (parent.computedEndDate === null || end > parent.computedEndDate)) {
      parent.computedEndDate = end;
    }
  }
  return result;
}
