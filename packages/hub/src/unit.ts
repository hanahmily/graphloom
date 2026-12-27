// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import type { HubLaunchUnit } from "@graphloom/sdk";

/**
 * A launch as a transient systemd user unit (docs/design-hub-run-separation.md §3.1): the names, and the thin wrappers
 * over `systemd-run` and `systemctl --user` the hub drives it with. Both are found on `PATH`, which is how tests put stubs
 * in front of them.
 */

/** `graphloom-launch-<hub id 8>-<launch id>`; the hub id's first 8 hex digits keep two hubs of one user apart. */
export function launchUnitPrefix(hubId: string): string {
  const short = hubId.replace(/^h-/, "").replace(/[^a-f0-9]/g, "").slice(0, 8);
  if (short.length < 8) throw new Error("invalid hub identity for a launch unit name");
  return `graphloom-launch-${short}-`;
}
export function launchUnitName(hubId: string, launchId: string): string {
  if (!/^l-[a-f0-9-]{36}$/.test(launchId)) throw new Error("invalid launch identity");
  return `${launchUnitPrefix(hubId)}${launchId}`;
}
/** The unit record a launch is reserved with, before anything of it exists. */
export function newLaunchUnit(directory: string, hubId: string, launchId: string): HubLaunchUnit {
  let socket = path.join(path.resolve(directory), "launches", launchId, "control.sock");
  // A Unix socket path is limited to 107 bytes: a deep hub directory falls back to a short private path under the runtime directory.
  if (Buffer.byteLength(socket) > 100) {
    const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
    socket = path.join(runtime, "graphloom", "launch", `${hubId.replace(/^h-/, "").slice(0, 8)}-${launchId.slice(2).replace(/-/g, "").slice(0, 12)}.sock`);
  }
  return { name: launchUnitName(hubId, launchId), socket, secret: randomBytes(32).toString("hex") };
}

/**
 * The systemd slice every launch unit runs in. Launches are siblings of `graphloom-hub.service`, not its children, so the
 * service's own MemoryMax/MemoryHigh never bounded them; the slice carries their aggregate limits (docs/design-run-hub.md
 * §6.2). A slice is no child of the service either, so stopping the hub leaves it, and the launches in it, running.
 */
export const LAUNCHES_SLICE = "graphloom-launches.slice";

export interface SystemctlResult { code: number; stdout: string; stderr: string; }
/** The executable `name` is on the hub's own `PATH` (never the launch's, which `systemd-run` carries on). */
function onPath(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    if (directory === "") continue;
    try { accessSync(path.join(directory, name), constants.X_OK); return path.join(directory, name); } catch { /* next */ }
  }
  return undefined;
}
function run(command: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<SystemctlResult> {
  return new Promise((resolve) => {
    const found = onPath(command);
    if (found === undefined) { resolve({ code: 127, stdout: "", stderr: `${command}: not found on PATH` }); return; }
    execFile(found, args, { env: env ?? process.env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error === null) { resolve({ code: 0, stdout, stderr }); return; }
      const code = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 127;
      resolve({ code, stdout, stderr: stderr !== "" ? stderr : String((error as Error).message) });
    });
  });
}
export const systemctl = (args: string[]): Promise<SystemctlResult> => run("systemctl", ["--user", ...args]);

/** What a unit looks like to `systemctl show`. */
export interface UnitState {
  loaded: boolean;
  /** `active`, `activating`, `deactivating`, `reloading` count as running; `inactive`, `failed` do not. */
  active: boolean;
  activeState: string;
  invocationId?: string;
  mainPid?: number;
  /** The control group relative to the cgroup mount, as systemd reports it. */
  controlGroup?: string;
}
export async function showUnit(name: string): Promise<UnitState> {
  const result = await systemctl(["show", "--property=LoadState,ActiveState,InvocationID,MainPID,ControlGroup", name]);
  if (result.code !== 0) throw new Error(`systemctl --user show ${name} failed: ${result.stderr.trim().split("\n")[0] ?? result.code}`);
  const values = new Map<string, string>();
  for (const line of result.stdout.split("\n")) { const at = line.indexOf("="); if (at > 0) values.set(line.slice(0, at), line.slice(at + 1)); }
  const activeState = values.get("ActiveState") ?? "inactive";
  const pid = Number(values.get("MainPID") ?? "0");
  const invocation = values.get("InvocationID") ?? "";
  const group = values.get("ControlGroup") ?? "";
  return {
    loaded: (values.get("LoadState") ?? "not-found") !== "not-found",
    active: ["active", "activating", "deactivating", "reloading"].includes(activeState),
    activeState,
    ...(/^[a-f0-9]{32}$/.test(invocation) ? { invocationId: invocation } : {}),
    ...(Number.isSafeInteger(pid) && pid > 0 ? { mainPid: pid } : {}),
    ...(group.startsWith("/") ? { controlGroup: group } : {}),
  };
}
/** What a slice looks like to `systemctl show`: its configured limits (bytes, null for infinity) and its cgroup. */
export interface SliceState {
  loaded: boolean;
  active: boolean;
  memoryHigh: number | null;
  memoryMax: number | null;
  controlGroup?: string;
}
export async function showSlice(name: string = LAUNCHES_SLICE): Promise<SliceState> {
  const result = await systemctl(["show", "--property=LoadState,ActiveState,MemoryHigh,MemoryMax,ControlGroup", name]);
  if (result.code !== 0) throw new Error(`systemctl --user show ${name} failed: ${result.stderr.trim().split("\n")[0] ?? result.code}`);
  const values = new Map<string, string>();
  for (const line of result.stdout.split("\n")) { const at = line.indexOf("="); if (at > 0) values.set(line.slice(0, at), line.slice(at + 1)); }
  const limit = (key: string): number | null => { const n = Number(values.get(key)); return /^\d+$/.test(values.get(key) ?? "") && Number.isSafeInteger(n) && n < 2 ** 62 ? n : null; };
  const group = values.get("ControlGroup") ?? "";
  return {
    loaded: (values.get("LoadState") ?? "not-found") !== "not-found",
    active: values.get("ActiveState") === "active",
    memoryHigh: limit("MemoryHigh"), memoryMax: limit("MemoryMax"),
    ...(group.startsWith("/") ? { controlGroup: group } : {}),
  };
}
/** The names of this hub's launch units systemd knows, running or not yet collected. */
export async function listLaunchUnits(hubId: string): Promise<string[]> {
  const prefix = launchUnitPrefix(hubId);
  const result = await systemctl(["list-units", "--all", "--no-legend", "--plain", "--full", `${prefix}*`]);
  if (result.code !== 0) throw new Error(`systemctl --user list-units failed: ${result.stderr.trim().split("\n")[0] ?? result.code}`);
  return result.stdout.split("\n").map((line) => line.trim().split(/\s+/)[0] ?? "").filter((name) => name.startsWith(prefix) && name.endsWith(".service")).map((name) => name.slice(0, -".service".length));
}
export async function stopUnit(name: string): Promise<void> {
  const result = await systemctl(["stop", name]);
  // A unit already gone (collected) is stopped.
  if (result.code !== 0 && !/not loaded|not found|does not exist/i.test(result.stderr)) throw new Error(`systemctl --user stop ${name} failed: ${result.stderr.trim().split("\n")[0] ?? result.code}`);
}
export async function killUnit(name: string): Promise<void> {
  const result = await systemctl(["kill", "--kill-whom=all", "--signal=SIGKILL", name]);
  if (result.code !== 0 && !/not loaded|not found|does not exist/i.test(result.stderr)) throw new Error(`systemctl --user kill ${name} failed: ${result.stderr.trim().split("\n")[0] ?? result.code}`);
}

/** The systemd user manager and `systemd-run` this hub needs; the message names what is missing. */
export async function probeSystemd(): Promise<void> {
  const run1 = await run("systemd-run", ["--version"]);
  if (run1.code === 127) throw new Error("the hub needs systemd to run each launch as its own user unit, but systemd-run is not on PATH (install systemd; the hub has no other way to launch runs)");
  const manager = await systemctl(["show-environment"]);
  if (manager.code !== 0) throw new Error(`the hub needs a running systemd user manager to run each launch as its own unit, but systemctl --user cannot reach one (${manager.stderr.trim().split("\n")[0]?.slice(0, 200) ?? `exit ${manager.code}`}); log in with a user session or enable lingering (loginctl enable-linger), and check XDG_RUNTIME_DIR`);
}

/** `systemd-run --user` for a launch's unit. Returns when the unit has started (`Type=exec`). */
export async function startUnit(spec: {
  unit: string; executable: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv;
  memoryHigh: number | null; memoryMax: number | null; stdout: string; stderr: string; timeoutStopSec?: number;
  /** The slice the unit joins; its limits bound all launches together. Absent: systemd's default (the manager's user slice). */
  slice?: string;
}): Promise<void> {
  const names = Object.keys(spec.env).filter((name) => spec.env[name] !== undefined);
  if (names.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) throw new Error("a launch environment variable has an invalid name");
  const args = [
    "--user", `--unit=${spec.unit}`, "--collect", "--quiet",
    ...(spec.slice !== undefined ? [`--slice=${spec.slice}`] : []),
    "--property=Type=exec", "--property=Delegate=yes", "--property=KillMode=control-group", `--property=TimeoutStopSec=${spec.timeoutStopSec ?? 60}`,
    "--property=OOMPolicy=kill", "--property=UMask=0077",
    `--property=MemoryMax=${spec.memoryMax === null ? "infinity" : spec.memoryMax}`, `--property=MemoryHigh=${spec.memoryHigh === null ? "infinity" : spec.memoryHigh}`,
    `--property=StandardOutput=append:${spec.stdout}`, `--property=StandardError=append:${spec.stderr}`,
    ...(spec.cwd !== undefined ? [`--working-directory=${spec.cwd}`] : []),
    // Names only: the value comes from systemd-run's own environment, so no secret appears in argv.
    ...names.map((name) => `--setenv=${name}`),
    "--", spec.executable, ...spec.args,
  ];
  // systemd-run reaches the user manager through the hub's own bus variables; the launch's environment rides along by name.
  const bus: NodeJS.ProcessEnv = {};
  for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) if (process.env[name] !== undefined && spec.env[name] === undefined) bus[name] = process.env[name];
  const result = await run("systemd-run", args, { ...spec.env, ...bus }, 60_000);
  if (result.code !== 0) throw new Error(`systemd-run failed to start ${spec.unit}: ${result.stderr.trim().split("\n")[0]?.slice(0, 300) ?? result.code}`);
}
