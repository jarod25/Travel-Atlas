# Browser-only demo (initial increment)

Build separately using `pnpm --filter @travel-atlas/web build:demo`. The output
is `apps/web/dist-demo`, never the production build directory. Serve it on a
separate HTTPS hostname with a static SPA fallback and no API proxy or database.
The demo mode uses an independent in-memory transport, no network fallback and
no persistent application storage. Reload resets the workspace.

The existing UI supports synthetic sample Trips, creation and renaming of root
Trips, Days and dates, Places and coordinates, appending and reordering Visits,
correcting their Places, draft Legs and transport editing, and the basic map.
Reordering keeps recorded directed Legs in bounded memory (1500 historical
Legs maximum). Archive/import/download, external geocoding, route calculation,
cross-trip links, hierarchy changes, historical editing and advanced time
editing are not implemented in this increment.
Unsupported controls are disabled or hidden when possible. Unsupported
operations return an explicit refusal and cannot fall back to the production
API. Direct attachment controls and route-tile requests are disabled.
MapLibre is bundled locally; external basemap data requests remain. Warn visitors not
to enter personal data. The demo is not a fully offline app.

The test suite checks separate transports, reset, refused requests and zero
global fetch calls for the data layer. The compiled browser builds are also
exercised by the deployment-boundary Playwright suite (no live external providers). Complete feature parity and
actual HTTPS deployment remain release gates.
