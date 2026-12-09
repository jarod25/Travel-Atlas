# Timeline edit consolidation

Reorder uses a Set for permutation validation, two bulk SQL position updates
with disjoint position ranges, batched retirement/invalidation of old Legs,
batched reactivation of unambiguous historical Legs and batched creation of
new draft Legs. The day lock and transaction remain unchanged. The partial
unique index remains enabled throughout. Archive/restore of a Visit also
uses the shared bulk position update helper; archived positions are not touched.

The PostgreSQL-driver regression test reverses a synthetic 128-Visit day,
observes the SQL statements, and verifies that undo reactivates the original
127 Leg identities and confirmed transport facts. It also checks that an
archived Visit sharing a position is untouched. This tests statement count
and integrity, not end-to-end latency or maximum capacity.
