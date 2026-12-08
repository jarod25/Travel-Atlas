# Lot 4 independent re-audit

Scope: compare the functional specification and prior acceptance notes against
develop after PR 83. A green mocked CI is not real-provider acceptance.

- Fixed the native Valhalla JSON response contract: leg shapes are encoded
  polyline6 strings, not GeoJSON arrays. Tests now use encoded fixtures.
- Refresh the proposal list and clear obsolete preview after a rejected API
  operation; show reviewed proposals and disable profile edits during requests.
- Existing Lot 3 regression tests cover the combined dev command, trip order,
  archived ancestors, date conflicts, reload and responsive overflow.
- Rail, road and geocoding provider live end-to-end checks remain distinct.
  The November 3 rail feasibility results are documented in README; they do
  not prove that the current application works against those services.
- Windows and physical Android visual acceptance remain deferred.
- No personal database used.

Valhalla contract: https://valhalla.github.io/valhalla/api/route/api-reference/
and https://valhalla.github.io/valhalla/api/decoding/
