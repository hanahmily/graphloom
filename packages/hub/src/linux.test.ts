// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile, rm, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HubLaunch, HubSubmission } from "@graphloom/sdk";
import { createLinuxHubDriver } from "./linux.js";
import { installFakeSystemd, type FakeSystemd } from "./fake-systemd.js";
import { LAUNCHES_SLICE, listLaunchUnits, newLaunchUnit, showSlice } from "./unit.js";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { HubClosingError, type HubDriver } from "./types.js";

const cgroups = vi.hoisted(() => ({ root: "", enabled: true, memoryFiles: true, members: new Map<string, Set<number>>(), killed: [] as string[] }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    statfs: async (file: string) => file === cgroups.root ? { type: cgroups.enabled ? 0x63677270 : 1 } : actual.statfs(file),
    mkdir: async (file: string, options?: Parameters<typeof mkdir>[1]) => {
      const value = await actual.mkdir(file, options);
      if (file.startsWith(`${cgroups.root}/`) && path.dirname(file) === cgroups.root) {
        cgroups.members.set(file, new Set());
        await Promise.all(["cgroup.procs", "cgroup.kill", "cgroup.events"].map((name) => actual.writeFile(path.join(file, name), name === "cgroup.events" ? "populated 0\n" : "")));
        // The memory controller's files, as the kernel gives a child of a parent with +memory.
        if (cgroups.memoryFiles) {
          await Promise.all([["memory.high", "max\n"], ["memory.max", "max\n"], ["memory.oom.group", "0\n"], ["memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n"]].map(([name, value]) => actual.writeFile(path.join(file, name!), value!)));
        }
      }
      return value;
    },
    // As the kernel does, a cgroup with child cgroups is not removed.
    rmdir: async (file: string) => {
      if (!file.startsWith(`${cgroups.root}/`)) return actual.rmdir(file);
      if ((await actual.readdir(file, { withFileTypes: true }).catch(() => [])).some((entry) => entry.isDirectory())) throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${file}'`), { code: "EBUSY" });
      return actual.rm(file, { recursive: true });
    },
    writeFile: async (file: string, data: string, options?: Parameters<typeof writeFile>[2]) => {
      // A cgroup without the memory controller has no memory.* files, and none can be created.
      if (file.startsWith(`${cgroups.root}/`) && path.basename(file).startsWith("memory.") && !cgroups.memoryFiles) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), { code: "ENOENT" });
      if (file.startsWith(`${cgroups.root}/`) && path.basename(file) === "cgroup.procs") cgroups.members.get(path.dirname(file))?.add(Number(data));
      if (file.startsWith(`${cgroups.root}/`) && path.basename(file) === "cgroup.kill") {
        cgroups.killed.push(path.dirname(file));
        for (const pid of cgroups.members.get(path.dirname(file)) ?? []) if (pid !== process.pid) { try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ } }
      }
      return actual.writeFile(file, data, options);
    },
    readFile: async (file: string, options?: Parameters<typeof readFile>[1]) => {
      if (file.startsWith(`${cgroups.root}/`) && path.basename(file) === "cgroup.events") {
        const alive = [...cgroups.members.get(path.dirname(file)) ?? []].some((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
        return `populated ${alive ? 1 : 0}\n`;
      }
      return actual.readFile(file, options);
    },
  };
});
const folders: string[] = [];
const fakes: FakeSystemd[] = [];
let restorePath: string | undefined;
const drivers: HubDriver[] = [];
afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.cleanup();
  if (restorePath !== undefined) { process.env.PATH = restorePath; restorePath = undefined; }
  for (const members of cgroups.members.values()) for (const pid of members) if (pid !== process.pid) { try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ } }
  for (const driver of drivers.splice(0)) await driver.close?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  cgroups.members.clear(); cgroups.killed = []; cgroups.enabled = true; cgroups.memoryFiles = true; cgroups.root = "";
});
async function fixture(_script?: string, memory?: { high: number | null; max: number | null }) {
  const directory = await mkdtemp(path.join(tmpdir(), "graphloom-cgroup-fixture-")); folders.push(directory);
  cgroups.root = path.join(directory, "delegated");
  await mkdir(cgroups.root);
  await Promise.all(["cgroup.controllers", "cgroup.procs"].map((name) => writeFile(path.join(cgroups.root, name), name === "cgroup.controllers" ? "cpu memory\n" : "")));
  let ownerGone = false;
  let externalStopped = true;
  const driver = createLinuxHubDriver({ cgroupRoot: cgroups.root, directory, ...(memory ? { memory } : {}), command: async () => { throw new Error("unused"); }, observe: async () => ({ ownerGone, externalStopped }), cleanup: async () => ({ ownerGone, externalStopped }) });
  drivers.push(driver);
  const launch: HubLaunch = { id: `l-${randomUUID()}`, generation: 1, mode: "initial", phase: "reserved", reservedAt: new Date().toISOString(), automatic: false };
  const submission: HubSubmission = { id: `s-${randomUUID()}`, runId: "run-1", hubId: "hub-1", acceptedAt: launch.reservedAt, updatedAt: launch.reservedAt, requestDigest: "a".repeat(64), contentDigest: "b".repeat(64), input: { taskFile: "/task.yaml", taskPath: "/task.yaml", repoPath: "/repo", baseCommit: "base", bundlePath: "/bundle", bundleDigest: "digest", runtimePath: process.execPath, runtimeDigest: "runtime" }, desiredAction: "execute", state: "starting", queueSequence: 1, generation: 1, automaticResumes: 0, retry: { automatic: true, maxAutomaticResumes: 5, maxElapsedMs: 10000, baseDelayMs: 10, maxDelayMs: 100 }, failureRepeats: 0, progressRevision: 0, journalBytes: 0, launch };
  return { driver, launch, submission, directory, owner: () => { ownerGone = true; }, external: (value: boolean) => { externalStopped = value; } };
}
async function eventually(check: () => Promise<void>): Promise<void> {
  let failure: unknown;
  for (let i = 0; i < 100; i++) { try { await check(); return; } catch (error) { failure = error; await new Promise((resolve) => setTimeout(resolve, 10)); } }
  throw failure;
}
/**
 * A launch's side of the control socket, as a script: it serves the socket, records the grant, exits on a stop, and ends
 * when `<marker>.end` appears. Run by the fake systemd-run as a detached process.
 */
const LAUNCH_SCRIPT = `const fs=require('node:fs');
(async()=>{
const control=await import(process.argv[2]);
const [,, , socket, secret, launchId, marker]=process.argv;
let granted=false;
const server=await control.serveLaunchControl({socket,launchId,secret,status:()=>({granted,created:false,settled:false}),onMessage:(m)=>{
  if(m.type==='grant'){granted=true;fs.appendFileSync(marker+'.grants',JSON.stringify(m)+'\\n');}
  if(m.type==='stop'){fs.writeFileSync(marker+'.stop',JSON.stringify(m));server.close().then(()=>process.exit(0));}
}});
fs.writeFileSync(marker+'.up','1');
setInterval(()=>{if(fs.existsSync(marker+'.end'))server.close().then(()=>process.exit(0));},20);
console.log('launch up');
})();`;

describe("launch units (docs/design-hub-run-separation.md)", () => {
  async function unitFixture(memory?: { high: number | null; max: number | null }) {
    const directory = await mkdtemp(path.join(tmpdir(), "gl-unit-")); folders.push(directory);
    const fake = await installFakeSystemd(path.join(directory, "fake")); fakes.push(fake);
    const previous = process.env.PATH; process.env.PATH = fake.path(previous); restorePath = previous;
    const script = path.join(directory, "launch.cjs"); await writeFile(script, LAUNCH_SCRIPT);
    const controlModule = pathToFileURL(path.join(import.meta.dirname, "..", "dist", "control.js")).href;
    const hubDirectory = path.join(directory, "hub");
    const marker = path.join(directory, "m");
    let ownerGone = false;
    const make = () => { const d = createLinuxHubDriver({ cgroupRoot: path.join(directory, "cg"), directory: hubDirectory, ...(memory ? { memory } : {}), connectWaitMs: 1500,
      command: async (launch) => ({ executable: process.execPath, args: [script, controlModule, launch.unit!.socket, launch.unit!.secret, launch.id, marker], env: { PATH: previous ?? "" } }),
      observe: async () => ({ ownerGone, externalStopped: true }), cleanup: async () => ({ ownerGone, externalStopped: true }) }); drivers.push(d); return d; };
    const launchId = `l-${randomUUID()}`;
    const hubId = `h-${randomUUID()}`;
    const launch: HubLaunch = { id: launchId, unit: newLaunchUnit(hubHome(hubDirectory), hubId, launchId), generation: 1, mode: "initial", phase: "reserved", reservedAt: new Date().toISOString(), automatic: false };
    const submission = { id: `s-${randomUUID()}`, runId: "run-1", hubId, input: {}, launch } as unknown as HubSubmission;
    return { directory, fake, make, launch, submission, hubId, marker, hubDirectory, end: () => { ownerGone = true; return writeFile(`${marker}.end`, ""); } };
  }
  const hubHome = (d: string) => d;
  async function started(f: Awaited<ReturnType<typeof unitFixture>>, driver: HubDriver) {
    const prepared = await driver.prepare(f.launch, f.submission);
    const { unit, ...identity } = prepared;
    f.launch.identity = identity; f.launch.unit!.invocationId = unit!.invocationId; if (unit!.cgroup !== undefined) f.launch.unit!.cgroup = unit!.cgroup; f.launch.phase = "granted";
    await driver.grant(f.launch, f.submission);
    await eventually(async () => expect(await readFile(`${f.marker}.grants`, "utf8")).toContain("grant"));
  }

  it("starts each launch as its own transient unit with limits as properties, and grants over its socket", async () => {
    const f = await unitFixture({ high: 2 * 1024 ** 3, max: 3 * 1024 ** 3 });
    const driver = f.make();
    await started(f, driver);
    const record = await f.fake.unit(f.launch.unit!.name);
    expect(f.launch.unit!.name).toMatch(/^graphloom-launch-[a-f0-9]{8}-l-/);
    expect(record!.properties).toEqual(expect.arrayContaining(["Delegate=yes", "MemoryMax=3221225472", "MemoryHigh=2147483648", "OOMPolicy=kill", "KillMode=control-group"]));
    expect((await f.fake.calls()).join("\n")).not.toMatch(/GRAPHLOOM_LAUNCH_ID=|secret/);
    expect(JSON.parse((await readFile(`${f.marker}.grants`, "utf8")).trim())).toMatchObject({ protocolVersion: 2, type: "grant", launchId: f.launch.id });
    expect((await driver.inspect(f.launch, f.submission)).execution).toBe("live");
    expect((await stat(f.launch.unit!.socket)).mode & 0o777).toBe(0o600);
  });

  it("runs each launch unit in the launches slice, whose limits bound them together, and still finds it by its unit name", async () => {
    const f = await unitFixture({ high: 2 * 1024 ** 3, max: 3 * 1024 ** 3 });
    await f.fake.setSliceLimits(LAUNCHES_SLICE, { MemoryHigh: "6442450944", MemoryMax: "8589934592" });
    await started(f, f.make());
    const record = await f.fake.unit(f.launch.unit!.name);
    expect(record!.slice).toBe(LAUNCHES_SLICE);
    expect(record!.cgroup).toBe(`/${LAUNCHES_SLICE}/${f.launch.unit!.name}.service`);
    expect((await f.fake.calls()).find((call) => call.startsWith("systemd-run"))).toContain(`--slice=${LAUNCHES_SLICE}`);
    expect(await showSlice()).toEqual({ loaded: true, active: true, memoryHigh: 6 * 1024 ** 3, memoryMax: 8 * 1024 ** 3, controlGroup: `/${LAUNCHES_SLICE}` });
    // The units keep their names, so the start-up reconcile (list-units by the hub's prefix) finds them in the slice.
    expect(await listLaunchUnits(f.hubId)).toEqual([f.launch.unit!.name]);
  });

  it("a new driver re-attaches to a running launch: same launch, one grant, and a stop reaches it", async () => {
    const f = await unitFixture();
    const first = f.make();
    await started(f, first);
    await first.close!(); // the hub is gone: the unit is not touched
    expect(await f.fake.unitNames()).toEqual([f.launch.unit!.name]);
    const second = f.make();
    expect((await second.inspect(f.launch, f.submission)).execution).toBe("live");
    await second.stop(f.launch, f.submission, "pause", "c1");
    await eventually(async () => expect(JSON.parse(await readFile(`${f.marker}.stop`, "utf8"))).toMatchObject({ type: "stop", reason: "pause", commandId: "c1" }));
    expect((await readFile(`${f.marker}.grants`, "utf8")).trim().split("\n")).toHaveLength(1);
  });

  it("a hub restarted between its durable grant and the grant message sends it on re-attach", async () => {
    const f = await unitFixture();
    const first = f.make();
    const prepared = await first.prepare(f.launch, f.submission);
    f.launch.identity = { bootId: prepared.bootId, pid: prepared.pid, startTime: prepared.startTime }; f.launch.unit!.invocationId = prepared.unit!.invocationId; f.launch.phase = "granted";
    await first.close!();
    const second = f.make();
    expect((await second.inspect(f.launch, f.submission)).execution).toBe("live");
    await eventually(async () => expect(await readFile(`${f.marker}.grants`, "utf8")).toContain("grant"));
  });

  it("refuses to re-attach to a different invocation, or with a wrong secret, and keeps the slot", async () => {
    const f = await unitFixture();
    const driver = f.make();
    await started(f, driver);
    const real = f.launch.unit!.invocationId;
    f.launch.unit!.invocationId = "0".repeat(32);
    expect(await f.make().inspect(f.launch, f.submission)).toMatchObject({ execution: "uncertain", reason: expect.stringMatching(/not this launch's invocation/) });
    f.launch.unit!.invocationId = real!; f.launch.unit!.secret = "wrong";
    expect(await f.make().inspect(f.launch, f.submission)).toMatchObject({ execution: "uncertain", reason: expect.stringMatching(/cannot be re-attached/) });
    expect(await f.fake.unitNames()).toEqual([f.launch.unit!.name]);
  });

  it("settles a launch that ended while the hub was away as drained", async () => {
    const f = await unitFixture();
    const first = f.make();
    await started(f, first); await first.close!();
    await f.end();
    await eventually(async () => expect(await f.fake.unit(f.launch.unit!.name) === undefined || (await f.make().inspect(f.launch, f.submission)).execution === "drained").toBe(true));
    expect((await f.make().inspect(f.launch, f.submission)).execution).toBe("drained");
  });

  it("at start stops units with no record or never granted, and leaves granted ones and other hubs' units", async () => {
    const f = await unitFixture();
    const driver = f.make();
    await started(f, driver);
    const spawnUnit = async (name: string) => { const { execFileAsync } = await import("node:child_process").then((m) => ({ execFileAsync: promisify(m.execFile) })); await execFileAsync("systemd-run", ["--user", `--unit=${name}`, "--collect", "--", process.execPath, "-e", "setInterval(()=>{},1000)"]); };
    const orphan = `graphloom-launch-${f.hubId.slice(2, 10)}-l-${randomUUID()}`;
    const foreign = `graphloom-launch-ffffffff-l-${randomUUID()}`;
    await spawnUnit(orphan); await spawnUnit(foreign);
    const starting = { ...f.launch, id: `l-${randomUUID()}`, phase: "reserved" as const, unit: { ...f.launch.unit!, name: `graphloom-launch-${f.hubId.slice(2, 10)}-l-${randomUUID()}` } };
    await spawnUnit(starting.unit.name);
    await f.make().reconcile!(f.hubId, [{ launch: f.launch, submission: f.submission }, { launch: starting, submission: f.submission }]);
    expect((await f.fake.unitNames()).sort()).toEqual([f.launch.unit!.name, foreign].sort());
  });

  it("a launch found running with a record that never reached a grant is stopped, then drains and requeues", async () => {
    const f = await unitFixture();
    const first = f.make();
    await first.prepare(f.launch, f.submission); // record stays `reserved`: the hub crashed before its grant commit
    await first.close!();
    const second = f.make();
    expect((await second.inspect(f.launch, f.submission)).execution).toBe("live");
    await eventually(async () => expect((await second.inspect(f.launch, f.submission)).execution).toBe("drained"));
  });

  it("probe names what is missing without a user manager or systemd-run", async () => {
    const f = await unitFixture();
    await f.fake.noManager();
    await expect(f.make().probe()).rejects.toThrow(/systemd user manager/);
    process.env.PATH = "/nonexistent";
    await expect(f.make().probe()).rejects.toThrow(/systemd-run is not on PATH/);
  });

  it("falls back to a short runtime-directory socket path when the hub directory is deep", () => {
    const deep = newLaunchUnit(path.join(tmpdir(), "d".repeat(120)), `h-${randomUUID()}`, `l-${randomUUID()}`);
    expect(Buffer.byteLength(deep.socket)).toBeLessThan(104);
    expect(deep.socket).toMatch(/graphloom\/launch\/[a-f0-9]{8}-[a-f0-9]{12}\.sock$/);
    expect(newLaunchUnit("/tmp/h", `h-${randomUUID()}`, `l-${randomUUID()}`).socket).toMatch(/\/launches\/l-.*\/control\.sock$/);
  });
  it("rejects a control socket path past the Unix socket limit", async () => {
    const f = await unitFixture();
    f.launch.unit!.socket = path.join(f.directory, "x".repeat(120), "control.sock");
    await expect(f.make().prepare(f.launch, f.submission)).rejects.toThrow(/104-byte/);
  });
});

describe("contained one-shot children (runContained) with an emulated cgroup filesystem", () => {
  /** A child that waits for its start line, then runs `body` with `cg` (its cgroup directory) and `fs` in scope. */
  async function child(f: Awaited<ReturnType<typeof fixture>>, body: string) {
    const file = path.join(f.directory, `child-${randomUUID()}.cjs`);
    await writeFile(file, `const fs=require('node:fs'); const path=require('node:path'); const root=${JSON.stringify(cgroups.root)};
const cg=()=>path.join(root, fs.readdirSync(root).find((n)=>n.startsWith('e-')));
let line=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',(c)=>{line+=c; if(line.includes('\\n')){ run(line.trim()); }});
process.stdin.on('end',()=>{ if(!line.includes('\\n')) process.exit(9); });
function run(start){ ${body} }`);
    return file;
  }
  const spec = (file: string, over: Record<string, unknown> = {}) => ({ executable: process.execPath, args: [file], env: { PATH: process.env.PATH }, startLine: "go-1", memoryMax: 512 * 1024 * 1024, timeoutMs: 20_000, maxStdoutBytes: 1_000_000, maxStderrBytes: 200, ...over });

  it("puts the child in its own cgroup before it is told to start, with memory.max and memory.oom.group set, and removes the cgroup", async () => {
    const f = await fixture();
    const file = await child(f, `const c=cg(); process.stdout.write(JSON.stringify({start, inGroup: fs.readFileSync(path.join(c,'cgroup.procs'),'utf8').split(/\\s+/).includes(String(process.pid)), max: fs.readFileSync(path.join(c,'memory.max'),'utf8').trim(), group: fs.readFileSync(path.join(c,'memory.oom.group'),'utf8').trim(), name: path.basename(c)})); process.exit(0);`);
    const result = await f.driver.runContained!(spec(file));
    expect(result).toMatchObject({ exitCode: 0, signal: null, timedOut: false, outputTooLarge: false, oomKilled: false });
    const seen = JSON.parse(result.stdout) as { start: string; inGroup: boolean; max: string; group: string; name: string };
    expect(seen).toMatchObject({ start: "go-1", inGroup: true, max: String(512 * 1024 * 1024), group: "1" });
    expect(seen.name).toMatch(/^e-[a-f0-9-]{36}$/);
    await expect(readFile(path.join(cgroups.root, seen.name, "cgroup.procs"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("the child's environment is exactly what was given", async () => {
    const f = await fixture();
    const file = await child(f, `process.stdout.write(JSON.stringify({ env: Object.keys(process.env).sort() })); process.exit(0);`);
    const result = await f.driver.runContained!(spec(file, { env: { PATH: process.env.PATH, ONLY: "this" } }));
    expect((JSON.parse(result.stdout) as { env: string[] }).env).toEqual(["ONLY", "PATH"]);
  });

  it("kills the whole cgroup at the timeout, verifies it is empty, removes it and reports timedOut", async () => {
    const f = await fixture();
    const file = await child(f, `setInterval(()=>{},1000);`);
    const started = Date.now();
    const result = await f.driver.runContained!(spec(file, { timeoutMs: 300 }));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result).toMatchObject({ timedOut: true, outputTooLarge: false });
    expect(result.signal ?? result.exitCode).not.toBe(0);
    expect(cgroups.killed.some((dir) => path.basename(dir).startsWith("e-"))).toBe(true);
    const pids = [...cgroups.members.values()].flatMap((set) => [...set]).filter((pid) => pid !== process.pid);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    await expect(readFile(path.join([...cgroups.members.keys()].find((k) => path.basename(k).startsWith("e-"))!, "cgroup.procs"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("bounds stdout (kill, outputTooLarge, no output returned) and keeps only the tail of stderr", async () => {
    const f = await fixture();
    const big = await child(f, `process.stdout.write('x'.repeat(5000)); setInterval(()=>{},1000);`);
    const result = await f.driver.runContained!(spec(big, { maxStdoutBytes: 1000 }));
    expect(result).toMatchObject({ outputTooLarge: true, stdout: "", timedOut: false });
    const noisy = await child(f, `process.stderr.write('a'.repeat(1000)+'TAIL'); process.exit(3);`);
    const second = await f.driver.runContained!(spec(noisy, { maxStderrBytes: 50 }));
    expect(second.exitCode).toBe(3);
    expect(second.stderrTail).toHaveLength(50);
    expect(second.stderrTail.endsWith("TAIL")).toBe(true);
  });

  it("reports an OOM kill the cgroup recorded", async () => {
    const f = await fixture();
    const file = await child(f, `fs.writeFileSync(path.join(cg(),'memory.events'),'low 0\\nhigh 0\\nmax 1\\noom 1\\noom_kill 1\\noom_group_kill 1\\n'); process.kill(process.pid,'SIGKILL');`);
    const result = await f.driver.runContained!(spec(file));
    expect(result).toMatchObject({ oomKilled: true, signal: "SIGKILL", timedOut: false });
  });

  it("fails closed: with a limit asked and no memory controller, or no cgroup root, nothing runs and no cgroup is left", async () => {
    const f = await fixture();
    const marker = path.join(f.directory, "ran");
    const file = await child(f, `fs.writeFileSync(${JSON.stringify(marker)},'x'); process.exit(0);`);
    cgroups.memoryFiles = false;
    await expect(f.driver.runContained!(spec(file))).rejects.toThrow(/containment unavailable.*memory\.max/);
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(cgroups.root)).filter((n) => n.startsWith("e-"))).toEqual([]);
    // With no limit asked the missing controller is fine, as for a launch without limits.
    expect((await f.driver.runContained!(spec(file, { memoryMax: null }))).exitCode).toBe(0);
    cgroups.root = path.join(f.directory, "not-there");
    await expect(f.driver.runContained!(spec(file))).rejects.toThrow(/containment unavailable/);
  });

  it("refuses a relative executable and a multi-line start line", async () => {
    const f = await fixture();
    await expect(f.driver.runContained!({ ...spec("x"), executable: "node" })).rejects.toThrow(/absolute/);
    await expect(f.driver.runContained!({ ...spec("x"), startLine: "a\nb" })).rejects.toThrow(/one line/);
  });

  it("closing the driver kills a contained child that is still running", async () => {
    const f = await fixture();
    const file = await child(f, `process.stdout.write('up'); setInterval(()=>{},1000);`);
    const running = f.driver.runContained!(spec(file)).then((result) => ({ result }), (error: unknown) => ({ error }));
    await eventually(async () => expect([...cgroups.members].some(([k, pids]) => path.basename(k).startsWith("e-") && pids.size > 0)).toBe(true));
    await f.driver.close!();
    // Said by the driver, which knows it did it, not read from the signal; and nothing of the child is left.
    expect(await running).toEqual({ error: expect.any(HubClosingError) });
    expect((await readdir(cgroups.root)).filter((n) => n.startsWith("e-"))).toEqual([]);
  });

  it("a closed driver starts no contained child", async () => {
    const f = await fixture();
    const marker = path.join(f.directory, "ran");
    const file = await child(f, `fs.writeFileSync(${JSON.stringify(marker)},'x'); process.exit(0);`);
    // One is asked for just before the close (its cgroup is still being made), one after it.
    const early = f.driver.runContained!(spec(file));
    const refused = expect(early).rejects.toBeInstanceOf(HubClosingError);
    await f.driver.close!();
    await refused;
    await expect(f.driver.runContained!(spec(file))).rejects.toBeInstanceOf(HubClosingError);
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(cgroups.root)).filter((n) => n.startsWith("e-"))).toEqual([]);
  });

  it("a child killed by anything else is reported as it ended, also when the driver closes right after", async () => {
    const f = await fixture();
    const file = await child(f, `process.kill(process.pid,'SIGKILL');`);
    expect(await f.driver.runContained!(spec(file))).toMatchObject({ signal: "SIGKILL", exitCode: null, timedOut: false, oomKilled: false });
    const oom = await child(f, `fs.writeFileSync(path.join(cg(),'memory.events'),'low 0\\nhigh 0\\nmax 1\\noom 1\\noom_kill 1\\noom_group_kill 1\\n'); setInterval(()=>{},1000);`);
    const running = f.driver.runContained!(spec(oom));
    await eventually(async () => { const dir = (await readdir(cgroups.root)).find((n) => n.startsWith("e-"))!; expect(await readFile(path.join(cgroups.root, dir, "memory.events"), "utf8")).toContain("oom_kill 1"); });
    await f.driver.close!();
    expect(await running).toMatchObject({ signal: "SIGKILL", oomKilled: true });
  });
});
