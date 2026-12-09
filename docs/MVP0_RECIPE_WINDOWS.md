# MVP-0 guided Windows acceptance

Use the exact tested develop commit supplied for acceptance. Do not switch
your existing working tree or migrate a personal database. The following
PowerShell commands start a separate disposable local workspace.

## 1. Prepare the isolated workspace

From your existing repository, with the actual candidate SHA substituted:

```powershell
git fetch origin develop
git worktree add --detach ..\Travel-Atlas-MVP0 <candidate-commit-sha>
Set-Location ..\Travel-Atlas-MVP0
git rev-parse HEAD
node --version
pnpm --version
docker compose version
pnpm install --frozen-lockfile
docker compose -p atlas-mvp0-recipe -f infrastructure/docker/compose.recipe.yml up -d --wait
```

Require Node 24 and pnpm 10.34.9. The recipe Compose project uses its own
database, volume and loopback port 55433. If that project already exists,
check its identity and contents before reuse; do not reset it automatically.
No personal database or existing configuration file is copied.

In the same PowerShell terminal:

```powershell
$env:DATABASE_URL = 'postgresql://atlas_recipe:atlas_recipe_local_only@127.0.0.1:55433/atlas_mvp0_recipe'
$env:ATLAS_ACCESS_MODE = 'local'
$env:NODE_ENV = 'development'
$env:API_HOST = '127.0.0.1'
$env:API_PORT = '3001'
$env:OPENRAILROUTING_URL = ''
$env:VALHALLA_URL = ''
$env:PHOTON_URL = ''
pnpm db:migrate
pnpm build
node apps/api/dist/server.js
```

Ensure port 3001 is free; stop an existing local API normally if necessary.
Do not expose this unauthenticated local API to the network. In a second
PowerShell terminal in the new worktree:

```powershell
pnpm --filter @travel-atlas/web exec vite preview --host 127.0.0.1 --port 5173 --strictPort
```

Open http://127.0.0.1:5173 and check the empty atlas. These local builds use
the same commit and lockfile as the CI candidate, not necessarily identical
bytes across platforms. The CI artifact is the exact tested Linux build.

## 2. Guided checkpoints

Record the candidate SHA, browser, device, test result (pass/fail/not run)
and a concise reproduction for failures. Use synthetic trips first. Stop
and investigate unexpected behavior rather than working around it silently.

1. Startup, empty map, creation of Trip/Day/Visit/Leg and refresh.
2. Hierarchy, dates, order, certainty and archive/restore, following
   [Lot 3](LOT3_RECETTE.md).
3. Real provider acceptance only after checking endpoint permission and
   configuring the approved services; use the separate disposable databases
   in [Lot 6](LOT6_RECETTE.md). Never treat estimates as historical GPS.
4. GeoJSON exchange and native archive verification/restore, following
   [Lot 5](LOT5_PORTABILITY.md).
5. Desktop responsive layout, filtering, navigation and touch controls.
6. Demonstration in a separate preview: build with
   `pnpm --filter @travel-atlas/web build:demo`, then run
   `pnpm --filter @travel-atlas/web exec vite preview --mode demo --host 127.0.0.1 --port 5175 --strictPort`.
   Check that edits disappear on reload and never appear in the main editor.
7. Actual physical Android acceptance uses an appropriately secured HTTPS
   environment; do not expose the local unauthenticated API or Vite proxy
   just to connect the phone. Owner/public access is separately covered by
   the real loopback HTTPS CI test and remains to be checked on the VPS.

Use the [release checklist](MVP0_RELEASE_CHECKLIST.md) for remaining gates.
The owner and assistant review each result together. Keep private travel
history, provider credentials, real exports and screenshots with sensitive
locations out of Git.

## 3. Stop or resume without data loss

Stop both processes with Ctrl+C, then run:

```powershell
docker compose -p atlas-mvp0-recipe -f infrastructure/docker/compose.recipe.yml down
```

This retains the recipe volume. Do not add -v. Resume with the same project
and candidate SHA. A reset, if explicitly requested, must target only the
disposable recipe project after checking its identity. Never erase the
original development or personal database.
