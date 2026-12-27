// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Test support: stub `systemd-run` and `systemctl` executables for a directory on `PATH`, with a fake unit table (one JSON
 * file per unit), as the install tests stub `gh` (docs/design-hub-run-separation.md §5). `systemd-run` starts the command
 * as a detached process and records it; `systemctl` reads the table (a unit whose process ended is collected, as
 * `--collect` does). Tests never reach a real user manager.
 */
const SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const dir = process.env.FAKE_SYSTEMD_DIR;
const [tool, ...argv] = process.argv.slice(2);
const units = path.join(dir, "units");
const file = (name) => path.join(units, name + ".json");
const log = (line) => fs.appendFileSync(path.join(dir, "calls.log"), line + "\n");
log(tool + " " + argv.join(" "));
function alive(pid) {
  try { const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8"); return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z"; } catch { return false; }
}
function read(name) {
  try {
    const record = JSON.parse(fs.readFileSync(file(name), "utf8"));
    if (alive(record.pid)) return record;
    fs.rmSync(file(name), { force: true });
  } catch {}
  return undefined;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function main() {
  fs.mkdirSync(units, { recursive: true });
  if (tool === "systemd-run") {
    if (argv.includes("--version")) { console.log("systemd 255 (fake)"); return 0; }
    if (fs.existsSync(path.join(dir, "no-manager"))) { console.error("Failed to connect to bus: No medium found"); return 1; }
    const split = argv.indexOf("--");
    const options = argv.slice(0, split), command = argv.slice(split + 1);
    const opt = (prefix) => options.filter((o) => o.startsWith(prefix)).map((o) => o.slice(prefix.length));
    const name = opt("--unit=")[0];
    if (read(name)) { console.error("Unit " + name + ".service was already loaded or has a fragment file."); return 1; }
    const append = (key) => { const v = opt("--property=" + key + "=append:")[0]; return v === undefined ? "ignore" : fs.openSync(v, "a"); };
    const env = {};
    for (const n of opt("--setenv=")) if (process.env[n] !== undefined) env[n] = process.env[n];
    const invocation = crypto.randomBytes(16).toString("hex");
    env.INVOCATION_ID = invocation;
    const child = spawn(command[0], command.slice(1), { cwd: opt("--working-directory=")[0], env, detached: true, stdio: ["ignore", append("StandardOutput"), append("StandardError")] });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    fs.writeFileSync(file(name), JSON.stringify({ name, pid: child.pid, invocation, cgroup: "/" + (opt("--slice=")[0] ?? "fake.slice") + "/" + name + ".service", slice: opt("--slice=")[0] ?? null, properties: opt("--property=") }));
    child.unref();
    return 0;
  }
  const args = argv.filter((a) => a !== "--user");
  const verb = args[0];
  if (verb === "show-environment") { if (fs.existsSync(path.join(dir, "no-manager"))) { console.error("Failed to connect to bus: No medium found"); return 1; } console.log("PATH=/usr/bin"); return 0; }
  if (verb === "daemon-reload") return 0;
  if (verb === "show" && args[args.length - 1].endsWith(".slice")) {
    const props = args.filter((a) => a.startsWith("--property=")).flatMap((a) => a.slice(11).split(","));
    const slice = args[args.length - 1];
    let limits = {};
    try { limits = JSON.parse(fs.readFileSync(path.join(dir, "slice-limits.json"), "utf8"))[slice] ?? {}; } catch {}
    const members = fs.readdirSync(units).map((f) => read(f.replace(/\.json$/, ""))).filter((r) => r && r.slice === slice);
    const values = { LoadState: members.length > 0 || limits.MemoryMax !== undefined || limits.MemoryHigh !== undefined ? "loaded" : "not-found", ActiveState: members.length > 0 ? "active" : "inactive", MemoryHigh: limits.MemoryHigh ?? "infinity", MemoryMax: limits.MemoryMax ?? "infinity", ControlGroup: members.length > 0 ? "/" + slice : "" };
    for (const p of props) console.log(p + "=" + (values[p] ?? ""));
    return 0;
  }
  if (verb === "show") {
    const props = args.filter((a) => a.startsWith("--property=")).flatMap((a) => a.slice(11).split(","));
    const name = args[args.length - 1].replace(/\.service$/, "");
    const record = read(name);
    const values = record
      ? { LoadState: "loaded", ActiveState: "active", InvocationID: record.invocation, MainPID: String(record.pid), ControlGroup: record.cgroup }
      : { LoadState: "not-found", ActiveState: "inactive", InvocationID: "", MainPID: "0", ControlGroup: "" };
    for (const p of props) console.log(p + "=" + (values[p] ?? ""));
    return 0;
  }
  if (verb === "list-units") {
    const pattern = args[args.length - 1];
    const prefix = pattern.replace(/\*$/, "");
    for (const f of fs.readdirSync(units)) { const name = f.replace(/\.json$/, ""); if (name.startsWith(prefix) && read(name)) console.log(name + ".service loaded active running fake launch"); }
    return 0;
  }
  if (verb === "stop" || verb === "kill") {
    const name = args[args.length - 1].replace(/\.service$/, "");
    const record = read(name);
    if (!record) { console.error("Unit " + name + ".service not loaded."); return 5; }
    if (verb === "kill") { try { process.kill(-record.pid, "SIGKILL"); } catch { try { process.kill(record.pid, "SIGKILL"); } catch {} } return 0; }
    try { process.kill(-record.pid, "SIGTERM"); } catch { try { process.kill(record.pid, "SIGTERM"); } catch {} }
    for (let i = 0; i < 100 && alive(record.pid); i++) await sleep(50);
    if (alive(record.pid)) { try { process.kill(-record.pid, "SIGKILL"); } catch {} for (let i = 0; i < 40 && alive(record.pid); i++) await sleep(50); }
    fs.rmSync(file(name), { force: true });
    return 0;
  }
  console.error("fake systemctl: unsupported " + verb);
  return 1;
}
main().then((code) => process.exit(code), (error) => { console.error(String(error)); process.exit(1); });
`;

export interface FakeSystemd {
  /** The directory to put first on `PATH`. */
  bin: string;
  /** The stub's state directory. */
  dir: string;
  /** `PATH` with the stubs first. */
  path(base?: string): string;
  /** Every `systemd-run`/`systemctl` call so far, one line each. */
  calls(): Promise<string[]>;
  /** The names of the units the fake table holds (running or not yet collected). */
  unitNames(): Promise<string[]>;
  /** Reads one unit's record (pid, InvocationID, argv properties). */
  unit(name: string): Promise<{ name: string; pid: number; invocation: string; cgroup: string; properties: string[]; slice: string | null } | undefined>;
  /** Sets what `systemctl show <slice>` reports as the slice's configured limits (bytes or "infinity"). */
  setSliceLimits(slice: string, limits: { MemoryHigh?: string; MemoryMax?: string }): Promise<void>;
  /** Makes `systemd-run` and `systemctl show-environment` fail as without a user manager. */
  noManager(on?: boolean): Promise<void>;
  /** Kills every unit's process and empties the table. */
  cleanup(): Promise<void>;
}

export async function installFakeSystemd(directory: string): Promise<FakeSystemd> {
  const bin = path.join(directory, "bin");
  const dir = path.join(directory, "state");
  await mkdir(bin, { recursive: true });
  await mkdir(path.join(dir, "units"), { recursive: true });
  const script = path.join(directory, "fake-systemd.cjs");
  await writeFile(script, SCRIPT);
  for (const tool of ["systemd-run", "systemctl"]) {
    const wrapper = path.join(bin, tool);
    await writeFile(wrapper, `#!/bin/sh\nFAKE_SYSTEMD_DIR='${dir}' exec '${process.execPath}' '${script}' ${tool} "$@"\n`);
    await chmod(wrapper, 0o755);
  }
  const names = async () => (await readdir(path.join(dir, "units")).catch(() => [])).map((f) => f.replace(/\.json$/, ""));
  const unit = async (name: string) => { try { return JSON.parse(await readFile(path.join(dir, "units", `${name}.json`), "utf8")); } catch { return undefined; } };
  return {
    bin, dir,
    path: (base = process.env.PATH ?? "") => `${bin}:${base}`,
    calls: async () => (await readFile(path.join(dir, "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean),
    unitNames: names,
    unit,
    async setSliceLimits(slice, limits) {
      const file = path.join(dir, "slice-limits.json");
      const all = JSON.parse(await readFile(file, "utf8").catch(() => "{}"));
      all[slice] = limits;
      await writeFile(file, JSON.stringify(all));
    },
    async noManager(on = true) { if (on) await writeFile(path.join(dir, "no-manager"), ""); else await rm(path.join(dir, "no-manager"), { force: true }); },
    async cleanup() {
      for (const name of await names()) { const record = await unit(name); if (record) { try { process.kill(-record.pid, "SIGKILL"); } catch { try { process.kill(record.pid, "SIGKILL"); } catch { /* gone */ } } } }
      await rm(path.join(dir, "units"), { recursive: true, force: true });
      await mkdir(path.join(dir, "units"), { recursive: true });
    },
  };
}
