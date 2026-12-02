#!/usr/bin/env bash
# Tells the publish workflow whether the MCP Registry already lists a version
# of a server, so a second run of a release skips the registry instead of
# failing on a version it cannot publish twice. Only a clear "not found" counts
# as missing; any other answer stops the run.
#
#   scripts/registry-has-version.sh <server name> <version>
#
# Writes exists=true or exists=false to GITHUB_OUTPUT when it is set.
# MCP_REGISTRY_URL overrides the registry, for tests.
set -euo pipefail

name="$1"
version="$2"
registry="${MCP_REGISTRY_URL:-https://registry.modelcontextprotocol.io}"
encoded="$(node -p 'encodeURIComponent(process.argv[1])' "$name")"
url="$registry/v0.1/servers/$encoded/versions/$(node -p 'encodeURIComponent(process.argv[1])' "$version")"

code="$(curl -sS -o /dev/null -w '%{http_code}' --retry 3 "$url" || true)"
case "$code" in
  200)
    echo "$name $version is already in the MCP Registry; skipping"
    exists=true
    ;;
  404)
    exists=false
    ;;
  *)
    echo "Could not tell whether the MCP Registry has $name $version (HTTP ${code:-none})" >&2
    exit 1
    ;;
esac

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "exists=$exists" >> "$GITHUB_OUTPUT"
fi
