#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Hongtao Gao and the GraphLoom contributors

# Fill the caches `scripts/release.sh build` reads offline (docs/design-release.md §6, "Offline npm installs").
#
# The build never fetches a package on its own: step 8.6 installs the external hello plugin with
# `npm i --offline` from the npm cache, and the gate's Docker coverage test
# (apps/graphloom/test/pr-review-coverage-docker.test.ts) builds its fixtures from the npm and Go module
# caches. The gate's own `npm ci` installs the root lockfile, which pins other versions than the plugin's
# lockfile (vite, rolldown, ...), so nothing in the build fills what 8.6 needs, and a gap used to surface as
# ENOTCACHED only at the end of a long build. `release.sh build` now checks the cache before its gate and
# names this script; run it, WITH network, to fill the gap:
#
#   npm   the packages examples/plugins/hello/package-lock.json installs on the release platform
#         (linux-x64-glibc), by a real `npm ci` of that lockfile with the pinned Node's own npm (fetched and
#         verified as the build does), without the link to the in-repo SDK; then the build's own check and an
#         offline `npm ci` prove the cache can serve it.
#   coverage  scripts/ci/warm-coverage-caches.sh, with the same npm, when Docker and Go are available (the
#         coverage test skips without them); it needs `npm ci` at the repository root first.
#
# Usage:
#   scripts/release/warm-caches.sh [--no-coverage]
# --no-coverage fills only what step 8.6 needs. It fills the cache `npm config get cache` names; to fill another, set npm_config_cache (and GOMODCACHE)
# here and for release.sh alike.

set -eu

coverage=1
case "${1:-}" in
  "") ;;
  --no-coverage) coverage=0 ;;
  *) echo "usage: scripts/release/warm-caches.sh [--no-coverage]" >&2; exit 2 ;;
esac
root=$(cd "$(dirname "$0")/../.." && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/gl-release-warm-XXXXXX")
trap 'chmod -R u+w "$work" 2>/dev/null || true; rm -rf "$work"' EXIT

# The pinned Node and its npm, as release.sh build uses them.
node_dir=$(node "$root/scripts/release/fetch-node.mjs" --pin "$root/release/node.json" --dest "$work/node")
PATH="$node_dir/bin:$PATH"
export PATH
cache=$(npm config get cache)
echo "warm: npm cache $cache, with npm $(npm --version) of Node $(node --version)"

# ---- npm: the external plugin's lockfile (release.sh step 8.6)
lockfile=$root/examples/plugins/hello/package-lock.json
echo "warm: $lockfile for linux-x64-glibc"
# A copy without its links (the in-repo SDK): the build installs the SDK from its packed tarball instead.
unlinked() { # dest
  mkdir -p "$1"
  node -e '
    const fs = require("fs"), path = require("path");
    const [from, to] = process.argv.slice(1);
    const pkg = JSON.parse(fs.readFileSync(path.join(from, "package.json"), "utf8"));
    const lock = JSON.parse(fs.readFileSync(path.join(from, "package-lock.json"), "utf8"));
    const kinds = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (key === "") continue;
      const at = key.lastIndexOf("node_modules/");
      if (at < 0) { delete lock.packages[key]; continue; }
      if (entry.link !== true) continue;
      delete lock.packages[key];
      const name = key.slice(at + "node_modules/".length);
      for (const kind of kinds) { if (pkg[kind]) delete pkg[kind][name]; if (lock.packages[""][kind]) delete lock.packages[""][kind][name]; }
    }
    fs.writeFileSync(path.join(to, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    fs.writeFileSync(path.join(to, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");
  ' "$root/examples/plugins/hello" "$1"
}
unlinked "$work/hello"
(cd "$work/hello" && npm ci --os=linux --cpu=x64 --libc=glibc --include=dev --ignore-scripts --no-audit --no-fund)
# The build's own check, then what 8.6 does: an offline install, in a fresh directory.
node "$root/scripts/release/npm-cache.mjs" check --lockfile "$lockfile" --cache "$cache" --platform linux-x64-glibc
unlinked "$work/hello-offline"
(cd "$work/hello-offline" && npm ci --offline --include=dev --ignore-scripts --no-audit --no-fund)

# ---- the gate's Docker coverage test
if [ "$coverage" = 0 ]; then
  echo "warm: --no-coverage, so the gate's Docker coverage caches are left alone"
elif ! command -v go >/dev/null 2>&1 || ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "warm: no go, docker, or Docker daemon here, so the gate's Docker coverage test skips; its caches are left alone"
elif [ ! -f "$root/node_modules/vitest/package.json" ]; then
  echo "warm-caches.sh: run npm ci at $root first; the coverage caches follow its vitest version" >&2
  exit 1
else
  "$root/scripts/ci/warm-coverage-caches.sh"
fi
echo "warm: caches ready for release.sh build"
