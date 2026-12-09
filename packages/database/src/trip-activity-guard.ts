import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

/** Acquire before row locks. Hierarchy edits take the exclusive form of this lock. */
export async function lockTripHierarchy(db: PostgresJsDatabase) {
  await db.execute(sql`SELECT pg_advisory_xact_lock_shared(20261105)`);
}

/** Must be called inside a transaction holding the hierarchy lock. */
export async function tripActivity(db: PostgresJsDatabase, id: string) {
  const [row] = await db.execute(sql`
    WITH RECURSIVE lineage AS (
      SELECT id, parent_trip_id, is_archived FROM trips WHERE id = ${id}
      UNION
      SELECT t.id, t.parent_trip_id, t.is_archived FROM trips t
      JOIN lineage l ON t.id = l.parent_trip_id
    )
    SELECT count(*)::int AS count, bool_or(is_archived) AS archived FROM lineage
  `);
  return Number(row.count) === 0 ? 'missing' : row.archived ? 'archived' : 'active';
}
