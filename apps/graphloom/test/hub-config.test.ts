// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubPaths, loadHubConfig } from "../src/hub-config.js";
const folders: string[] = [];
afterEach(async () => { for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }); });
async function config(value: unknown) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "gl-hub-config-")); folders.push(directory);
  const file = path.join(directory, "hub.json"); await writeFile(file, JSON.stringify(value)); return { directory, file };
}

describe("hub configuration", () => {
  it("resolves private local paths and permits zero admission with bounded retry policy", async () => {
    const { directory, file } = await config({ directory: "state", socket: "hub.sock", cgroupRoot: "delegated", maxConcurrentRuns: 0, runnerConfig: "runner.json", retry: { automatic: false, maxAutomaticResumes: 0 } });
    const loaded = await loadHubConfig(file);
    expect(loaded).toMatchObject({ directory: path.join(directory, "state"), socket: path.join(directory, "hub.sock"), cgroupRoot: path.join(directory, "delegated"), maxConcurrentRuns: 0, runnerConfig: path.join(directory, "runner.json"), retry: { automatic: false, maxAutomaticResumes: 0 } });
  });
  it.each([
    { remote: "0.0.0.0" }, { maxConcurrentRuns: "3" }, { maxConcurrentRuns: -1 }, { retry: { extra: true } },
    { retry: { automatic: "false" } }, { retry: { baseDelayMs: 5000, maxDelayMs: 1000 } },
    { pollIntervalMs: 0 }, { socket: "x".repeat(150) }, { directory: "bad\0path" }, [], null,
  ])("rejects invalid settings %j", async value => {
    const { file } = await config(value); await expect(loadHubConfig(file)).rejects.toThrow();
  });
  it("holds launches below minFreeDiskGiB free disk: 10 by default, any number from hub.json, 0 turns it off", async () => {
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated" })).file)).toMatchObject({ minFreeDiskGiB: 10 });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", minFreeDiskGiB: 25.5 })).file)).toMatchObject({ minFreeDiskGiB: 25.5 });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", minFreeDiskGiB: 0 })).file)).toMatchObject({ minFreeDiskGiB: 0 });
    for (const minFreeDiskGiB of [-1, "10", 1e9]) await expect(loadHubConfig((await config({ cgroupRoot: "delegated", minFreeDiskGiB })).file)).rejects.toThrow(/minFreeDiskGiB/);
  });
  it("raises the long-block event after longBlockedMinutes: 120 by default, 0 turns it off", async () => {
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated" })).file)).toMatchObject({ longBlockedMinutes: 120 });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", longBlockedMinutes: 30 })).file)).toMatchObject({ longBlockedMinutes: 30 });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", longBlockedMinutes: 0 })).file)).toMatchObject({ longBlockedMinutes: 0 });
    for (const longBlockedMinutes of [-1, 1.5, "120", 1e9]) await expect(loadHubConfig((await config({ cgroupRoot: "delegated", longBlockedMinutes })).file)).rejects.toThrow(/longBlockedMinutes/);
  });
  it("exempts the named loops from the free-disk gate; none by default", async () => {
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated" })).file)).toMatchObject({ diskGateExemptLoops: [] });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", diskGateExemptLoops: ["hub-housekeeping", "hub-housekeeping"] })).file)).toMatchObject({ diskGateExemptLoops: ["hub-housekeeping"] });
    for (const diskGateExemptLoops of ["hub-housekeeping", [1], ["bad name"]]) await expect(loadHubConfig((await config({ cgroupRoot: "delegated", diskGateExemptLoops })).file)).rejects.toThrow(/diskGateExemptLoops/);
  });
  it("watches launches with the default thresholds; hub.json sets them, 0 turns a check off", async () => {
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated" })).file)).toMatchObject({ watchdog: { ownerExitGraceMs: 120_000, memoryPressureMs: 600_000, memoryPressureFullPercent: 50 } });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", watchdog: { ownerExitGraceMs: 0, memoryPressureFullPercent: 80 } })).file)).toMatchObject({ watchdog: { ownerExitGraceMs: 0, memoryPressureMs: 600_000, memoryPressureFullPercent: 80 } });
    for (const bad of [{ watchdog: { extra: 1 } }, { watchdog: { memoryPressureMs: -1 } }, { watchdog: { memoryPressureFullPercent: 0 } }, { watchdog: { memoryPressureFullPercent: 101 } }, { watchdog: [] }]) {
      await expect(loadHubConfig((await config({ cgroupRoot: "delegated", ...bad })).file), JSON.stringify(bad)).rejects.toThrow();
    }
  });
  it("limits the loop evaluator child to 512 MiB and one at a time by default; hub.json sets both", async () => {
    const MiB = 1024 ** 2;
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated" })).file)).toMatchObject({ loopEvaluatorMemory: 512 * MiB, loopEvaluators: 1 });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", loopEvaluatorMemory: "1G", loopEvaluators: 3 })).file)).toMatchObject({ loopEvaluatorMemory: 1024 * MiB, loopEvaluators: 3 });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", loopEvaluatorMemory: "max" })).file)).toMatchObject({ loopEvaluatorMemory: null });
    for (const bad of [{ loopEvaluatorMemory: "64M" }, { loopEvaluatorMemory: "lots" }, { loopEvaluators: 0 }, { loopEvaluators: 9 }, { loopEvaluators: "2" }]) {
      await expect(loadHubConfig((await config({ cgroupRoot: "delegated", ...bad })).file), JSON.stringify(bad)).rejects.toThrow();
    }
  });
  it("limits each launch's memory by default (4 GiB high, 6 GiB max) and takes sizes, bytes or max", async () => {
    const GiB = 1024 ** 3;
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated" })).file)).toMatchObject({ launchMemoryHigh: 4 * GiB, launchMemoryMax: 6 * GiB });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", launchMemoryMax: "12G" })).file)).toMatchObject({ launchMemoryHigh: 8 * GiB, launchMemoryMax: 12 * GiB });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", launchMemoryHigh: 3 * GiB, launchMemoryMax: "3.5G", serviceMemoryHigh: "10G", serviceMemoryMax: "max" })).file))
      .toMatchObject({ launchMemoryHigh: 3 * GiB, launchMemoryMax: 3.5 * GiB, serviceMemoryHigh: 10 * GiB, serviceMemoryMax: null });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", launchMemoryMax: "max" })).file)).toMatchObject({ launchMemoryHigh: null, launchMemoryMax: null });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated", launchesMemoryHigh: "6G", launchesMemoryMax: "8G" })).file)).toMatchObject({ launchesMemoryHigh: 6 * GiB, launchesMemoryMax: 8 * GiB });
    expect(await loadHubConfig((await config({ cgroupRoot: "delegated" })).file)).not.toHaveProperty("launchesMemoryMax");
    for (const value of [{ launchesMemoryHigh: "9G", launchesMemoryMax: "8G" }, { launchMemoryHigh: "8G", launchMemoryMax: "6G" }, { launchMemoryMax: "lots" }, { launchMemoryMax: "1M" }, { serviceMemoryHigh: "9G", serviceMemoryMax: "8G" }]) {
      await expect(loadHubConfig((await config({ cgroupRoot: "delegated", ...value })).file)).rejects.toThrow(/Memory/);
    }
  });
  it("uses explicit XDG/environment paths without borrowing the real operator home", () => {
    expect(hubPaths({ HOME: "/private", XDG_RUNTIME_DIR: "/runtime", XDG_STATE_HOME: "/state", XDG_CONFIG_HOME: "/config" })).toEqual({ directory: "/state/graphloom/hub", socket: "/runtime/graphloom/hub.sock", config: "/config/graphloom/hub.json" });
    expect(hubPaths({ HOME: "/private", GRAPHLOOM_HUB_STATE: "/override-state", GRAPHLOOM_HUB_SOCKET: "/override.sock" }).socket).toBe("/override.sock");
  });
});
