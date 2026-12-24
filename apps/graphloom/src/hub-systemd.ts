// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import type { DoctorCheck } from "./doctor.js";

/**
 * The doctor's check that the hub can run each launch as its own systemd user unit (docs/design-hub-run-separation.md
 * §3.1): `systemd-run` and a reachable user manager (`systemctl --user show-environment`). `OOMPolicy=` needs systemd 243;
 * an older one still runs launches, but the hub then writes `memory.oom.group` itself, so that is a warning.
 */
export const SYSTEMD_OOM_POLICY_VERSION = 243;
export const SYSTEMD_CHECK_NAME = "systemd user units";

interface Ran { code: number; stdout: string; stderr: string; }
function onPath(name: string, searchPath: string | undefined): string | undefined {
  for (const directory of (searchPath ?? "").split(":")) {
    if (directory === "") continue;
    try { accessSync(path.join(directory, name), constants.X_OK); return path.join(directory, name); } catch { /* next */ }
  }
  return undefined;
}
function run(name: string, args: string[], env: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve) => {
    const found = onPath(name, env.PATH);
    if (found === undefined) { resolve({ code: 127, stdout: "", stderr: `${name}: not found on PATH` }); return; }
    execFile(found, args, { env, timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error === null) { resolve({ code: 0, stdout, stderr }); return; }
      const code = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
      resolve({ code, stdout, stderr: stderr !== "" ? stderr : error.message });
    });
  });
}

/** The host-section check; `env` is the hub's own environment (its `PATH` and bus variables). */
export async function systemdCheck(env: NodeJS.ProcessEnv = process.env): Promise<DoctorCheck> {
  const fail = (detail: string, fix: string): DoctorCheck => ({ section: "host", name: SYSTEMD_CHECK_NAME, status: "fail", detail, fix });
  const version = await run("systemd-run", ["--version"], env);
  if (version.code !== 0) {
    return fail(version.code === 127 ? "systemd-run is not on the hub's PATH: the hub runs each launch as its own systemd user unit" : `systemd-run --version failed (${version.stderr.trim().split("\n")[0]?.slice(0, 200) ?? `exit ${version.code}`})`,
      "install systemd, and put systemd-run on the hub service's PATH");
  }
  const manager = await run("systemctl", ["--user", "show-environment"], env);
  if (manager.code !== 0) {
    return fail(`no systemd user manager is reachable (systemctl --user show-environment: ${manager.stderr.trim().split("\n")[0]?.slice(0, 200) || `exit ${manager.code}`}); the hub runs each launch as its own systemd user unit`,
      "log in with a user session or run: loginctl enable-linger $USER (and check XDG_RUNTIME_DIR)");
  }
  const number = Number(/^systemd\s+(\d+)/m.exec(version.stdout)?.[1]);
  const first = version.stdout.split("\n")[0]?.trim() || "systemd (version unknown)";
  if (!Number.isFinite(number)) return { section: "host", name: SYSTEMD_CHECK_NAME, status: "pass", detail: `${first}; systemd-run and the user manager answer` };
  if (number < SYSTEMD_OOM_POLICY_VERSION) {
    return { section: "host", name: SYSTEMD_CHECK_NAME, status: "warn", detail: `${first}: OOMPolicy needs systemd ${SYSTEMD_OOM_POLICY_VERSION} or newer, so the hub sets memory.oom.group itself in each launch's cgroup`, fix: "upgrade systemd to 243 or newer" };
  }
  return { section: "host", name: SYSTEMD_CHECK_NAME, status: "pass", detail: `${first}; systemd-run and the user manager answer` };
}
