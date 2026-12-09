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

Authenticated publication and withdrawal UI, proxy configuration and actual
production deployment remain release gates.

## Public view within the production site

There are exactly three deployed environments: production, staging and demo.
Production uses one origin and one normal web build: anonymous visitors see
the public map with no sign-in link. The owner navigates directly to `/admin`
(on that same origin) to authenticate. Editor navigation remains under
`/admin/`. The public map stays read-only even with an active owner session.
The unlinked route is not a security boundary; all private API requests
still require server-side authentication.
Set ATLAS_ENVIRONMENT=production to enable the public view. Staging remains
private with its own API, database and credentials. Demo remains a separate
browser-only build on the owner's .dev domain. Hostnames remain configurable.
The production proxy serves `/published.geojson` as a static file, without
cookies or redirects, and proxies `/api` to the authenticated production API.
The published file must have no-store caching and no SPA fallback.
Staging and demo must not serve the production publication file.

The publication tool validates the public schema and reports the SHA-256 of
the exact inspected bytes. Review all coordinates and labels privately before
approving that digest. With Node.js 24, from the repository root:

```sh
node apps/web/scripts/publication.mjs inspect /private/draft.geojson
```

After approval, configure a dedicated existing directory accessible to the
publication operator and the reverse proxy (serve only its fixed
`published.geojson` path, never the directory). Example with placeholders:

```sh
ATLAS_ENVIRONMENT=production ATLAS_PUBLIC_PUBLISH=1 ATLAS_PUBLICATION_DIR=/srv/atlas/publication node apps/web/scripts/publication.mjs publish /private/draft.geojson <approved-sha256>
ATLAS_ENVIRONMENT=production ATLAS_PUBLIC_PUBLISH=1 ATLAS_PUBLICATION_DIR=/srv/atlas/publication node apps/web/scripts/publication.mjs withdraw
```

The tool checks the approved digest again, validates the same bytes before
writing, and atomically replaces the fixed publication file. A rejected draft
does not replace the previous publication. No database credentials are needed.
The operation refuses publication from the destination directory itself.
Never store private selections or archives in that directory. Withdrawal
removes the file; existing downloads and browser copies cannot be recalled.

The viewer rejects unexpected fields, non-public identifiers and malformed
geometries, and does not request private records. Client-side validation is
not a security boundary: if a private file is accidentally served, the bytes
are already public. Review and deployment isolation remain mandatory.
MapLibre is bundled locally; external basemap data requests remain.
