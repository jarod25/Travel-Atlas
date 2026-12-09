-- Derived world-map geometry only. Portable archives retain original route_versions.
-- Cache only when simplification actually removes vertices; otherwise use the original.
CREATE TABLE route_display_overview (
  route_version_id uuid PRIMARY KEY REFERENCES route_versions(id) ON DELETE CASCADE,
  geometry geometry(Geometry,4326) NOT NULL
);
--> statement-breakpoint
CREATE FUNCTION refresh_route_display_overview() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE simplified geometry;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ST_AsEWKB(NEW.geometry) IS NOT DISTINCT FROM ST_AsEWKB(OLD.geometry) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.geometry IS NOT NULL THEN
    simplified := ST_SimplifyPreserveTopology(NEW.geometry, 0.05);
    IF ST_NPoints(simplified) < ST_NPoints(NEW.geometry) THEN
      INSERT INTO route_display_overview (route_version_id, geometry)
      VALUES (NEW.id, simplified)
      ON CONFLICT (route_version_id) DO UPDATE SET geometry = EXCLUDED.geometry;
      RETURN NEW;
    END IF;
  END IF;
  DELETE FROM route_display_overview WHERE route_version_id = NEW.id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER route_display_overview_refresh
AFTER INSERT OR UPDATE OF geometry ON route_versions
FOR EACH ROW EXECUTE FUNCTION refresh_route_display_overview();
--> statement-breakpoint
-- Backfill existing routes once. The migration is transactional.
WITH simplified AS MATERIALIZED (
  SELECT id, ST_NPoints(geometry) AS original_points,
    ST_SimplifyPreserveTopology(geometry, 0.05) AS geometry
  FROM route_versions
  WHERE geometry IS NOT NULL
)
INSERT INTO route_display_overview (route_version_id, geometry)
SELECT id, geometry FROM simplified
WHERE ST_NPoints(geometry) < original_points;
