// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChildExecutorRunner, createScriptedRunner } from "./index.js";
import { JOB_MARKER_ENV, launchMemoryPressure, openJobContainment, resetLaunchCgroupForTests, sweepJobLeftovers, usableLaunchCgroup } from "./job-containment.js";

/** The fake cgroup root: a directory made under it gets the control files the kernel would give it. */
const fake = vi.hoisted(() => ({ root: "" }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: async (file: string, options?: Parameters<typeof actual.mkdir>[1]) => {
      const made = await actual.mkdir(file, options);
      if (fake.root !== "" && path.dirname(file) === fake.root) {
        for (const [name, value] of [["cgroup.procs", ""], ["cgroup.kill", ""], ["cgroup.events", "populated 1\nfrozen 0\n"]] as const) await actual.writeFile(path.join(file, name), value);
      }
      return made;
    },
  };
});

const here = path.dirname(fileURLToPath(import.meta.url));
const workerModule = path.join(here, "../dist/executor-worker.js");
const fixture = path.join(here, "../test/fixtures/background-child-executor.mjs");

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers signal 0 until it is reaped; it runs nothing.
  try {
    return !/^\S+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

const folders: string[] = [];
const pids: number[] = [];
afterEach(async () => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  resetLaunchCgroupForTests();
  fake.root = "";
});

async function waitFor(check: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
}

describe.runIf(process.platform === "linux")("job containment", () => {
  it("kills a background child in its own session when the job settles (marker sweep, no launch cgroup)", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gl-job-containment-"));
    folders.push(dir);
    const runner = createChildExecutorRunner({ entryModule: fixture, executorIds: ["acme.bg/leave-child"], fallback: createScriptedRunner({ jobs: [] }), workerModule });
    const result = await runner.runJob(
      { stageId: "s", kind: "agent", purpose: "work", instruction: "x", executor: { id: "acme.bg/leave-child" }, input: {} },
      { runId: `run-${path.basename(dir)}`, operationId: "op", generation: 1, worktreePath: dir, artifactDir: dir },
    );
    expect(result.status).toBe("ok");
    const pid = Number(await readFile(path.join(dir, "child.pid"), "utf8"));
    pids.push(pid);
    // Killed before the job settled; at most it waits to be reaped by init.
    expect(await waitFor(() => !alive(pid), 2000)).toBe(true);
  });

  it("sweeps only the run's leftovers, never a live job's processes", async () => {
    const live = await openJobContainment("run-a");
    const start = (marker: string) => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: { ...process.env, [JOB_MARKER_ENV]: marker } });
      child.unref();
      pids.push(child.pid!);
      return child.pid!;
    };
    const ofLive = start(live.env[JOB_MARKER_ENV]!);
    const leftover = start("run-a:00000000-0000-4000-8000-000000000000");
    const otherRun = start("run-b:00000000-0000-4000-8000-000000000001");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const swept = await sweepJobLeftovers("run-a");
    expect(swept.processes).toBeGreaterThanOrEqual(1);
    expect(await waitFor(() => !alive(leftover))).toBe(true);
    expect(alive(ofLive)).toBe(true);
    expect(alive(otherRun)).toBe(true);
    expect((await live.end()).kind).toBe("marker");
    expect(await waitFor(() => !alive(ofLive))).toBe(true);
    expect(alive(otherRun)).toBe(true);
  });

  it("runs a job in a child cgroup of the launch cgroup and kills and removes it at the end", async () => {
    // A fake cgroup tree: the test plays the kernel, emptying the cgroup once cgroup.kill is written.
    const launch = await mkdtemp(path.join(os.tmpdir(), "gl-launch-cgroup-"));
    folders.push(launch);
    await writeFile(path.join(launch, "cgroup.procs"), "");
    const own = (await readFile("/proc/self/cgroup", "utf8")).split("\n").find((l) => l.startsWith("0::"))!.slice(3);
    // usableLaunchCgroup needs this process to be in the named cgroup: a fake /proc/self/cgroup names the fake one.
    const self = path.join(launch, "self-cgroup");
    await writeFile(self, `0::${launch}\n`);
    expect(own.length).toBeGreaterThan(0);
    fake.root = launch;
    expect(await usableLaunchCgroup({ GRAPHLOOM_LAUNCH_CGROUP: path.join(launch, "elsewhere") }, self)).toBeUndefined();
    resetLaunchCgroupForTests();
    const parent = await usableLaunchCgroup({ GRAPHLOOM_LAUNCH_CGROUP: launch }, self);
    expect(parent).toBe(launch);
    const job = await openJobContainment("run-c", { cgroupParent: launch });
    expect(job.kind).toBe("cgroup");
    const wrapped = job.wrap("/usr/bin/true", ["a"]);
    expect(wrapped.command).toBe("/bin/sh");
    const directory = wrapped.args[2]!;
    expect(path.dirname(directory)).toBe(launch);
    expect(wrapped.args.slice(3)).toEqual(["/usr/bin/true", "a"]);
    const kernel = setInterval(() => {
      void readFile(path.join(directory, "cgroup.kill"), "utf8").then(async (text) => {
        if (text === "1") {
          // An empty cgroup's control files vanish with it; the fake removes them so rmdir succeeds,
          // cgroup.events (whose absence reads as empty) last, so the runner never finds it empty with files left.
          for (const name of ["cgroup.kill", "cgroup.procs"]) await rm(path.join(directory, name), { force: true });
          await rm(path.join(directory, "cgroup.events"), { force: true });
        }
      }, () => undefined);
    }, 10);
    try {
      const end = await job.end();
      expect(end).toMatchObject({ kind: "cgroup", killed: 1 });
      expect(end.leftover).toBeUndefined();
      await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      clearInterval(kernel);
    }
  });

  it("falls back to the marker when the job cgroup cannot be made", async () => {
    const missing = path.join(os.tmpdir(), "gl-no-such-cgroup", "deeper");
    const job = await openJobContainment("run-d", { cgroupParent: missing });
    expect(job.kind).toBe("marker");
    expect(job.wrap("/x", ["y"])).toEqual({ command: "/x", args: ["y"] });
    expect((await job.end()).kind).toBe("marker");
  });

  it("reads the launch cgroup's memory pressure", async () => {
    const launch = await mkdtemp(path.join(os.tmpdir(), "gl-launch-pressure-"));
    folders.push(launch);
    await writeFile(path.join(launch, "memory.events"), "low 0\nhigh 812\nmax 0\noom 0\noom_kill 0\n");
    await writeFile(path.join(launch, "memory.current"), "3930000000\n");
    await writeFile(path.join(launch, "memory.high"), "2500000000\n");
    await writeFile(path.join(launch, "memory.pressure"), "some avg10=97.00 avg60=96.10 avg300=90.00 total=1\nfull avg10=95.00 avg60=94.25 avg300=88.00 total=1\n");
    expect(await launchMemoryPressure(launch)).toEqual({ cgroup: launch, current: 3930000000, high: 2500000000, highEvents: 812, fullAvg60: 94.25, underPressure: true });
    await writeFile(path.join(launch, "memory.current"), "1000000000\n");
    await writeFile(path.join(launch, "memory.pressure"), "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n");
    expect((await launchMemoryPressure(launch))?.underPressure).toBe(false);
    expect(await launchMemoryPressure(path.join(launch, "missing"))).toBeUndefined();
  });

  it("before a supervisor turn, kills the job cgroups no live job owns and leaves a live job's", async () => {
    const launch = await mkdtemp(path.join(os.tmpdir(), "gl-launch-sweep-"));
    folders.push(launch);
    fake.root = launch;
    const live = await openJobContainment("run-e", { cgroupParent: launch });
    const liveDir = live.wrap("/x", []).args[2]!;
    // A job cgroup an earlier controller of the launch left, still holding processes.
    const left = path.join(launch, "j-00000000-0000-4000-8000-000000000002");
    await mkdir(left);
    const kernel = setInterval(() => {
      void readFile(path.join(left, "cgroup.kill"), "utf8").then(async (text) => {
        if (text === "1") for (const name of ["cgroup.kill", "cgroup.procs", "cgroup.events"]) await rm(path.join(left, name), { force: true });
      }, () => undefined);
    }, 10);
    try {
      expect(await sweepJobLeftovers("run-e", { cgroupParent: launch, processes: false })).toEqual({ cgroups: 1, processes: 0 });
      await expect(stat(left)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(path.join(liveDir, "cgroup.kill"), "utf8")).toBe("");
    } finally {
      clearInterval(kernel);
    }
  });
});
