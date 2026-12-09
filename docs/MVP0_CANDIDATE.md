# MVP-0 candidate for recipe

Every successful develop push CI packages the exact tested build after the
existing checks, including the compiled API, database and shared packages,
production/staging static UI, separate demo UI, migration files, publication
CLI and pinned dependency manifests. The PR CI also exercises packaging,
without uploading its output. There is no additional build or automatic
deployment, public release, publication, or promotion to main.

The private Actions artifact is named atlas-candidate-<commit SHA> and retained
for seven days. Download from the successful develop push run, not an unrelated
PR run. Check candidate.json against the tested commit and run ID. Record that
SHA for acceptance. A new code change means a new candidate and rechecking
the relevant acceptance gates.

On Linux, extract into a new isolated directory. Verify the archive checksum
before extracting and the per-file checksums afterwards:

```sh
sha256sum -c SHA256SUMS.archive
mkdir candidate
tar -xzf travel-atlas-candidate.tar.gz -C candidate
cd candidate
sha256sum -c ../SHA256SUMS
pnpm install --prod --frozen-lockfile
```

The archive is not a self-contained Docker image: Node.js 24, pinned pnpm,
runtime dependencies, PostgreSQL/PostGIS and the reverse proxy remain external
requirements. Install runtime dependencies on the target architecture or in
its image, not on every application start. Do not serve the whole extracted
directory. Only the intended static dist directory is a web document root.

For staging/production, use separate configured owner-mode environments and
database roles. Apply migrations with a separate migration identity using
`node packages/database/dist/migrate.js`, after confirming the target and
backup. Start the compiled API with `node apps/api/dist/server.js`. Staging
and production use apps/web/dist; demo uses apps/web/dist-demo only and no API.
Never import personal data before validating backup/restore. No personal data,
credentials or published GeoJSON are included in the candidate.

The package integrity checks do not certify authenticity independently of
GitHub Actions access. This is a recipe candidate, not release approval.
See [release checklist](MVP0_RELEASE_CHECKLIST.md) and
[deployment isolation](DEPLOYMENT_ISOLATION.md).

For the guided local Windows acceptance, use the pinned source worktree and
isolated Compose project described in [Windows recipe](MVP0_RECIPE_WINDOWS.md).
CI additionally extracts the candidate into an isolated temporary directory,
checks hashes, installs frozen production dependencies and exercises the
compiled API with its disposable CI database. This is not VPS acceptance.
