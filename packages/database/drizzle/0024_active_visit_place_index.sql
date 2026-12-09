-- Bounded viewport queries can begin with the existing places GiST index.
-- Index active visits by the matching place, avoiding a full visit scan per tile.
CREATE INDEX visits_active_place_idx ON visits(place_id)
WHERE is_archived = false AND place_id IS NOT NULL;
