# Public map projection — private draft workflow

This P0 foundation produces a separate, bounded, static GeoJSON draft. It never
serves the private API to anonymous users and never publishes automatically.
A public reader can eventually serve the approved file without running a second
API process or making database queries.

Select exact active Trip IDs and **public labels** in a private JSON file:

```json
[{ "tripId": "11111111-1111-4111-8111-111111111111", "label": "Public trip label" }]
```

The ID above is an example, not a real trip. Parent selection does not include
children implicitly. A cross-trip route is eligible only when both endpoint
Trips have been selected and all endpoint Visits and Days are active. A child
of an archived ancestor is ineligible. Only located Visits and selected current
route geometries are included; pending routes and unknown coordinates are not
fabricated. The draft retains geometry confidence and mode but omits internal
UUIDs, dates, private Trip titles, Place names, evidence, history and archives.

Build the database package, set DATABASE_URL to the intended source, then run:

```sh
ATLAS_PUBLIC_DRAFT=1 node packages/database/dist/public-projection-cli.js selection.json draft.geojson
```

Use a read-only database role where available. Keep both files in a private
directory outside all static web roots and Git. The CLI refuses overwrite,
writes with private permissions where supported, uses a repeatable-read
read-only transaction and removes incomplete drafts on handled errors. The
16 MiB output cap is provisional; larger selections require a bounded
alternative, not silent truncation.

**Important:** exact geometries may still reveal sensitive locations and the
manual labels may contain private details. Review every included geometry and
label before copying an approved artifact to a public location. Never use the
native archive as a publication artifact. Removing a published file cannot
revoke downloads or copies held by visitors.

This increment does not implement the public view, authenticated publish or
withdraw UI, proxy configuration, or the demo. Those remain release gates.

## Read-only static viewer

Build the separate viewer with `pnpm --filter @travel-atlas/web exec vite build --config vite.public.config.ts`.
Serve only the contents of `apps/web/dist-public` on a separate public origin.
The viewer fetches only the fixed `/published.geojson` data file, without cookies
or redirects. The public host must not proxy any API routes. Configure the
published file with no-store caching and no SPA fallback for this path.

After reviewing the private draft, copy it into a temporary file on the same
filesystem as the public document root and atomically rename it to
`published.geojson`. The destination directory must contain only approved
public assets, never the source selection or an archive. Withdrawal removes
that file. Existing downloads and browser copies cannot be recalled.

The viewer rejects unexpected fields, non-public identifiers and malformed
geometries, and does not request private records. Client-side validation is
not a security boundary: if a private file is accidentally served, the bytes
are already public. Review and deployment isolation remain mandatory.
The map still requests external MapLibre and basemap resources.
