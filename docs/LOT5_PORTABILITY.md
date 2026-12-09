# Lot 5 — data portability

## Native archive v1

This is a private, versioned JSON archive, not GeoJSON and not a PostgreSQL dump.
The manifest lists the format, version, creation time and the row count and
SHA-256 digest of each allowlisted business table. Table payloads are JSON text
from PostgreSQL rather than JavaScript numeric values: this preserves arbitrary
JSONB numbers, timestamps and exact little-endian EWKB geometry (including SRID).
The archive includes archived records, stable IDs, hierarchy, evidence, certainty,
proposals, historical versions, selected versions and intermediate constraints.

Settings, environment files, database credentials, migration metadata and PostGIS
system tables are excluded. Business data and evidence metadata can themselves be
private; do not put credentials in these fields or publish an archive. SHA-256
checksums detect corruption, not malicious authorship. The archive is unencrypted.
Export refuses a nonempty media-assets table: file storage and verified media
packaging are not implemented yet. No backup silently drops associated media.
Archives over 64 MiB are rejected; this is a deliberate initial resource limit.

### Browser export and verification

Explore → Native backup downloads the entire native archive, independent of
map filters. Verify an archive checks its envelope and SHA-256 checksums through
the local API without writing any records. This is an integrity check, not proof
of relational validity; only a restore into an isolated database exercises all
database constraints. The API sets no-store on both endpoints and intentionally
exposes no HTTP restore route. The MVP API is local-only and must not be exposed
publicly until authentication is implemented.

### Export and restore

Build the database package first. Set DATABASE_URL explicitly in your shell to
the migrated source database, then use:

```sh
pnpm --filter @travel-atlas/database build
pnpm archive:export travel-atlas.atlas-backup.json
pnpm archive:verify travel-atlas.atlas-backup.json
```

The CLI never overwrites an existing output file. Keep archives outside Git and
under private filesystem permissions.

Restore only into a **new, migrated, empty** PostgreSQL/PostGIS database with a
name starting with `atlas_restore_`. Configure migrations to target that database
explicitly (not the personal database). Set ATLAS_RESTORE_DATABASE_URL to the new
database connection string, distinct from DATABASE_URL, then run:

```sh
pnpm archive:restore travel-atlas.atlas-backup.json
```

The restore validates the complete manifest, checksums, column sets, hierarchy and
record counts. It verifies the actual database name, locks all business tables,
refuses a populated destination, runs inside one transaction, and compares every
restored table before commit. The selected-version FK is deferred only inside the
restore transaction; all constraints are checked before commit. No existing
records are deleted and no constraints or triggers are disabled. A failing
restore rolls back the entire operation.

This is an MVP backup/restore CLI, not a migration between arbitrary archive
versions. Verification does not require a database connection. GeoJSON exchange and its review UI are described in [LOT5_GEOJSON.md](LOT5_GEOJSON.md). Technical
PostgreSQL backups (pg_dump/pg_restore) remain a separate infrastructure concern.

The export checks media eligibility before collecting the tables. PostgreSQL
returns no oversized table payload beyond the remaining archive byte budget;
this limits transfer to the application, not the database's aggregation memory.
The round-trip integration test also exercises archived days, retired cross-trip
Legs, historical MultiLineStrings, observation precision and external references.
A restored archived day can be reopened without silently reconnecting cross-trip
Legs. Invalid record columns and a target containing only settings are refused.
