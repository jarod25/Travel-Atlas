#!/usr/bin/env bash
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
artifact="$(realpath "${1:?Supply candidate artifact directory}")"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
(
  cd "$artifact"
  sha256sum --check SHA256SUMS.archive
)
tar -xzf "$artifact/travel-atlas-candidate.tar.gz" -C "$stage"
cd "$stage"
sha256sum --check "$artifact/SHA256SUMS" --quiet
pnpm install --prod --frozen-lockfile
# Existing smoke runner launches the packaged API in this directory.
# CI's disposable migrated database is supplied by the existing workflow.
ATLAS_ACCESS_MODE=local NODE_ENV=development node "$root/tests/smoke/api-start.mjs"
printf '%s\n' '{"type":"FeatureCollection","features":[]}' > "$stage/synthetic-public.geojson"
node apps/web/scripts/publication.mjs inspect "$stage/synthetic-public.geojson"
echo "Extracted candidate runtime verification passed."
