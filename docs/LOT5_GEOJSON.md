# Lot 5 — GeoJSON exchange

Explore exports the currently displayed, persisted FeatureCollection (active
Visits and selected route geometries, respecting current filters). This is a
geographic exchange file, not a native backup. It excludes records without
geometry and all unselected history.

The GeoJSON wizard uses Select → Analyze → Review → Confirm. File inspection
and database analysis are read-only. The import accepts Feature and
FeatureCollection documents with 2D RFC 7946 longitude/latitude Point,
LineString and MultiLineString geometries. Invalid or unsupported features are
listed and skipped explicitly. The limits are 2 MiB, 250 features and 100,000
coordinates; legacy CRS and 3D positions are not silently converted.

- Points create reusable Places with Unknown coordinate certainty, not Visits.
  Exact name and coordinate duplicates are skipped. Shared names or coordinates
  are conflicts until the user explicitly permits a distinct Place.
- Open a Leg in Trip Editor to map one line from a file to that Leg. Save the
  transport and both endpoint coordinates first. The review shows the target
  coordinates and imported geometry. No endpoint, transport, time or movement
  is inferred from the file. Other lines remain unselected and can be imported
  individually. The original geometry is not snapped or rewritten.
- The selected route version is created with Unknown certainty and source
  evidence (filename, canonical JSON digest, feature index and endpoint
  snapshot). A line identical to an existing version for this Leg is skipped
  without changing selection. Imported versions can be reselected when their
  recorded inputs still match. Previous versions are retained.
- The confirmation recomputes the entire review inside a transaction after
  acquiring locks. A changed plan or Leg revision requires re-analysis; a
  failure rolls back all changes. The review hash is a stale-state guard, not
  an authentication mechanism. Source filenames are metadata, never file paths.

Arbitrary input properties, IDs, chronology and asserted confidence are not
imported automatically. Use native archives to preserve those relationships and
history exactly. GPX and additional import mappings remain future work.

API: POST /api/v1/geojson/inspect (document), /geojson/analyze (sourceName,
document, pointIndexes, optional lineIndex, legId, legRevision, allowDistinct),
and /geojson/confirm (same request and reviewToken). GET
/api/v1/explore/geojson returns active stored features.

## Consolidation

Point duplicate analysis batches all selected features into one SQL query,
returning only one summary per feature. Importing a new selected route or
explicitly restoring another historical version invalidates pending routing
proposals on that Leg without deleting their history. Route history is read
from one consistent database snapshot. Geometry precision in history is
aligned with the Explore export.
