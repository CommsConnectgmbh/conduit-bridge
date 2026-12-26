#!/bin/bash
# Build the release from a fresh clone of HEAD and archive it with source and SBOM.
# Usage: scripts/cra/archive-release.sh <new output folder>
set -euo pipefail
out=${1:?usage: archive-release.sh <new output folder>}
case $out in /*) ;; *) out=$PWD/$out ;; esac
[ ! -e "$out" ] || { echo "output folder exists, an archive is never overwritten" >&2; exit 1; }
[ "$(npm --version)" = 11.20.0 ] || { echo "npm 11.20.0 required" >&2; exit 1; }
repo=$(git rev-parse --show-toplevel)
commit=$(git -C "$repo" rev-parse HEAD)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
# A fresh clone holds exactly the committed files: nothing ignored, modified or added meanwhile.
# createObject=rename: for file systems that refuse the hard links git uses by default.
git -c core.createObject=rename clone -q --no-hardlinks --no-checkout "$repo" "$stage/src"
git -C "$stage/src" checkout -q --detach "$commit"
mkdir "$stage/archive"
cd "$stage/src"
node scripts/build-release.mjs --out "$stage/archive/public"
git archive --format=tar.gz -o "$stage/archive/source.tar.gz" "$commit"
npm sbom --package-lock-only --omit dev --sbom-format cyclonedx --sbom-type application > "$stage/archive/sbom.cdx.json"
printf 'commit=%s\nnode=%s\nnpm=%s\n' "$commit" "$(node --version)" "$(npm --version)" > "$stage/archive/release.txt"
cd "$stage/archive"
shasum -a 256 public/bridge/v3/bridge.tar.gz source.tar.gz sbom.cdx.json release.txt > SHA256SUMS
cd "$repo"
mkdir "$out"   # fails if it appeared meanwhile
mv "$stage/archive/public" "$stage/archive/source.tar.gz" "$stage/archive/sbom.cdx.json" "$stage/archive/release.txt" "$out/"
mv "$stage/archive/SHA256SUMS" "$out/"   # last: a folder without it is incomplete
