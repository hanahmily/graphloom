#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Hongtao Gao and the GraphLoom contributors
#
# Runs the hub's real-cgroup test (packages/hub/src/linux.real.test.ts) inside a transient delegated systemd user scope, which
# is the cheapest way to get a cgroup this user may create children in with the memory controller. cgroup v2 forbids enabling
# controllers in a cgroup that holds processes, so the wrapper first moves itself into a leaf, then enables +memory on the scope,
# and hands the scope to the test through GRAPHLOOM_TEST_CGROUP_BASE. Needs a systemd user manager (DBUS_SESSION_BUS_ADDRESS and
# XDG_RUNTIME_DIR set); the scope and everything the test creates are removed when it ends.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
  XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
  DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus
  export XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS
fi
exec systemd-run --user --scope -p Delegate=yes --quiet --collect sh -c '
  set -eu
  own=$(grep "^0::" /proc/self/cgroup | cut -c4-)
  base=/sys/fs/cgroup$own
  mkdir "$base/leaf"
  echo $$ > "$base/leaf/cgroup.procs"
  echo +memory > "$base/cgroup.subtree_control"
  GRAPHLOOM_TEST_CGROUP_BASE=$base
  export GRAPHLOOM_TEST_CGROUP_BASE
  cd "'"$here"'/packages/hub"
  npx vitest run src/linux.real.test.ts --reporter=verbose
'
