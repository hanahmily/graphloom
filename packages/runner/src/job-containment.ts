// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readdir, readFile, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Job containment (docs/design-typescript-core.md, "A job's processes end with it"):
 * everything an executor job starts, including background shells that start their
 * own session (`setsid`, `nohup … &`), is killed when the job settles.
 *
 * Under the run hub each launch has its own cgroup, delegated to the hub's user,
 * and the hub names it to the launch in `GRAPHLOOM_LAUNCH_CGROUP`. A job then runs
 * in a child cgroup of it, `<launch cgroup>/j-<uuid>`: the worker enters it before
 * it executes, so every descendant is in it whatever its session or process group,
 * and settling writes `cgroup.kill` and removes the cgroup.
 *
 * Without that cgroup (a plain `graphloom run`, or a kernel without `cgroup.kill`)
 * the job's environment carries a marker, `GRAPHLOOM_JOB_MARKER=<run>:<token>`,
 * and settling kills every process of the user whose environment holds it. The
 * limit: a process that clears or replaces its environment (`env -i`) is not found.
 */
export const LAUNCH_CGROUP_ENV = "GRAPHLOOM_LAUNCH_CGROUP";
export const JOB_MARKER_ENV = "GRAPHLOOM_JOB_MARKER";

/** How long settling waits for a killed job cgroup to empty before it leaves it to the launch's own cleanup. */
const CGROUP_DRAIN_MS = 5_000;
/** How long one marker sweep may take: a /proc read can stall under memory pressure. */
const MARKER_SWEEP_MS = 5_000;

export interface JobContainmentEnd {
  kind: "cgroup" | "marker";
  /** Processes killed by the marker sweep; for a cgroup, whether it still held processes when the job settled. */
  killed: number;
  /** Why something may be left (a cgroup that did not empty in time, a sweep that timed out). */
  leftover?: string;
}

export interface JobContainment {
  kind: "cgroup" | "marker";
  /** Variables added to the job's environment. */
  env: Record<string, string>;
  /** The command that starts `command args` inside the containment. */
  wrap(command: string, args: readonly string[]): { command: string; args: string[] };
  /** Kills what is left of the job; bounded, never throws. Repeated calls return the first result. */
  end(): Promise<JobContainmentEnd>;
}

/** Live jobs of this process, by marker token and cgroup directory: a leftover sweep leaves them alone. */
const liveTokens = new Set<string>();
const liveCgroups = new Set<string>();

let launchCgroup: Promise<string | undefined> | undefined;

/** Test seam: forget the verified launch cgroup. */
export function resetLaunchCgroupForTests(): void {
  launchCgroup = undefined;
}

/**
 * The launch cgroup this process may create job cgroups under: the one the hub
 * named, and only when this process is in it and may write its children's
 * control files. Undefined otherwise (unmanaged runs, other hosts).
 */
export function usableLaunchCgroup(env: NodeJS.ProcessEnv = process.env, selfCgroup = "/proc/self/cgroup"): Promise<string | undefined> {
  launchCgroup ??= (async () => {
    const named = env[LAUNCH_CGROUP_ENV];
    if (named === undefined || !path.isAbsolute(named) || process.platform !== "linux") return undefined;
    try {
      const line = (await readFile(selfCgroup, "utf8")).split("\n").find((entry) => entry.startsWith("0::"));
      const own = line?.slice(3).trim();
      // This process must be in the named cgroup itself (its path below the cgroup2 mount point).
      if (own === undefined || own === "/" || !path.resolve(named).endsWith(path.resolve(own))) return undefined;
      await access(path.join(named, "cgroup.procs"), constants.W_OK);
      return path.resolve(named);
    } catch {
      return undefined;
    }
  })();
  return launchCgroup;
}

/** Opens the containment of one job of `runId`. */
export async function openJobContainment(runId: string, options: { cgroupParent?: string | undefined } = {}): Promise<JobContainment> {
  const token = randomUUID();
  const marker = `${runId}:${token}`;
  const env = { [JOB_MARKER_ENV]: marker };
  const parent = options.cgroupParent;
  if (parent !== undefined) {
    const directory = path.join(parent, `j-${token}`);
    try {
      await mkdir(directory);
      await access(path.join(directory, "cgroup.procs"), constants.W_OK);
      await access(path.join(directory, "cgroup.kill"), constants.W_OK);
      liveCgroups.add(directory);
      liveTokens.add(token);
      let ended: Promise<JobContainmentEnd> | undefined;
      return {
        kind: "cgroup",
        env,
        // The shell moves itself into the job's cgroup, then becomes the command: nothing of the job runs outside it.
        wrap: (command, args) => ({ command: "/bin/sh", args: ["-c", 'echo 0 > "$0/cgroup.procs" || exit 125; exec "$@"', directory, command, ...args] }),
        end: () =>
          (ended ??= (async () => {
            try {
              const populated = await killCgroup(directory);
              const left = await drainCgroup(directory, CGROUP_DRAIN_MS);
              return { kind: "cgroup" as const, killed: populated ? 1 : 0, ...(left !== undefined ? { leftover: left } : {}) };
            } finally {
              liveCgroups.delete(directory);
              liveTokens.delete(token);
            }
          })()),
      };
    } catch {
      await rmdir(directory).catch(() => undefined);
      // Fall back to the marker below.
    }
  }
  liveTokens.add(token);
  let ended: Promise<JobContainmentEnd> | undefined;
  return {
    kind: "marker",
    env,
    wrap: (command, args) => ({ command, args: [...args] }),
    end: () =>
      (ended ??= (async () => {
        try {
          const swept = await sweepMarked((value) => value === marker);
          return { kind: "marker" as const, killed: swept.killed, ...(swept.timedOut ? { leftover: "the process sweep timed out" } : {}) };
        } finally {
          liveTokens.delete(token);
        }
      })()),
  };
}

/**
 * Kills what jobs of `runId` left behind that no live job of this process owns:
 * populated `j-*` cgroups under the launch cgroup, and processes whose environment
 * carries a marker of the run. Used before a supervisor session starts, so it does
 * not start next to an earlier job's leftovers. Bounded, never throws.
 */
export async function sweepJobLeftovers(runId: string, options: { cgroupParent?: string | undefined } = {}): Promise<{ cgroups: number; processes: number }> {
  let cgroups = 0;
  if (options.cgroupParent !== undefined) {
    let names: string[] = [];
    try {
      names = (await readdir(options.cgroupParent, { withFileTypes: true })).filter((e) => e.isDirectory() && /^j-[a-f0-9-]{36}$/.test(e.name)).map((e) => e.name);
    } catch {
      names = [];
    }
    for (const name of names) {
      const directory = path.join(options.cgroupParent, name);
      if (liveCgroups.has(directory)) continue;
      if (await killCgroup(directory)) cgroups += 1;
      await drainCgroup(directory, CGROUP_DRAIN_MS);
    }
  }
  const prefix = `${runId}:`;
  const swept = await sweepMarked((value) => value.startsWith(prefix) && !liveTokens.has(value.slice(prefix.length)));
  return { cgroups, processes: swept.killed };
}

/** Writes `cgroup.kill`; whether the cgroup held processes. */
async function killCgroup(directory: string): Promise<boolean> {
  const populated = await populatedAt(directory);
  if (populated) await writeFile(path.join(directory, "cgroup.kill"), "1").catch(() => undefined);
  return populated;
}

/** Waits for the cgroup to empty, then removes it; a reason when it is left in place. */
async function drainCgroup(directory: string, limitMs: number): Promise<string | undefined> {
  const deadline = Date.now() + limitMs;
  while (await populatedAt(directory)) {
    if (Date.now() >= deadline) return `job cgroup ${directory} still holds processes ${limitMs} ms after cgroup.kill; the launch's cleanup kills it`;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    await rmdir(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") return `job cgroup ${directory} could not be removed: ${code ?? String(error)}`;
  }
  return undefined;
}

async function populatedAt(directory: string): Promise<boolean> {
  try {
    return /^populated 1$/m.test(await readFile(path.join(directory, "cgroup.events"), "utf8"));
  } catch {
    return false;
  }
}

/** The proc root the marker sweep reads (tests point it at a fake tree). */
let procRoot = "/proc";
/** Test seam: where the marker sweep reads processes, and how it kills them. */
let killProcess = (pid: number): void => {
  process.kill(pid, "SIGKILL");
};
export function setProcForTests(root: string | undefined, kill?: (pid: number) => void): void {
  procRoot = root ?? "/proc";
  killProcess = kill ?? ((pid) => process.kill(pid, "SIGKILL"));
}

/**
 * SIGKILLs every process (not this one) whose environment holds `JOB_MARKER_ENV`
 * with a value `match` accepts, until a pass finds none (at most five passes, so a
 * process forking while it is killed is caught), within MARKER_SWEEP_MS.
 */
async function sweepMarked(match: (value: string) => boolean): Promise<{ killed: number; timedOut: boolean }> {
  if (process.platform !== "linux" && procRoot === "/proc") return { killed: 0, timedOut: false };
  const name = `${JOB_MARKER_ENV}=`;
  let killed = 0;
  const work = (async () => {
    for (let pass = 0; pass < 5; pass += 1) {
      let entries: string[];
      try {
        entries = (await readdir(procRoot)).filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid);
      } catch {
        return;
      }
      let found = 0;
      for (const entry of entries) {
        let environ: string;
        try {
          environ = await readFile(path.join(procRoot, entry, "environ"), "latin1");
        } catch {
          continue; // another user's process, or gone
        }
        const value = environ.split("\0").find((item) => item.startsWith(name))?.slice(name.length);
        if (value === undefined || !match(value)) continue;
        try {
          killProcess(Number(entry));
          found += 1;
        } catch {
          /* gone */
        }
      }
      killed += found;
      if (found === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    work.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), MARKER_SWEEP_MS);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
  return { killed, timedOut };
}
