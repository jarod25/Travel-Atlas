# Lot 4 — provider routing

External services are opt-in through API environment configuration (see
apps/api/.env.example). The server sends only endpoint coordinates for
explicit route calculations and the entered query for explicit geocoding
searches. CI uses a local synthetic HTTP provider for the browser tests; no real geographic requests are made.

- Valhalla: walking, hiking, bicycle, car and taxi. Native JSON responses are
  decoded as polyline6, then validated; malformed geometry is rejected.
- OpenRailRouting: conventional rail or explicitly selected TGV profile.
  Requests identify Travel Atlas truthfully with its own User-Agent.
  An upstream refusal is reported without automatic retries or browser impersonation.
- Photon: explicit search candidates; accepting creates a reusable Place with
  estimated coordinates, not a confirmed Visit. When Photon supplies an OSM
  identity, it is preserved as a Place external reference and reused without
  overwriting existing user corrections.
- Unsupported transport and missing endpoint coordinates produce an error.
- Calculated geometry is estimated; distances are computed in PostGIS.
- Pending proposals do not appear in Explore; preview is an editor-only dashed
  overlay. Leaving the editor preserves a pending proposal for later review.
- Intermediate waypoints are optional, ordered longitude/latitude coordinates.
  Recalculate through the network; acceptance preserves the constraints in
  the selected route version. The map never invents a direct connection.
- Acceptance uses transactional versioning and does not confirm movement,
  transport or historical geometry. Rejection creates no version.

Provider availability and public-instance usage terms must be checked before
enabling them. Live service checks, advanced graphical geometry editing and
group review are separate from the mocked CI checks.

References: [Valhalla route API](https://valhalla.github.io/valhalla/api/route/api-reference/),
[OpenRailRouting](https://github.com/geofabrik/OpenRailRouting),
[Photon](https://github.com/komoot/photon).
