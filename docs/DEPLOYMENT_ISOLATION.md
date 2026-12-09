# Production and staging isolation

The owner-mode API requires a separately configured deployment identity before
binding its HTTP listener. Local development remains unchanged.

For each environment, set the following values independently:

- ATLAS_ENVIRONMENT: production or staging.
- ATLAS_EXPECTED_DATABASE: the intended database name.
- ATLAS_EXPECTED_ROLE: the intended runtime role.
- DATABASE_URL: the actual runtime connection string.
- ATLAS_PUBLIC_ORIGIN: the exact HTTPS origin for that private editor.
- ATLAS_OWNER_TOKEN_SHA256: the digest of its own independent owner token.

The startup check connects to PostgreSQL and compares current_database() and
current_user against the expected names. A mismatch or unavailable database
prevents startup. It performs no writes and logs no connection string.

This prevents accidental connection-string mixups when the expected values are
correct. It is not a substitute for PostgreSQL authorization. Provision
distinct databases and login roles, revoke unnecessary CONNECT and schema
privileges, avoid superuser runtime roles and keep migration credentials
separate. Do not derive the expected values from DATABASE_URL. The reverse
proxy must route each private origin to its own instance and must not expose
the database or the API listener directly.

The production public map is part of the same site as the authenticated owner
editor. Serve only its approved published GeoJSON statically on that origin;
proxy private API routes to the authenticated production API. The browser demo
has its own .dev origin and no API proxy or database. Staging has a separate
private origin, API and database. Never serve private drafts, archives, selection
files or environment files from any static document root. No production
publication file belongs in staging or demo.

Deployment acceptance on the actual VPS must verify cross-database access
denied at the PostgreSQL level, independent credentials and sessions, host
routing, backups and restore, and measured resource limits. These checks
require real infrastructure; the integration suite only verifies the startup
identity mechanism against a disposable database.
