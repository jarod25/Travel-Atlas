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

The public map and browser demo are static artifacts with no database or API
proxy. Use separate document roots and origins; never serve private drafts,
archives, selection files, environment files or the staging editor on the
public host.

Deployment acceptance on the actual VPS must verify cross-database access
denied at the PostgreSQL level, independent credentials and sessions, host
routing, backups and restore, and measured resource limits. These checks
require real infrastructure; the integration suite only verifies the startup
identity mechanism against a disposable database.
