#!/bin/bash
# Build the release and archive it with source and SBOM from the same commit.
# Usage: scripts/cra/archive-release.sh <new output folder>
set -euo pipefail
out=${1:?usage: archive-release.sh <new output folder>}
cd "$(git rev-parse --show-toplevel)"
[ "$(npm --version)" = 11.20.0 ] || { echo "npm 11.20.0 required" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "working tree not clean" >&2; exit 1; }
commit=$(git rev-parse HEAD)
# build-release.mjs copies these paths as they are, ignored files included.
inputs="src package.json package-lock.json LICENSE THIRD-PARTY-NOTICES.md README.md licenses"
[ -z "$(git status --porcelain --ignored -- $inputs)" ] || { echo "ignored or changed files in the release inputs" >&2; exit 1; }
mkdir "$out"   # fails if it exists: an archive is never overwritten
out=$(cd "$out" && pwd)
node scripts/build-release.mjs --out "$out/public"
git archive --format=tar.gz -o "$out/source.tar.gz" "$commit"
npm sbom --package-lock-only --omit dev --sbom-format cyclonedx --sbom-type application > "$out/sbom.cdx.json"
printf 'commit=%s\nnode=%s\nnpm=%s\n' "$commit" "$(node --version)" "$(npm --version)" > "$out/release.txt"
[ -z "$(git status --porcelain)" ] || { echo "build changed the working tree" >&2; exit 1; }
cd "$out"
shasum -a 256 public/bridge/v3/bridge.tar.gz source.tar.gz sbom.cdx.json release.txt > SHA256SUMS
