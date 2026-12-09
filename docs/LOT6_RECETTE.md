# Lot 6 — Day 0 acceptance

The functional specification requires two genuine TGV calculations through the
application, a repeated Visit of the same Strasbourg Place, retained uncertainty,
persistent proposals and versions, error handling and a verified portable restore.

The reproducible acceptance scenario uses only public station test coordinates
and synthetic stops; it does not seed anyone's actual history. Two local stops
remain unlocated and the corresponding Legs remain Unknown. It also checks a
separate pedestrian fixture and an explicit Photon lookup.

## Automated versus live acceptance

The integration suite executes the complete workflow with synthetic HTTP
responses and two isolated PostgreSQL databases. It restarts the API/store,
checks that unaccepted routes are absent from Explore, accepts both rail routes,
then restores the entire archive in the second database and compares every
table. A passing synthetic test does **not** establish real geographic accuracy,
live service availability or permission to use public providers.

## Explicit live run

Run only with approved provider endpoints, low request volume, and two new
empty, migrated databases. Do not use a personal or shared application database.
The actual server database names must begin with `atlas_live_` and
`atlas_restore_` respectively. The script checks that both are empty before
making writes or external requests. It never drops databases and fails on the
first refusal or failed assertion, without retry or invented route fallback.

Example for the local development Compose service (replace the user/database
names if different). This creates separate empty databases; if they already
exist, stop and select fresh names rather than clearing them.

```powershell
docker compose -f infrastructure/docker/compose.yml exec -T postgis createdb -U atlas_local atlas_live_day0
docker compose -f infrastructure/docker/compose.yml exec -T postgis createdb -U atlas_local atlas_restore_day0
```

In the shell, set DATABASE_URL to the new live test database and run
`pnpm db:migrate`. Set DATABASE_URL to the restore database and migrate that
too. Set ATLAS_RESTORE_DATABASE_URL to the restore connection string, then set
DATABASE_URL back to the live connection string. Keep credentials out of Git.

Set the three explicit approved provider URL variables OPENRAILROUTING_URL,
VALHALLA_URL and PHOTON_URL. Then:

```powershell
pnpm build
$env:ATLAS_LIVE_DISPOSABLE = '1'
node tests/smoke/live-routing.mjs
```

The script prints milestones and exits nonzero if any assertion fails. It
retains the disposable databases for inspection. It does not replace physical
Android or Windows UI acceptance.

## Human acceptance still required

- Reproduce the private Day 0 timeline in the test workspace, using only
  confirmed facts and explicitly labeled estimates from the user's records.
- Inspect the two actual rail geometries visually; route estimates are not GPS
  observations or evidence of the exact historical train.
- Review native backup and GeoJSON dialogs on desktop and a physical Android
  device, keyboard and touch navigation, narrow widths and reload behavior.
- Verify a real backup/restore on a separate copy before migrating personal data.
- Keep private files, actual journey details and credentials out of the repository.

The synthetic acceptance additionally injects one rail HTTP 503 response, checks
that no route or proposal was persisted or displayed, then explicitly retries
with a successful mock. The live scenario does not enable this retry path.
