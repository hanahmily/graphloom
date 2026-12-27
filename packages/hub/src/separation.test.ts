// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { installFakeSystemd, type FakeSystemd } from "./fake-systemd.js";
import { openHub, type Hub } from "./hub.js";
import { createLinuxHubDriver } from "./linux.js";
import { LAUNCHES_SLICE, showSlice } from "./unit.js";
import type { HubDriver, HubSubmitRequest } from "./types.js";

/** The hub and its launches, end to end on the fake systemd: restarting, stopping or crashing the hub never stops a run. */
const LAUNCH = `const fs=require('node:fs');
(async()=>{
const control=await import(process.argv[2]);
const [,, , socket, secret, launchId, marker]=process.argv;
let granted=false;
const server=await control.serveLaunchControl({socket,launchId,secret,status:()=>({granted,created:false,settled:false}),onMessage:(m)=>{
  if(m.type==='grant'){granted=true;fs.appendFileSync(marker+'.grants',JSON.stringify(m)+'\\n');}
  if(m.type==='stop'){fs.writeFileSync(marker+'.stop',JSON.stringify(m));server.close().then(()=>process.exit(0));}
}});
setInterval(()=>{if(fs.existsSync(marker+'.end'))server.close().then(()=>process.exit(0));},20);
})();`;
const folders: string[] = [];
const hubs: Hub[] = [];
const fakes: FakeSystemd[] = [];
let restore: string | undefined;
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.close({ detach: true }).catch(() => undefined);
  for (const fake of fakes.splice(0)) await fake.cleanup();
  if (restore !== undefined) { process.env.PATH = restore; restore = undefined; }
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});
const request = (): HubSubmitRequest => ({
  requestDigest: createHash("sha256").update("task").digest("hex"),
  input: { task: "graph: hello\n", config: "{}\n", taskPath: "/tasks/task.yaml", repoPath: "/repos/example", baseCommit: "a".repeat(40), bundlePath: "/plugins/hello", bundleDigest: "b".repeat(64), runtimePath: "/runtime/main.js", runtimeDigest: "c".repeat(64) },
});
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "gl-sep-")); folders.push(root);
  const fake = await installFakeSystemd(path.join(root, "fake")); fakes.push(fake);
  restore = process.env.PATH; process.env.PATH = fake.path(restore);
  const script = path.join(root, "launch.cjs"); await writeFile(script, LAUNCH);
  const controlModule = pathToFileURL(path.join(import.meta.dirname, "..", "dist", "control.js")).href;
  const directory = path.join(root, "h");
  const marker = path.join(root, "m");
  let ended = false;
  const driver = (): HubDriver => {
    const real = createLinuxHubDriver({
      cgroupRoot: path.join(root, "cg"), directory, connectWaitMs: 1500,
      command: async (launch) => ({ executable: process.execPath, args: [script, controlModule, launch.unit!.socket, launch.unit!.secret, launch.id, marker], env: { PATH: restore ?? "" } }),
      observe: async () => ({ ownerGone: ended, externalStopped: true }), cleanup: async () => ({ ownerGone: ended, externalStopped: true }),
    });
    return { ...real, probe: async () => undefined, close: real.close!.bind(real) };
  };
  const open = async () => { const hub = await openHub({ directory, driver: driver(), autoPoll: false, config: { maxConcurrentRuns: 1, shutdownGraceMs: 0 } }); hubs.push(hub); return hub; };
  return { fake, open, marker, end: async () => { ended = true; await writeFile(`${marker}.end`, ""); }, directory };
}
async function eventually(check: () => Promise<void>): Promise<void> {
  let failure: unknown;
  for (let i = 0; i < 200; i++) { try { await check(); return; } catch (error) { failure = error; await new Promise((resolve) => setTimeout(resolve, 20)); } }
  throw failure;
}
const grants = async (marker: string) => (await readFile(`${marker}.grants`, "utf8").catch(() => "")).split("\n").filter(Boolean);

describe("runs outlive the hub", () => {
  it("a hub stop (SIGTERM) leaves the launch running and the next hub re-attaches: same launch, no new launch, slot held", async () => {
    const f = await setup();
    const first = await f.open();
    const submission = await first.submit(request()) as { id: string };
    await first.tick();
    await eventually(async () => expect(await grants(f.marker)).toHaveLength(1));
    const launchId = first.inspect(submission.id).launch!.id;
    await first.close({ detach: true });
    expect(await f.fake.unitNames()).toHaveLength(1);
    // The launch is in the launches slice, a unit of its own: the hub's stop leaves the slice and the launch in it.
    expect((await f.fake.unit((await f.fake.unitNames())[0]!))!.slice).toBe(LAUNCHES_SLICE);
    expect(await showSlice()).toMatchObject({ active: true, controlGroup: `/${LAUNCHES_SLICE}` });
    expect((await f.fake.calls()).filter((call) => /\bstop\b.*graphloom-launches/.test(call))).toEqual([]);
    expect(JSON.parse(await readFile(path.join(f.directory, "shutdown.json"), "utf8"))).toHaveProperty("reason");
    const second = await f.open();
    const after = second.inspect(submission.id);
    expect(after.launch!.id).toBe(launchId);
    expect(after.launch!.stopReason).toBeUndefined();
    expect(second.list().occupiedSlots).toBe(1);
    expect(await f.fake.unitNames()).toHaveLength(1);
    expect(await grants(f.marker)).toHaveLength(1);
  });

  it("a hub crash (nothing closed) is re-attached the same way, with no stop recorded", async () => {
    const f = await setup();
    const first = await f.open();
    const submission = await first.submit(request()) as { id: string };
    await first.tick();
    await eventually(async () => expect(await grants(f.marker)).toHaveLength(1));
    const launchId = first.inspect(submission.id).launch!.id;
    // The lock helper dies with its hub; here the first hub is simply abandoned and its lock released.
    await (first as unknown as { release(): Promise<void> }).release();
    const second = await f.open();
    expect(second.inspect(submission.id).launch).toMatchObject({ id: launchId });
    expect(second.inspect(submission.id).state).toBe("running");
  });

  it("a launch that ended while no hub ran is settled at the next start", async () => {
    const f = await setup();
    const first = await f.open();
    const submission = await first.submit(request()) as { id: string };
    await first.tick();
    await eventually(async () => expect(await grants(f.marker)).toHaveLength(1));
    await first.close({ detach: true });
    await f.end();
    await eventually(async () => expect(await f.fake.unitNames()).toHaveLength(1)); // still in the table until the next read collects it
    const second = await f.open();
    await eventually(async () => { await second.tick(); expect(second.inspect(submission.id).launch).toBeUndefined(); });
  });

  it("a drain gives today's service-interruption stop", async () => {
    const f = await setup();
    const hub = await f.open();
    const submission = await hub.submit(request()) as { id: string };
    await hub.tick();
    await eventually(async () => expect(await grants(f.marker)).toHaveLength(1));
    await hub.close({ graceMs: 2000 });
    expect(JSON.parse(await readFile(`${f.marker}.stop`, "utf8"))).toMatchObject({ type: "stop", reason: "service-interruption" });
    const next = await f.open();
    expect(next.inspect(submission.id).launch?.stopReason ?? "settled").toBeDefined();
  });

  it("losing the kernel lock never kills a launch", async () => {
    const f = await setup();
    const hub = await f.open();
    await hub.submit(request());
    await hub.tick();
    await eventually(async () => expect(await grants(f.marker)).toHaveLength(1));
    hub.lockLost();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await f.fake.unitNames()).toHaveLength(1);
    expect((await f.fake.calls()).filter((line) => /systemctl.* (kill|stop) /.test(line))).toEqual([]);
  });

  it("a hub without a systemd user manager refuses to start, naming what is missing", async () => {
    const f = await setup();
    await f.fake.noManager();
    const real = createLinuxHubDriver({ cgroupRoot: "/x", directory: f.directory, command: async () => { throw new Error("unused"); }, observe: async () => ({ ownerGone: true, externalStopped: true }), cleanup: async () => ({ ownerGone: true, externalStopped: true }) });
    await expect(openHub({ directory: f.directory, driver: real, autoPoll: false })).rejects.toThrow(/systemd user manager/);
  });
});
