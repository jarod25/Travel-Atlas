#!/usr/bin/env bash
set -euo pipefail

# Run in the checked-out repository after successful builds and tests.
destination="${1:?Supply a new candidate directory outside the repository}"
root="$(git rev-parse --show-toplevel)"
cd "$root"
destination="$(realpath -m "$destination")"
case "$destination/" in
  "$root/"*) echo "Candidate directory must be outside the checkout" >&2; exit 1 ;;
esac
mkdir "$destination"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

# Explicit allowlist: never copy the repository, database, test output or .env.
paths=(
  package.json pnpm-lock.yaml pnpm-workspace.yaml
  apps/api/package.json apps/api/dist
  apps/web/package.json apps/web/dist apps/web/dist-demo
  apps/web/scripts/publication.mjs apps/web/src/public-data.ts
  packages/database/package.json packages/database/dist packages/database/drizzle
  packages/shared/package.json packages/shared/dist
)
for path in "${paths[@]}"; do
  test -e "$path"
  mkdir -p "$stage/$(dirname "$path")"
  cp -R "$path" "$stage/$path"
done

# A candidate must never contain a publication, secret config, archive or links.
if find "$stage" \( -type l -o -name '.env*' -o -name '*.geojson' -o -name '*.gpx' -o -name '*.kml' -o -name '*.dump' -o -name '*.atlas-backup.json' -o -name '*.db' \) -print -quit | grep -q .; then
  echo "Unexpected private data, configuration or link in candidate" >&2
  exit 1
fi
test -s "$stage/apps/api/dist/server.js"
test -s "$stage/packages/database/dist/migrate.js"
test -s "$stage/apps/web/dist/index.html"
test -s "$stage/apps/web/dist-demo/index.html"

export ATLAS_CANDIDATE_SHA="$(git rev-parse HEAD)"
export ATLAS_CANDIDATE_NODE="$(node --version)"
export ATLAS_CANDIDATE_PNPM="$(pnpm --version)"
node --input-type=module -e '
const e = process.env;
console.log(JSON.stringify({
  schemaVersion: 1,
  kind: "mvp0-recipe-candidate",
  commit: e.ATLAS_CANDIDATE_SHA,
  node: e.ATLAS_CANDIDATE_NODE,
  pnpm: e.ATLAS_CANDIDATE_PNPM,
  runId: e.GITHUB_RUN_ID ?? null,
  runAttempt: e.GITHUB_RUN_ATTEMPT ?? null
}, null, 2));
' > "$stage/candidate.json"
(
  cd "$stage"
  find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > "$destination/SHA256SUMS"
  sha256sum --check "$destination/SHA256SUMS" --quiet
  tar -czf "$destination/travel-atlas-candidate.tar.gz" .
)
(
  cd "$destination"
  sha256sum travel-atlas-candidate.tar.gz > SHA256SUMS.archive
  sha256sum --check SHA256SUMS.archive
)
cp "$stage/candidate.json" "$destination/candidate.json"
echo "Packaged candidate $ATLAS_CANDIDATE_SHA"
