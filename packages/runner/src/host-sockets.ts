// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * The host sockets a bwrap-confined job cannot reach unless the operator exposes the group
 * (runner config `confinement.exposeHostSockets`). A Unix socket is reached through the filesystem, not the
 * network namespace, so `--ro-bind / /` leaves each one usable: the Docker daemon (root-equivalent for the
 * `docker` group) and the hub's control socket (archive, purge, cancel as the operator). The `bus` group is the session
 * and system buses and systemd's private sockets: a job that reaches them starts a unit under the user's systemd manager,
 * which runs outside the sandbox, so they are a full escape. The `agents` group is the credential agents: gpg-agent
 * (with its ssh, extra and browser sockets), dirmngr and keyboxd, and ssh-agent. (Abstract sockets,
 * `unix:abstract=`, live in the network namespace and cannot be masked by a file mask.)
 */
export const HOST_SOCKET_GROUPS = ["docker", "hub", "bus", "agents"] as const;
export type HostSocketGroup = (typeof HOST_SOCKET_GROUPS)[number];

export type HostSocketList = Readonly<Record<HostSocketGroup, readonly string[]>>;

/**
 * The candidates of each group, whether or not they exist. `files` are masked one by one (a socket whose
 * directory also holds things a job needs); `dirs` hold nothing but sockets and their state, and are masked as a
 * whole, so a socket created or replaced there during the job stays hidden too.
 */
export interface HostSocketPaths {
  readonly files: HostSocketList;
  readonly dirs: HostSocketList;
}

const GPG_SOCKETS = ["S.gpg-agent", "S.gpg-agent.ssh", "S.gpg-agent.extra", "S.gpg-agent.browser", "S.dirmngr", "S.keyboxd"];

/**
 * The well-known socket paths of each group, whether or not they exist: the fixed system locations, the
 * per-user locations (rootless Docker and Podman under `$XDG_RUNTIME_DIR`, else `/run/user/<uid>`), and the
 * paths the environment names (`DOCKER_HOST` when it is a `unix://` path; `GRAPHLOOM_HUB_SOCKET`, which a run
 * the hub launches carries, and the hub's default location; `SSH_AUTH_SOCK`; `GNUPGHOME`). Every environment in
 * `envs` contributes, so a job's own variables and the runner's are both covered.
 *
 * A directory is listed only where it holds nothing a job needs: `/run/docker`, `/run/containerd`, `/run/podman`,
 * `/run/dbus`, the per-user `docker`, `podman`, `gnupg` and `graphloom` directories, and a `/tmp/ssh-*` agent directory.
 * `/run` itself, `/run/systemd` and `<runtime>/systemd` (name resolution, units) are not, so the sockets there stay
 * file masks, and a path an environment variable names is always a file mask.
 */
export function hostSocketPaths(
  envs: readonly NodeJS.ProcessEnv[],
  uid: number | undefined = process.getuid?.(),
  homes: readonly string[] = [],
): HostSocketPaths {
  const runtimes = new Set<string>();
  if (uid !== undefined) runtimes.add(`/run/user/${uid}`);
  for (const env of envs) if (env.XDG_RUNTIME_DIR) runtimes.add(path.resolve(env.XDG_RUNTIME_DIR));
  const homeDirs = new Set<string>(homes.map((h) => path.resolve(h)));
  for (const env of envs) if (env.HOME && path.isAbsolute(env.HOME)) homeDirs.add(path.resolve(env.HOME));
  const files: Record<HostSocketGroup, Set<string>> = {
    docker: new Set(["/run/docker.sock", "/var/run/docker.sock", "/run/containerd/containerd.sock", "/run/podman/podman.sock"]),
    hub: new Set(),
    bus: new Set(["/run/dbus/system_bus_socket", "/run/systemd/private"]),
    agents: new Set(),
  };
  const dirs: Record<HostSocketGroup, Set<string>> = {
    docker: new Set(["/run/docker", "/run/containerd", "/run/podman"]),
    hub: new Set(),
    bus: new Set(["/run/dbus"]),
    agents: new Set(),
  };
  for (const lxd of ["/run/lxd-installer.socket", "/var/lib/lxd/unix.socket", "/var/snap/lxd/common/lxd/unix.socket"]) files.docker.add(lxd);
  for (const runtime of runtimes) {
    files.bus.add(path.join(runtime, "bus"));
    files.bus.add(path.join(runtime, "systemd", "private"));
    files.docker.add(path.join(runtime, "docker.sock"));
    files.docker.add(path.join(runtime, "podman", "podman.sock"));
    for (const d of ["docker", "podman"]) dirs.docker.add(path.join(runtime, d));
    dirs.hub.add(path.join(runtime, "graphloom"));
    dirs.agents.add(path.join(runtime, "gnupg"));
    for (const f of ["openssh_agent", "ssh-agent.socket", path.join("keyring", "ssh"), path.join("gcr", "ssh")]) files.agents.add(path.join(runtime, f));
  }
  const gnupgHomes = new Set<string>([...homeDirs].map((h) => path.join(h, ".gnupg")));
  for (const env of envs) {
    if (env.GNUPGHOME && path.isAbsolute(env.GNUPGHOME)) gnupgHomes.add(path.resolve(env.GNUPGHOME));
    const host = env.DOCKER_HOST;
    if (host !== undefined && host.startsWith("unix://") && host.length > "unix://".length) {
      const p = host.slice("unix://".length);
      if (path.isAbsolute(p)) files.docker.add(path.normalize(p));
    }
    for (const address of (env.DBUS_SESSION_BUS_ADDRESS ?? "").split(/[;,]/)) {
      const m = /^(?:unix:)?path=(\/.*)$/.exec(address);
      if (m !== null) files.bus.add(path.normalize(m[1]!));
    }
    if (env.GRAPHLOOM_HUB_SOCKET) files.hub.add(path.resolve(env.GRAPHLOOM_HUB_SOCKET));
    const agent = env.SSH_AUTH_SOCK;
    if (agent && path.isAbsolute(agent)) {
      const p = path.normalize(agent);
      files.agents.add(p);
      // ssh-agent's own `/tmp/ssh-XXXX/agent.<pid>`: a directory made for the one socket.
      if (/^\/tmp\/ssh-[A-Za-z0-9]+$/.test(path.dirname(p))) dirs.agents.add(path.dirname(p));
    }
  }
  for (const home of gnupgHomes) for (const name of GPG_SOCKETS) files.agents.add(path.join(home, name));
  const out = (m: Record<HostSocketGroup, Set<string>>): HostSocketList => ({ docker: [...m.docker], hub: [...m.hub], bus: [...m.bus], agents: [...m.agents] });
  return { files: out(files), dirs: out(dirs) };
}

/**
 * The bwrap arguments that hide the sockets of every group not exposed. A directory that exists is replaced by
 * an empty read-only tmpfs (so a socket the host creates or replaces there later is hidden as well); a socket
 * file that exists is replaced by an empty file (`--ro-bind /dev/null`), the same technique as a sandbox's
 * file masks. A path is resolved through links first, so `/var/run/docker.sock` (with `/var/run` a link to
 * `/run`) and a socket that is itself a link mask the real file; a path that does not exist is skipped.
 *
 * A directory that holds, or sits under, one of `keep` (the job's writable paths, read paths, working
 * directory and declared binds) is not hidden: the sockets inside it are masked one by one instead. Files
 * under a masked directory are not masked again.
 */
export function hostSocketMasks(paths: HostSocketPaths, expose: readonly HostSocketGroup[] = [], keep: readonly string[] = []): string[] {
  // What another group's exposure leaves reachable is kept as well: a directory holding it is not hidden whole.
  const exposed = new Set<string>();
  for (const group of expose) {
    for (const candidate of paths.files[group] ?? []) exposed.add(realOrSame(candidate));
    for (const candidate of paths.dirs[group] ?? []) exposed.add(realOrSame(candidate));
  }
  const kept = [...keep.flatMap((k) => [path.resolve(k), realOrSame(path.resolve(k))]), ...exposed];
  const maskedDirs = new Set<string>();
  const maskedFiles = new Set<string>();
  for (const group of HOST_SOCKET_GROUPS) {
    if (expose.includes(group)) continue;
    for (const candidate of paths.dirs[group]) {
      const real = resolveDirectory(candidate);
      if (real === undefined) continue;
      if (kept.some((k) => under(k, real) || under(real, k))) {
        for (const socket of socketsIn(real)) maskedFiles.add(socket);
      } else {
        maskedDirs.add(real);
      }
      // A link in the directory to a socket outside it: the target is masked too.
      for (const target of linkTargetsOutside(real)) maskedFiles.add(target);
    }
    for (const candidate of paths.files[group]) {
      const real = resolveSocket(candidate);
      if (real !== undefined) maskedFiles.add(real);
    }
  }
  const dirs = [...maskedDirs].filter((d) => ![...maskedDirs].some((o) => o !== d && under(d, o)));
  const files = [...maskedFiles].filter((f) => !dirs.some((d) => under(f, d)) && !exposed.has(f));
  return [...dirs.flatMap((d) => ["--tmpfs", d, "--remount-ro", d]), ...files.flatMap((f) => ["--ro-bind", "/dev/null", f])];
}

function under(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function realOrSame(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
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

function resolveDirectory(candidate: string): string | undefined {
  try {
    const real = realpathSync(candidate);
    return real !== "/" && lstatSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** The sockets below `dir` (a few levels), for a directory that cannot be hidden whole. */
function socketsIn(dir: string, depth = 3): string[] {
  const found: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isSocket()) found.push(p);
    else if (entry.isDirectory() && depth > 0) found.push(...socketsIn(p, depth - 1));
  }
  return found;
}

/** The real, non-directory targets outside `dir` of the links below it (a few levels). */
function linkTargetsOutside(dir: string, depth = 3): string[] {
  const found: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = resolveSocket(p);
      if (target !== undefined && !under(target, dir)) found.push(target);
    } else if (entry.isDirectory() && depth > 0) found.push(...linkTargetsOutside(p, depth - 1));
  }
  return found;
}
