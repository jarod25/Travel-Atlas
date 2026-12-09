# Archived hierarchy mutation guards

Archiving a parent makes descendant timeline edits read-only. Direct API
operations use the same active-ancestor rule as the UI. A shared transaction
advisory lock serializes those checks against exclusive hierarchy changes.
Day locks are ordered by ID when connecting two days, matching route endpoint
locking. Same-trip connection checks also include cross-trip endpoint conflicts.
Archiving a subtree invalidates pending route proposals, retains their history,
and preserves existing intra-trip Legs. Restoring a parent re-enables editing
without silently accepting invalidated routes. Place records are shared
independently of trips and remain editable through their own revision rules.
