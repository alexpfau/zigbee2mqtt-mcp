#!/usr/bin/env bash
# Refuses to publish anything but the commit a release tag names, so a manual
# dispatch from a branch can never publish under a release version. Every
# publish job runs it first. A tag push, a re-run of one, and a dispatch on the
# tagged commit pass.
#
# Reads GITHUB_REF and GITHUB_REF_NAME; writes version=<version> to
# GITHUB_OUTPUT when it is set.
set -euo pipefail

version="$(node -p "require('./package.json').version")"
app="$(sed -n 's/^version: *"\{0,1\}\([^"]*\)"\{0,1\} *$/\1/p' homeassistant-app/config.yaml)"
if [ "$app" != "$version" ]; then
  echo "homeassistant-app/config.yaml version '$app' does not match package.json $version" >&2
  exit 1
fi

if [[ "${GITHUB_REF:-}" == refs/tags/* ]] && [ "${GITHUB_REF_NAME:-}" != "v$version" ]; then
  echo "Tag ${GITHUB_REF_NAME:-} does not match package.json version $version" >&2
  exit 1
fi

# Ask origin rather than trust a local tag, which a branch checkout can lack or
# a dispatch could not have moved anyway.
if ! git fetch --quiet --no-tags --depth=1 origin "+refs/tags/v$version:refs/tags/v$version"; then
  echo "Tag v$version does not exist; push it before publishing" >&2
  exit 1
fi
if [ "$(git rev-parse "v$version^{commit}")" != "$(git rev-parse HEAD)" ]; then
  echo "This run is not on the commit tagged v$version; run it from the tag" >&2
  exit 1
fi

echo "Publishing $version from the commit tagged v$version"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "version=$version" >> "$GITHUB_OUTPUT"
fi
