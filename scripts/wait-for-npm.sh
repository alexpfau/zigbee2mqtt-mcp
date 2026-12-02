#!/usr/bin/env bash
# Waits until npm serves a version the publish step has just sent. npm
# processes a publish before the version becomes visible, which took about six
# and a half minutes for v0.8.2, and the MCP Registry refuses a package it
# cannot find on npm.
#
#   scripts/wait-for-npm.sh <package name> <version>
#
# NPM_REGISTRY_URL, NPM_WAIT_SECONDS and NPM_WAIT_INTERVAL override the
# registry, the deadline (900 seconds) and the pause between checks (15
# seconds), for tests.
set -euo pipefail

name="$1"
version="$2"
registry="${NPM_REGISTRY_URL:-https://registry.npmjs.org}"
deadline="${NPM_WAIT_SECONDS:-900}"
interval="${NPM_WAIT_INTERVAL:-15}"
url="$registry/$name/$version"

start=$SECONDS
while :; do
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 "$url" || true)"
  if [ "$code" = 200 ]; then
    echo "$name@$version is on npm"
    exit 0
  fi
  waited=$((SECONDS - start))
  if [ "$waited" -ge "$deadline" ]; then break; fi
  echo "waiting for $name@$version on npm (HTTP ${code:-none}, ${waited}s of ${deadline}s)"
  sleep "$interval"
done

if [ "$deadline" -ge 60 ]; then within="$((deadline / 60)) minutes"; else within="$deadline seconds"; fi
echo "$name@$version did not appear on npm within $within. npm may still be processing it." >&2
echo "Once $url answers, use Re-run failed jobs on this run to finish the release." >&2
exit 1
