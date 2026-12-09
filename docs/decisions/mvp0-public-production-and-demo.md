# MVP-0: production access and public demo

Status: core access, publication and demo boundaries implemented; release acceptance and deployment outstanding.

The owner requires a publicly readable production atlas with owner-only editing,
a separate non-persistent interactive demo and an independently hosted staging
environment. Production and demo must be ready before MVP-0 deployment. Follow the
[MVP-0 release checklist](../MVP0_RELEASE_CHECKLIST.md). Keep the existing monorepo
and release workflow; a public demo is not a deployment of the develop branch.

## Proposed boundaries

- Production retains the real PostgreSQL/PostGIS store. Authenticate the owner
  server-side and authorize every write and private read. Public readers receive
  explicitly published data only. Do not expose the existing unrestricted API,
  raw backups, archived/private trips, historical evidence or unpublished
  coordinates by default. Hiding buttons alone is not authorization.
- Prefer an explicitly generated public projection, served from static assets
  or a bounded read API. Measure its trade-offs against live filtered queries.
  Publication and withdrawal must be explicit; account for linked Places,
  cross-trip Legs, geometry, metadata, nested Trips and cached copies.
- The demo uses the same UI and synthetic fixtures with isolated transient
  browser memory and a transport adapter implementing the existing API contract.
  Reload/reset discards changes. Do not use persistent browser storage for demo
  records, a shared writable database, production credentials, or production
  endpoints. Support local import/export where practical; a deliberate download
  is not server-side persistence. Disable unavailable operations explicitly.
  External geographic services must be approved, bounded and disclosed; do not
  log personal input. Test parity with the production workflows.
- Staging remains private and isolated, with a separate database and credentials.
  Its host and deployment are out of scope for this increment.
- Keep hostname configuration external. Do not hardcode DNS names, credentials,
  or assume that the production and demo hosts have already been provisioned.

## Shared VPS budget

Serve built assets rather than a Vite development server. Prefer one persistent
API process for production, a browser-only demo and the existing shared reverse
proxy; avoid additional services unless measured needs justify them. PostgreSQL
may share a cluster with other applications but not databases or roles.

The API's connection pool is initially capped at four concurrent connections,
configurable using ATLAS_DB_POOL_MAX (1–32). Four is an initial engineering
choice, not a measured optimum. Tune it against actual concurrency and memory
on the VPS. Measure idle and active RSS, CPU, DB connections, query counts,
response size, concurrent requests, import/archive peaks and latency. Preserve
full-fidelity geometry and history; optimize display projections independently.

## Required release checks

- Anonymous requests cannot mutate records, retrieve full backups, enumerate
  unpublished records or bypass authorization through direct HTTP requests.
- The owner can authenticate and edit with persistent results; logout revokes
  access. Verify session expiry, CSRF protections, rate limits and secure cookies.
- A public view exposes only approved fields and published records, including
  nested and cross-trip links. No cache contains private responses.
- Two independent demo sessions cannot see each other's edits. Refresh resets
  the demo; there are no writes to production or persistent demo storage.
- Local and staging workflows retain existing behavior; test import/export,
  archives, route proposals and responsiveness. No live provider calls in CI.
- Before public deployment: complete security review, measure resource use,
  test backups/restoration and verify live provider policies and quotas.

No remote exposure is authorized by this document alone. The existing local
API remains unsuitable for direct public exposure until the gates above pass.

## Owner access implementation (first security boundary)

The owner mode is an intentionally private API; the reviewed public projection
is served separately as a static file. All routes except health, session status,
login and idempotent logout require an owner session, including reads, downloads
and tiles. Local mode binds only
to loopback and is refused with NODE_ENV=production. Owner mode requires the
configured external HTTPS origin and a SHA-256 digest of a random 32-byte owner
token (generate separately for each deployment). Do not reuse the database
password. Generate the credential locally using Node.js:

```sh
node -e "const c=require('node:crypto');const t=c.randomBytes(32).toString('base64url');console.log('Owner token:',t);console.log('Digest:',c.createHash('sha256').update(t).digest('hex'))"
```

Keep the token in a password manager; configure only the digest on the server.
Set ATLAS_ACCESS_MODE=owner, ATLAS_PUBLIC_ORIGIN (exact HTTPS origin without a
trailing slash), and ATLAS_OWNER_TOKEN_SHA256. Do not print these values in CI.
Use an HTTPS reverse proxy with no direct public access to the API port.

Sessions use bounded in-process state, 12-hour absolute expiry, HttpOnly Secure
SameSite=Strict host cookies, exact Origin validation for non-read requests and
an eight-failure per-minute global login throttle. The process restart revokes
all sessions. Login throttling is intentionally global, so a hostile client can
briefly prevent legitimate login; configure reverse-proxy rate limits as well.
No proxy identity headers are trusted. A single API process per environment is
required for this session design. The compiled UI and API now have a loopback
HTTPS acceptance test. Actual deployment requires independent review, proxy limits,
separate secrets/databases and the other release gates above.

## Deployment topology clarification

There are three environments, not four: production (main), private staging
(develop) and the browser-only demonstration. Production's anonymous public
map and authenticated owner editor share the same origin and web application.
The public projection is a data boundary, not a separate hostname or service.
The production reverse proxy serves the approved publication file statically
and routes the protected API on that same origin. Staging has its own API and
database. The owner clarified the domain spelling: jarod-kohler.com and
jarod-kohler.dev. Intended hostnames are travel.jarod-kohler.com for production
and travel.jarod-kohler.dev for the demo. travel.staging.jarod-kohler.dev is a
provisional staging hostname, not a finalized DNS decision. Keep hostnames
configurable. The portfolio CMS is separate from Travel Atlas; the owner
signs in directly at /admin on the Travel Atlas production site to edit
records. No login button or administration link is shown on the public map.
All editor paths remain under /admin and the API enforces authentication;
keeping the path unlinked does not make it secret.
Only production advertises the anonymous public view. No real publication or
deployment is performed by this change.

## Expired owner sessions

The server reports the remaining absolute session lifetime. The editor closes
when the local timer expires, a protected request receives an explicit owner
session denial, or a session check on focus/visibility detects revocation.
The same admin URL remains available for reauthentication. Unsaved edits may
be lost; mutations are never automatically replayed. A transient network
failure alone does not imply logout. There is no periodic polling of idle
public or private browsers. The server remains the authority on expiry.
