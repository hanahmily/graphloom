// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * The host control sockets a bwrap-confined job cannot reach unless the operator exposes the group
 * (runner config `confinement.exposeHostSockets`). A Unix socket is reached through the filesystem, not the
 * network namespace, so `--ro-bind / /` leaves each one usable: the Docker daemon (root-equivalent for the
 * `docker` group) and the hub's control socket (archive, purge, cancel as the operator). The `bus` group is the session
 * and system buses and systemd's private sockets: a job that reaches them starts a unit under the user's systemd manager,
 * which runs outside the sandbox, so they are a full escape. (Abstract sockets, `unix:abstract=`, live in the network
 * namespace and cannot be masked by a file mask.)
 */
export const HOST_SOCKET_GROUPS = ["docker", "hub", "bus"] as const;
export type HostSocketGroup = (typeof HOST_SOCKET_GROUPS)[number];

export type HostSocketPaths = Readonly<Record<HostSocketGroup, readonly string[]>>;

/**
 * The well-known socket paths of each group, whether or not they exist: the fixed system locations, the
 * per-user locations (rootless Docker and Podman under `$XDG_RUNTIME_DIR`, else `/run/user/<uid>`), and the
 * paths the environment names (`DOCKER_HOST` when it is a `unix://` path; `GRAPHLOOM_HUB_SOCKET`, which a run
 * the hub launches carries, and the hub's default location). Every environment in `envs` contributes, so a
 * job's own `DOCKER_HOST` and the runner's are both covered. Other sockets under the runtime directory
 * (dbus, an ssh agent) are not listed.
 */
export function hostSocketPaths(envs: readonly NodeJS.ProcessEnv[], uid: number | undefined = process.getuid?.()): HostSocketPaths {
  const runtimes = new Set<string>();
  if (uid !== undefined) runtimes.add(`/run/user/${uid}`);
  for (const env of envs) if (env.XDG_RUNTIME_DIR) runtimes.add(path.resolve(env.XDG_RUNTIME_DIR));
  const docker = new Set<string>(["/run/docker.sock", "/var/run/docker.sock", "/run/containerd/containerd.sock", "/run/podman/podman.sock"]);
  const hub = new Set<string>();
  const bus = new Set<string>(["/run/dbus/system_bus_socket", "/run/systemd/private"]);
  for (const lxd of ["/run/lxd-installer.socket", "/var/lib/lxd/unix.socket", "/var/snap/lxd/common/lxd/unix.socket"]) docker.add(lxd);
  for (const runtime of runtimes) {
    bus.add(path.join(runtime, "bus"));
    bus.add(path.join(runtime, "systemd", "private"));
    docker.add(path.join(runtime, "docker.sock"));
    docker.add(path.join(runtime, "podman", "podman.sock"));
    hub.add(path.join(runtime, "graphloom", "hub.sock"));
  }
  for (const env of envs) {
    const host = env.DOCKER_HOST;
    if (host !== undefined && host.startsWith("unix://") && host.length > "unix://".length) {
      const p = host.slice("unix://".length);
      if (path.isAbsolute(p)) docker.add(path.normalize(p));
    }
    for (const address of (env.DBUS_SESSION_BUS_ADDRESS ?? "").split(/[;,]/)) {
      const m = /^(?:unix:)?path=(\/.*)$/.exec(address);
      if (m !== null) bus.add(path.normalize(m[1]!));
    }
    if (env.GRAPHLOOM_HUB_SOCKET) hub.add(path.resolve(env.GRAPHLOOM_HUB_SOCKET));
  }
  return { docker: [...docker], hub: [...hub], bus: [...bus] };
}

/**
 * The bwrap arguments that hide the sockets of every group not exposed: a socket file that exists is replaced
 * by an empty file (`--ro-bind /dev/null`), the same technique as a sandbox's file masks. A path is
 * resolved through links first, so `/var/run/docker.sock` (with `/var/run` a link to `/run`) and a socket
 * that is itself a link mask the real file; a path that does not exist is skipped.
 */
export function hostSocketMasks(paths: HostSocketPaths, expose: readonly HostSocketGroup[] = []): string[] {
  const masked = new Set<string>();
  for (const group of HOST_SOCKET_GROUPS) {
    if (expose.includes(group)) continue;
    for (const candidate of paths[group]) {
      const real = resolveSocket(candidate);
      if (real !== undefined) masked.add(real);
    }
  }
  return [...masked].flatMap((p) => ["--ro-bind", "/dev/null", p]);
}

function resolveSocket(candidate: string): string | undefined {
  try {
    // Links in the directories and in the socket itself are followed; a missing path throws.
    const real = realpathSync(candidate);
    return lstatSync(real).isDirectory() ? undefined : real;
  } catch {
    return undefined;
  }
}
