#!/usr/bin/env bash
# Creates the GitHub release for a tag, or leaves one that already exists as it
# is, so a second run of a release finishes instead of failing here. Only a
# clear "not found" counts as missing; any other error stops the run.
#
#   scripts/github-release.sh <tag>
#
# Needs gh with GH_TOKEN, run in a checkout of the repository.
set -euo pipefail

tag="$1"

if out="$(gh release view "$tag" --json tagName 2>&1)"; then
  echo "The GitHub release $tag already exists; leaving it as it is"
  exit 0
fi
if ! grep -qi 'release not found' <<<"$out"; then
  echo "$out" >&2
  echo "Could not tell whether the GitHub release $tag exists" >&2
  exit 1
fi

gh release create "$tag" --title "$tag" --generate-notes --verify-tag
