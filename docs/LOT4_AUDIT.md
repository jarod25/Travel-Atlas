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

## Live acceptance, December 9 (JST)

CI run 48106922973: 53 unit, 94 integration and 24 Playwright tests passed.
The live Valhalla pedestrian request passed through API persistence and acceptance.
Both TGV cases and Photon failed with an upstream error that the original adapter
masked. The follow-up uses the documented Photon /api endpoint, requests minimal
rail output, and preserves HTTP status codes without exposing endpoint coordinates.

External services are low-volume opt-in dependencies; an upstream failure does
not create a route or a visit. See the next live smoke result for the final status.

## Follow-up review

The latest previous live run (48107722363) passed Valhalla pedestrian routing,
but OpenRailRouting returned HTTP 403 twice and Photon timed out. No further
automatic attempts against blocked public services; the isolated live smoke
remains available for explicit use with an approved provider configuration.
The normal CI never depends on public-service uptime.

Review found additional defects: an accepted proposal's routing parameters
were not restored in a fresh editor; an unsaved transport could disagree
with the mode sent to a provider; a provider timeout was indistinguishable
from other failures. Follow-up tests cover these and partial road responses.

The follow-up also implements the documented selected-route endpoint:
historical versions with matching saved endpoint/transport provenance can
be selected again under the Leg revision lock. Unproven or obsolete versions
remain in history but cannot be selected as a new current route. Route
operations now acknowledge successful saves using the same notification
system as the Lot 3 editor.

## User-side diagnostics, 2026-12-09

The user reproduced an Apache HTML HTTP 403 with Node.js using the old
Belfort test coordinates and the original headers. Browser requests reached
GraphHopper, which rejected the old Belfort point and returned a route for
Strasbourg to CDG. After correcting Belfort to [6.89755, 47.58587], the
browser returned 151007.316 m. A Node.js Strasbourg-CDG request explicitly
identifying Travel Atlas in User-Agent returned HTTP 200 and 418081.182 m.
Photon also returned HTTP 200 from Node.js with the original headers.

This demonstrates local API access, but does not isolate the User-Agent
as the sole cause of the earlier 403 (the route also differed), establish
public-instance usage permission, or verify end-to-end application access
from GitHub Actions. Keep real calls opt-in, without automatic retries,
and retain synthetic CI. The corrected coordinates are a public test
fixture; the calculated routes remain estimates.
