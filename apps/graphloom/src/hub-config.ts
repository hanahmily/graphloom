// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HubConfig } from "@graphloom/sdk";
import { DEFAULT_HUB_WATCHDOG, DEFAULT_MIN_FREE_DISK_GIB, DEFAULT_LAUNCH_MEMORY_MAX, parseMemorySize } from "@graphloom/hub";

/** The loop evaluator child's `memory.max` unless hub.json sets `loopEvaluatorMemory` (docs/design-loop.md section 14.9). */
export const DEFAULT_LOOP_EVALUATOR_MEMORY = 512 * 1024 * 1024;
/** Evaluator children running at once across all loops, unless hub.json sets `loopEvaluators`. */
export const DEFAULT_LOOP_EVALUATORS = 1;

/** Minutes a block lasts before the hub raises its long-block event, unless hub.json sets `longBlockedMinutes`. */
export const DEFAULT_LONG_BLOCKED_MINUTES = 120;

export interface HubServiceConfig extends HubConfig {
  directory: string;
  socket: string;
  cgroupRoot: string;
  runnerConfig?: string;
  supervisorConfig?: string;
  /**
   * Each launch cgroup's `memory.high` / `memory.max` in bytes (docs/design-run-hub.md §6.2);
   * null (or absent) is `max`, no limit. `loadHubConfig` always sets both: by default
   * 6 GiB, and two thirds of the max (4 GiB).
   */
  launchMemoryHigh?: number | null;
  launchMemoryMax?: number | null;
  /**
   * The service's own MemoryHigh / MemoryMax that `hub service --limits` writes (§9.1);
   * absent: derived from the launch limits and maxConcurrentRuns. null is `infinity`.
   */
  serviceMemoryHigh?: number | null;
  serviceMemoryMax?: number | null;
  /**
   * MemoryHigh / MemoryMax of the slice every launch unit runs in (docs/design-run-hub.md §6.2, §9.1): the launches' aggregate
   * bound, which the service's own limits do not give (launches are units beside the service, not in it). Absent: the first
   * hub start writes them from the service's limits (or the derived ones); null is `infinity`.
   */
  launchesMemoryHigh?: number | null;
  launchesMemoryMax?: number | null;
  /**
   * `memory.max` in bytes of each loop evaluator child's own cgroup (docs/design-loop.md section 14.9); null is `max`, no
   * limit. Absent: DEFAULT_LOOP_EVALUATOR_MEMORY (512 MiB).
   */
  loopEvaluatorMemory?: number | null;
  /** How many evaluator children run at once across all loops, 1 to 8; the rest wait in order. Absent: 1. */
  loopEvaluators?: number;
}

export function hubPaths(env: NodeJS.ProcessEnv = process.env): { directory: string; socket: string; config: string } {
  const home = env.HOME ?? os.homedir();
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
  return {
    directory: path.resolve(env.GRAPHLOOM_HUB_STATE || path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "graphloom", "hub")),
    socket: path.resolve(env.GRAPHLOOM_HUB_SOCKET || path.join(runtime, "graphloom", "hub.sock")),
    config: path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "graphloom", "hub.json"),
  };
}

export async function loadHubConfig(file?: string, env: NodeJS.ProcessEnv = process.env): Promise<HubServiceConfig> {
  const defaults = hubPaths(env);
  const source = path.resolve(file ?? defaults.config);
  let raw: unknown = {};
  try { raw = JSON.parse(await readFile(source, "utf8")); }
  catch (error) { if (file !== undefined || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const value = object(raw, "hub configuration");
  const allowed = new Set(["maxConcurrentRuns", "retry", "pollIntervalMs", "shutdownGraceMs", "directory", "socket", "cgroupRoot", "runnerConfig", "supervisorConfig", "launchMemoryHigh", "launchMemoryMax", "serviceMemoryHigh", "serviceMemoryMax", "launchesMemoryHigh", "launchesMemoryMax", "loopEvaluatorMemory", "loopEvaluators", "watchdog", "minFreeDiskGiB", "diskGateExemptLoops", "longBlockedMinutes"]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`unknown hub configuration field: ${key}`);
  const retry = object(value.retry ?? {}, "hub retry policy");
  for (const key of Object.keys(retry)) if (!["automatic", "maxAutomaticResumes", "maxElapsedMs", "baseDelayMs", "maxDelayMs"].includes(key)) throw new Error(`unknown hub retry field: ${key}`);
  if (retry.automatic !== undefined && typeof retry.automatic !== "boolean") throw new Error("retry.automatic must be boolean");
  const watchdog = object(value.watchdog ?? {}, "hub watchdog");
  for (const key of Object.keys(watchdog)) if (!["ownerExitGraceMs", "memoryPressureMs", "memoryPressureFullPercent"].includes(key)) throw new Error(`unknown hub watchdog field: ${key}`);
  const resolve = (v: unknown, fallback?: string): string => {
    if (v === undefined && fallback !== undefined) return fallback;
    if (typeof v !== "string" || !v || v.includes("\0")) throw new Error("hub paths must be nonempty strings");
    return path.resolve(path.dirname(source), v);
  };
  const launchMemoryMax = value.launchMemoryMax === undefined ? DEFAULT_LAUNCH_MEMORY_MAX : parseMemorySize(value.launchMemoryMax, "launchMemoryMax");
  const config: HubServiceConfig = {
    maxConcurrentRuns: integer(value.maxConcurrentRuns ?? 2, "maxConcurrentRuns", 0, 1024),
    retry: {
      automatic: retry.automatic !== false,
      maxAutomaticResumes: integer(retry.maxAutomaticResumes ?? 5, "maxAutomaticResumes", 0, 10_000),
      maxElapsedMs: integer(retry.maxElapsedMs ?? 86_400_000, "maxElapsedMs", 1, Number.MAX_SAFE_INTEGER),
      baseDelayMs: integer(retry.baseDelayMs ?? 30_000, "baseDelayMs", 1, 86_400_000),
      maxDelayMs: integer(retry.maxDelayMs ?? 1_800_000, "maxDelayMs", 1, 86_400_000),
    },
    pollIntervalMs: integer(value.pollIntervalMs ?? 5000, "pollIntervalMs", 100, 60_000),
    shutdownGraceMs: integer(value.shutdownGraceMs ?? 60_000, "shutdownGraceMs", 100, 3_600_000),
    // docs/design-run-hub.md §6.3; 0 turns a check off.
    watchdog: {
      ownerExitGraceMs: integer(watchdog.ownerExitGraceMs ?? DEFAULT_HUB_WATCHDOG.ownerExitGraceMs, "watchdog.ownerExitGraceMs", 0, 7 * 86_400_000),
      memoryPressureMs: integer(watchdog.memoryPressureMs ?? DEFAULT_HUB_WATCHDOG.memoryPressureMs, "watchdog.memoryPressureMs", 0, 7 * 86_400_000),
      memoryPressureFullPercent: integer(watchdog.memoryPressureFullPercent ?? DEFAULT_HUB_WATCHDOG.memoryPressureFullPercent, "watchdog.memoryPressureFullPercent", 1, 100),
    },
    // docs/design-run-hub.md §6.4; 0 turns the launch gate off.
    minFreeDiskGiB: number(value.minFreeDiskGiB ?? DEFAULT_MIN_FREE_DISK_GIB, "minFreeDiskGiB", 0, 1_000_000),
    // docs/design-run-hub.md §8.1; 0 turns the long-block event off.
    longBlockedMinutes: integer(value.longBlockedMinutes ?? DEFAULT_LONG_BLOCKED_MINUTES, "longBlockedMinutes", 0, 525_600),
    diskGateExemptLoops: names(value.diskGateExemptLoops ?? [], "diskGateExemptLoops"),
    directory: resolve(value.directory, defaults.directory),
    socket: resolve(value.socket, defaults.socket),
    cgroupRoot: resolve(value.cgroupRoot, await currentCgroup()),
    ...(value.runnerConfig !== undefined ? { runnerConfig: resolve(value.runnerConfig) } : {}),
    ...(value.supervisorConfig !== undefined ? { supervisorConfig: resolve(value.supervisorConfig) } : {}),
    launchMemoryMax,
    // Two thirds of the max by default (4 GiB of 6 GiB): the kernel throttles and reclaims before it kills.
    launchMemoryHigh: value.launchMemoryHigh !== undefined ? parseMemorySize(value.launchMemoryHigh, "launchMemoryHigh") : launchMemoryMax === null ? null : Math.floor(launchMemoryMax * 2 / 3),
    ...(value.serviceMemoryHigh !== undefined ? { serviceMemoryHigh: parseMemorySize(value.serviceMemoryHigh, "serviceMemoryHigh") } : {}),
    ...(value.serviceMemoryMax !== undefined ? { serviceMemoryMax: parseMemorySize(value.serviceMemoryMax, "serviceMemoryMax") } : {}),
    ...(value.launchesMemoryHigh !== undefined ? { launchesMemoryHigh: parseMemorySize(value.launchesMemoryHigh, "launchesMemoryHigh") } : {}),
    ...(value.launchesMemoryMax !== undefined ? { launchesMemoryMax: parseMemorySize(value.launchesMemoryMax, "launchesMemoryMax") } : {}),
    loopEvaluatorMemory: value.loopEvaluatorMemory === undefined ? DEFAULT_LOOP_EVALUATOR_MEMORY : parseMemorySize(value.loopEvaluatorMemory, "loopEvaluatorMemory"),
    loopEvaluators: integer(value.loopEvaluators ?? DEFAULT_LOOP_EVALUATORS, "loopEvaluators", 1, 8),
  };
  // A launchMemoryHigh above launchMemoryMax never throttles: the kernel kills first.
  if (config.launchMemoryHigh != null && config.launchMemoryMax != null && config.launchMemoryHigh > config.launchMemoryMax) throw new Error("launchMemoryHigh must not exceed launchMemoryMax");
  if (config.serviceMemoryHigh != null && config.serviceMemoryMax != null && config.serviceMemoryHigh > config.serviceMemoryMax) throw new Error("serviceMemoryHigh must not exceed serviceMemoryMax");
  if (config.launchesMemoryHigh != null && config.launchesMemoryMax != null && config.launchesMemoryHigh > config.launchesMemoryMax) throw new Error("launchesMemoryHigh must not exceed launchesMemoryMax");
  if (config.retry.maxDelayMs < config.retry.baseDelayMs) throw new Error("maxDelayMs must be at least baseDelayMs");
  if (Buffer.byteLength(config.socket) > 100) throw new Error("hub socket path exceeds 100 bytes; choose a shorter socket path");
  return config;
}

async function currentCgroup(): Promise<string> {
  const line = (await readFile("/proc/self/cgroup", "utf8")).split("\n").find((v) => v.startsWith("0::"));
  if (line === undefined) throw new Error("the hub needs Linux cgroup v2 and a delegated subtree");
  return path.join("/sys/fs/cgroup", line.slice(3));
}

export function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

export function integer(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
  return value;
}

export function number(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new Error(`${label} must be a number from ${min} to ${max}`);
  return value;
}

function names(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))) throw new Error(`${label} must be a list of loop names`);
  return [...new Set(value as string[])];
}
