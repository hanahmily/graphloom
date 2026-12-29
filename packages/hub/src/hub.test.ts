// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdir, mkdtemp, readFile, rm, utimes, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { HubContinuation, HubLaunch, HubLaunchReport, HubObservation, HubSubmission } from "@graphloom/sdk";
import { assertHubGrant, openHub, submissionBlocker, submissionExiting } from "./hub.js";
import { checkHubStateFormat, HubStateFormatError } from "./store.js";
import type { Hub } from "./hub.js";
import type { HubDriver, HubExecutionObservation, HubSubmitRequest } from "./types.js";
import type { HubLaunchMemory } from "./memory.js";

const folders: string[] = [];
const hubs: Hub[] = [];
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.close({ graceMs: 0 }).catch(() => undefined);
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});
class FakeDriver implements HubDriver {
  launches: { launch: HubLaunch; submission: HubSubmission }[] = [];
  executions = new Map<string, HubExecutionObservation>();
  stops: string[] = [];
  grants: string[] = [];
  prepareFailure = false;
  unknownCleanup = false;
  settleInput?: NonNullable<HubDriver["settleInput"]>;
  settled?: NonNullable<HubDriver["settled"]>;
  logs: string[] = [];
  async probe(): Promise<void> {}
  async appendLog(_launch: HubLaunch, _submission: HubSubmission, line: string): Promise<void> { this.logs.push(line); }
  async prepare(launch: HubLaunch, submission: HubSubmission) {
    this.launches.push({ launch, submission });
    if (this.prepareFailure) throw new Error("pinned runtime unavailable");
    this.executions.set(launch.id, { execution: "live", ownerGone: false, externalStopped: false });
    return { bootId: "boot", pid: 1234, startTime: "42" };
  }
  async grant(launch: HubLaunch): Promise<void> { this.grants.push(launch.id); }
  async inspect(launch: HubLaunch): Promise<HubExecutionObservation> { return this.executions.get(launch.id) ?? { execution: "drained", ownerGone: true, externalStopped: true }; }
  async stop(launch: HubLaunch): Promise<void> { this.stops.push(launch.id); }
  async kill(launch: HubLaunch): Promise<void> {
    if (!this.unknownCleanup) this.executions.set(launch.id, { execution: "drained", ownerGone: true, externalStopped: true });
  }
  /** The run records a stop while its launch still lives: polling sees it, as the real driver's does. */
  observe(s: HubSubmission, observed: HubObservation): void {
    this.executions.set(s.launch!.id, { execution: "live", ownerGone: false, externalStopped: false, observation: observed });
  }
  finish(s: HubSubmission, continuation: HubContinuation = { kind: "complete" }, progressRevision = 0): void {
    this.executions.set(s.launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: observation(continuation, progressRevision) });
  }
}
function observation(continuation: HubContinuation, progressRevision = 0): HubObservation {
  return { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: continuation.kind === "automatic" ? continuation.stateRevision : 1, progressRevision, status: continuation.kind === "complete" ? "succeeded" : "stopped", continuation };
}
function request(key?: string): HubSubmitRequest {
  return {
    ...(key === undefined ? {} : { key }), requestDigest: createHash("sha256").update("task").digest("hex"),
    input: { task: "graph: hello\n", config: "{}\n", taskPath: "/tasks/task.yaml", repoPath: "/repos/example", baseCommit: "a".repeat(40), bundlePath: "/plugins/hello", bundleDigest: "b".repeat(64), runtimePath: "/runtime/main.js", runtimeDigest: "c".repeat(64) },
  };
}
async function fixture(limit = 1) {
  const directory = await mkdtemp(path.join(tmpdir(), "graphloom-hub-"));
  folders.push(directory);
  const driver = new FakeDriver();
  let now = 100000;
  let mono = 0;
  const options = { directory, driver, autoPoll: false, now: () => now, monotonic: () => mono, random: () => 0, config: { maxConcurrentRuns: limit, retry: { baseDelayMs: 10, maxDelayMs: 100, maxElapsedMs: 100000 }, shutdownGraceMs: 0 } };
  const hub = await openHub(options);
  hubs.push(hub);
  return { directory, driver, hub, options, advance: (ms: number) => { now += ms; mono += ms; }, wall: (ms: number) => { now += ms; } };
}
async function accepted(hub: Hub, key?: string): Promise<HubSubmission> {
  const result = await hub.submit(request(key));
  if ("archived" in result) throw new Error("unexpected tombstone");
  return result;
}
const retry = (fingerprint = "provider-a"): HubContinuation => ({ kind: "automatic", cause: "transient-provider", fingerprint, stateRevision: 1 });

describe("durable shared run slots", () => {
  it("serializes concurrent submissions, reserves before spawn, and starts only the limit", async () => {
    const { hub, directory, driver } = await fixture(2);
    const original = driver.prepare.bind(driver);
    driver.prepare = async (launch, s) => {
      const snapshot = JSON.parse(await readFile(path.join(directory, "scheduler.json"), "utf8"));
      expect(snapshot.submissions[s.id].launch.id).toBe(launch.id);
      expect(snapshot.submissions[s.id].launch.phase).toBe("reserved");
      expect(Object.values(snapshot.submissions).filter((item) => (item as HubSubmission).launch)).toHaveLength(driver.launches.length + 1);
      return original(launch, s);
    };
    await Promise.all(Array.from({ length: 5 }, () => accepted(hub)));
    await hub.tick();
    expect(hub.list().occupiedSlots).toBe(2);
    expect(driver.grants).toHaveLength(2);
    expect(hub.list().submissions.filter((s) => s.state === "queued")).toHaveLength(3);
  });
  it("never releases a slot for child exit alone, external uncertainty, or owner still alive", async () => {
    const { hub, driver } = await fixture();
    const a = await accepted(hub); const b = await accepted(hub);
    await hub.tick();
    const launch = hub.inspect(a.id).launch!;
    for (const result of [
      { execution: "drained", ownerGone: true, externalStopped: false },
      { execution: "drained", ownerGone: false, externalStopped: true },
      { execution: "uncertain", ownerGone: true, externalStopped: true },
    ] satisfies HubExecutionObservation[]) {
      driver.executions.set(launch.id, result);
      await hub.tick();
      expect(hub.list().occupiedSlots).toBe(1);
      expect(hub.inspect(b.id).launch).toBeUndefined();
    }
    driver.finish(hub.inspect(a.id));
    await hub.tick();
    expect(hub.inspect(a.id).state).toBe("succeeded");
    expect(hub.inspect(b.id).state).toBe("running");
  });
  it("holds running work when reducing the limit, and persists zero admission across restart", async () => {
    const f = await fixture(2);
    const a = await accepted(f.hub); const b = await accepted(f.hub); await accepted(f.hub);
    await f.hub.tick(); await f.hub.setLimit(0);
    expect(f.hub.list()).toMatchObject({ occupiedSlots: 2, maxConcurrentRuns: 0 });
    expect(f.driver.stops).toHaveLength(0);
    f.driver.finish(f.hub.inspect(a.id)); f.driver.finish(f.hub.inspect(b.id));
    await f.hub.tick();
    expect(f.driver.launches).toHaveLength(2);
    await f.hub.close({ graceMs: 0 });
    const reopened = await openHub({ ...f.options, config: { maxConcurrentRuns: 9 } }); hubs.push(reopened);
    expect(reopened.list().maxConcurrentRuns).toBe(0);
    await reopened.setLimit(1); await reopened.tick();
    expect(reopened.list().occupiedSlots).toBe(1);
  });
  it("persists held and cancel intent before signalling and coalesces duplicate resume", async () => {
    const { hub, driver, directory } = await fixture();
    const s = await accepted(hub); await hub.tick();
    driver.stop = async () => {
      const snapshot = JSON.parse(await readFile(path.join(directory, "scheduler.json"), "utf8"));
      expect(snapshot.submissions[s.id].desiredAction).toBe("hold");
    };
    await hub.pause(s.id, { commandId: "hold" });
    expect(hub.inspect(s.id).state).toBe("stopping");
    driver.finish(hub.inspect(s.id), retry()); await hub.tick();
    expect(hub.inspect(s.id).state).toBe("paused");
    await Promise.all([hub.resume(s.id, { commandId: "again" }), hub.resume(s.id, { commandId: "again" })]);
    await hub.tick();
    expect(driver.launches).toHaveLength(2);
    await hub.resume(s.id, { commandId: "another" }); await hub.tick();
    expect(driver.launches).toHaveLength(2);
    driver.stop = async () => undefined;
    await hub.cancel(s.id); driver.finish(hub.inspect(s.id), retry()); await hub.tick();
    expect(hub.inspect(s.id).state).toBe("canceled");
    await expect(hub.resume(s.id)).rejects.toThrow(/canceled/);
  });
  it("tells the driver each launch that settled and each cancel without one, so a run that ended gets its teardown (§20)", async () => {
    const { hub, driver } = await fixture(2);
    const seen: Array<{ id: string; state: string; launch: boolean }> = [];
    driver.settled = async (submission) => { seen.push({ id: submission.id, state: submission.state, launch: submission.launch !== undefined }); };
    // Canceled while it ran: once its launch drained, not before.
    const running = await accepted(hub, "running"); await hub.tick();
    await hub.cancel(running.id);
    expect(seen).toEqual([]);
    driver.finish(hub.inspect(running.id), retry()); await hub.tick();
    expect(seen).toEqual([{ id: running.id, state: "canceled", launch: false }]);
    // Canceled before any launch: at once.
    await hub.setLimit(0);
    const queued = await accepted(hub, "queued");
    await hub.cancel(queued.id);
    expect(seen.at(-1)).toEqual({ id: queued.id, state: "canceled", launch: false });
    // A completed run, and a paused one: the driver asks the run's own state whether it ended.
    await hub.setLimit(1);
    const done = await accepted(hub, "done"); await hub.tick();
    driver.finish(hub.inspect(done.id)); await hub.tick();
    expect(seen.at(-1)).toEqual({ id: done.id, state: "succeeded", launch: false });
    const paused = await accepted(hub, "paused"); await hub.tick();
    await hub.pause(paused.id); driver.finish(hub.inspect(paused.id), retry()); await hub.tick();
    expect(seen.at(-1)).toEqual({ id: paused.id, state: "paused", launch: false });
    // A pause with nothing launched settles nothing.
    await hub.setLimit(0);
    const held = await accepted(hub, "held");
    const count = seen.length;
    await hub.pause(held.id);
    expect(seen).toHaveLength(count);
    // A driver failure changes nothing about the submission.
    driver.settled = async () => { throw new Error("runtime gone"); };
    const failing = await accepted(hub, "failing");
    await hub.cancel(failing.id);
    expect(hub.inspect(failing.id).state).toBe("canceled");
  });
  it("coalesces slow observations without delaying pause or limit mutations", async () => {
    const { hub, driver } = await fixture(); const s = await accepted(hub); await hub.tick();
    let release: () => void = () => undefined;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const inspect = driver.inspect.bind(driver);
    let reads = 0;
    driver.inspect = async (launch) => { reads++; await barrier; return inspect(launch); };
    const ticks = Array.from({ length: 50 }, () => hub.tick());
    await Promise.race([
      Promise.all([hub.pause(s.id), hub.setLimit(0)]),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("slow read blocked mutation writer")), 500)),
    ]);
    expect(reads).toBe(1);
    expect(hub.inspect(s.id).desiredAction).toBe("hold");
    release(); await Promise.all(ticks);
    expect(hub.list().maxConcurrentRuns).toBe(0);
    expect(hub.inspect(s.id).desiredAction).toBe("hold");
  });
  it("fences grants by durable generation, withdrawal, and allowStopping identity", async () => {
    const { hub, directory } = await fixture();
    const s = await accepted(hub); await hub.tick();
    const current = hub.inspect(s.id);
    const grant = { hubId: current.hubId, submissionId: current.id, runId: current.runId, launchId: current.launch!.id, generation: current.generation };
    await assertHubGrant(directory, grant);
    await expect(assertHubGrant(directory, { ...grant, generation: 0 })).rejects.toThrow(/stale/);
    await hub.pause(s.id);
    await expect(assertHubGrant(directory, grant)).rejects.toThrow(/withdrawn/);
    await assertHubGrant(directory, grant, { allowStopping: true });
  });
});

describe("input and command durability", () => {
  it("captures immutable input and deduplicates identical keyed requests, including archives", async () => {
    const { hub, driver } = await fixture();
    const s = await accepted(hub, "ticket-1");
    expect(await readFile(s.input.taskFile, "utf8")).toBe("graph: hello\n");
    expect((await hub.submit(request("ticket-1"))).id).toBe(s.id);
    const changed = request("ticket-1"); changed.input.task = "graph: other\n";
    await expect(hub.submit(changed)).rejects.toThrow(/conflicts/);
    await hub.tick(); driver.finish(hub.inspect(s.id)); await hub.tick();
    await hub.archive(s.id);
    expect(await hub.submit(request("ticket-1"))).toMatchObject({ archived: true, id: s.id, runId: s.runId });
    expect(hub.list().submissions).toHaveLength(0);
  });
  it("updates defaults for future submissions without changing accepted retry policies or the durable limit", async () => {
    const f = await fixture(0); const first = await accepted(f.hub); await f.hub.close({ graceMs: 0 });
    const next = await openHub({ ...f.options, config: { maxConcurrentRuns: 10, retry: { maxAutomaticResumes: 2 } } }); hubs.push(next);
    const second = await accepted(next);
    expect(next.list().maxConcurrentRuns).toBe(0);
    expect(next.inspect(first.id).retry.maxAutomaticResumes).toBe(5);
    expect(second.retry.maxAutomaticResumes).toBe(2);
  });
  it("committed command IDs survive reopening, and uncommitted journal suffixes do not", async () => {
    const f = await fixture(0); const s = await accepted(f.hub);
    await f.hub.pause(s.id, { commandId: "same" });
    await expect(f.hub.resume(s.id, { commandId: "same" })).rejects.toThrow(/conflicts/);
    await f.hub.close({ graceMs: 0 });
    const journal = path.join(f.directory, "submissions", s.id, "commands.ndjson");
    await appendFile(journal, "not committed or valid JSON\n");
    const next = await openHub(f.options); hubs.push(next);
    await next.pause(s.id, { commandId: "same" });
    await next.resume(s.id, { commandId: "new" });
    expect(await readFile(journal, "utf8")).not.toContain("not committed");
  });
  it("refuses a competing daemon and refuses corrupt state rather than creating an empty queue", async () => {
    const f = await fixture();
    await expect(openHub(f.options)).rejects.toThrow(/locked/);
    await f.hub.close({ graceMs: 0 });
    await writeFile(path.join(f.directory, "scheduler.json"), '{"schemaVersion":2}');
    await expect(openHub(f.options)).rejects.toThrow(/schema/);
    expect(await readFile(path.join(f.directory, "scheduler.json"), "utf8")).toBe('{"schemaVersion":2}');
  });
  it("refuses a newer state format before writing, naming it, and reads its own (docs/design-run-hub.md §9.2)", async () => {
    const f = await fixture();
    await f.hub.close({ graceMs: 0 });
    await checkHubStateFormat(f.directory);
    const own = await readFile(path.join(f.directory, "scheduler.json"), "utf8");
    const newer = own.replace('"schemaVersion":1', '"schemaVersion":3');
    await writeFile(path.join(f.directory, "scheduler.json"), newer);
    await expect(checkHubStateFormat(f.directory)).rejects.toThrow(HubStateFormatError);
    await expect(checkHubStateFormat(f.directory)).rejects.toThrow(/has format 3 .*reads format 1: a newer GraphLoom wrote it/);
    await expect(openHub(f.options)).rejects.toThrow(HubStateFormatError);
    expect(await readFile(path.join(f.directory, "scheduler.json"), "utf8")).toBe(newer);
    // A missing store is a new hub.
    await checkHubStateFormat(path.join(f.directory, "absent"));
  });
  it("holds new launches while running ones continue, still queues, and admits nothing until reopened", async () => {
    const f = await fixture(2);
    const a = await accepted(f.hub);
    await f.hub.tick();
    expect(f.hub.inspect(a.id).state).toBe("running");
    f.hub.holdNewLaunches("restart when idle: GraphLoom 9.9.9 is installed");
    const b = await accepted(f.hub);
    await f.hub.tick();
    expect(f.hub.list()).toMatchObject({ occupiedSlots: 1, launchesHeld: "restart when idle: GraphLoom 9.9.9 is installed" });
    expect(f.hub.inspect(b.id)).toMatchObject({ state: "queued" });
    expect(f.hub.knowsKey("absent", false)).toBe(false);
    f.driver.finish(f.hub.inspect(a.id));
    await f.hub.tick();
    expect(f.hub.inspect(a.id).state).toBe("succeeded");
    expect(f.hub.list().occupiedSlots).toBe(0);
    expect(f.hub.inspect(b.id).launch).toBeUndefined();
    // Nothing of the hold persists: the restarted hub admits as usual.
    await f.hub.close({ graceMs: 0 });
    const reopened = await openHub(f.options); hubs.push(reopened);
    await reopened.tick();
    expect(reopened.list().launchesHeld).toBeUndefined();
    expect(reopened.inspect(b.id).state).toBe("running");
  });
  it("stops admitting at a hold that lands while a launch prepares", async () => {
    const f = await fixture(3);
    const original = f.driver.prepare.bind(f.driver);
    f.driver.prepare = async (launch, s) => { f.hub.holdNewLaunches("restart when idle: test"); return original(launch, s); };
    await accepted(f.hub); await accepted(f.hub); await accepted(f.hub);
    await f.hub.tick();
    expect(f.driver.launches).toHaveLength(1);
    expect(f.hub.list().occupiedSlots).toBe(1);
  });
  it("knows a key as submit scopes it, real and rehearsal apart", async () => {
    const f = await fixture(0);
    await accepted(f.hub, "fix-1");
    expect(f.hub.knowsKey("fix-1", false)).toBe(true);
    expect(f.hub.knowsKey("fix-1", true)).toBe(false);
  });
  it("looks a key up as submit scopes it: live state, tombstone, purge, rehearsal apart", async () => {
    const f = await fixture(1);
    expect(f.hub.lookupKey("loop:a:x:0", false)).toBeUndefined();
    const s = await accepted(f.hub, "loop:a:x:0");
    expect(f.hub.lookupKey("loop:a:x:0", false)).toEqual({ id: s.id, runId: s.runId, state: "queued", archived: false });
    expect(f.hub.lookupKey("loop:a:x:0", true)).toBeUndefined();
    await f.hub.tick();
    expect(f.hub.lookupKey("loop:a:x:0", false)).toMatchObject({ id: s.id, state: "running", archived: false });
    f.driver.finish(f.hub.inspect(s.id));
    await f.hub.tick();
    expect(f.hub.lookupKey("loop:a:x:0", false)).toMatchObject({ state: "succeeded", archived: false });
    await f.hub.archive(s.id);
    expect(f.hub.lookupKey("loop:a:x:0", false)).toEqual({ id: s.id, runId: s.runId, state: "succeeded", archived: true });
    await f.hub.markPurged(s.id);
    expect(f.hub.lookupKey("loop:a:x:0", false)).toEqual({ id: s.id, runId: s.runId, state: "succeeded", archived: true, purged: true });
    expect(f.hub.knowsKey("loop:a:x:0", false)).toBe(true);
    // The same scoping as knowsKey for every key, including a rehearsal's.
    const r = await f.hub.submit({ ...request("rk"), input: { ...request().input, rehearsal: { scenario: "operator" } } });
    expect("archived" in r).toBe(false);
    expect(f.hub.lookupKey("rk", true)).toMatchObject({ id: r.id, archived: false });
    expect(f.hub.lookupKey("rk", false)).toBeUndefined();
    expect(f.hub.knowsKey("rk", true)).toBe(true);
  });
  it("counts live submissions by key prefix: queued submissions count, terminal and archived and other prefixes and rehearsals do not", async () => {
    const f = await fixture(0);
    expect(f.hub.countLive("loop:a:")).toBe(0);
    const q = await accepted(f.hub, "loop:a:1:0");
    await accepted(f.hub, "loop:a:2:0");
    await accepted(f.hub, "loop:ab:1:0");
    await accepted(f.hub, "other");
    await accepted(f.hub);
    expect(f.hub.countLive("loop:a:")).toBe(2);
    await f.hub.cancel(q.id, { commandId: "c" });
    expect(f.hub.inspect(q.id).state).toBe("canceled");
    expect(f.hub.countLive("loop:a:")).toBe(1);
    await f.hub.archive(q.id);
    expect(f.hub.countLive("loop:a:")).toBe(1);
    expect(f.hub.countLive("loop:a:", true)).toBe(0);
    await f.hub.submit({ ...request("loop:a:9:0"), input: { ...request().input, rehearsal: { scenario: "operator" } } });
    expect(f.hub.countLive("loop:a:")).toBe(1);
    expect(f.hub.countLive("loop:a:", true)).toBe(1);
    expect(f.hub.countLive("")).toBe(4); // the empty prefix matches every keyed submission, rehearsals included
  });
  it("keeps a failed startup reservation until containment is verified then blocks instead of looping", async () => {
    const { hub, driver } = await fixture();
    driver.prepareFailure = true;
    const s = await accepted(hub); await hub.tick();
    expect(hub.inspect(s.id).launch).toBeDefined();
    expect(hub.inspect(s.id).state).toBe("blocked");
    await hub.tick();
    expect(hub.inspect(s.id).launch).toBeUndefined();
    expect(hub.inspect(s.id).state).toBe("blocked");
    expect(driver.launches).toHaveLength(1);
  });
  it("retains a failed preparation through live polling and restart until verified drainage", async () => {
    const f = await fixture();
    const prepare = f.driver.prepare.bind(f.driver);
    f.driver.prepare = async (launch, submission) => {
      await prepare(launch, submission);
      throw new Error("bootstrap containment setup failed");
    };
    const s = await accepted(f.hub); await f.hub.tick();
    const launchId = f.hub.inspect(s.id).launch!.id;
    await f.hub.tick(); await f.hub.tick();
    expect(f.hub.inspect(s.id)).toMatchObject({ state: "blocked", blocker: expect.stringContaining("bootstrap containment setup failed") });
    expect(f.hub.list().occupiedSlots).toBe(1);
    f.driver.unknownCleanup = true;
    await f.hub.close({ graceMs: 0 });
    const next = await openHub(f.options); hubs.push(next);
    expect(next.inspect(s.id).launch?.id).toBe(launchId);
    f.driver.executions.set(launchId, { execution: "drained", ownerGone: true, externalStopped: true });
    await next.tick(); await next.tick();
    expect(next.inspect(s.id)).toMatchObject({ state: "blocked", blocker: expect.stringContaining("bootstrap containment setup failed"), automaticResumes: 0 });
    expect(next.inspect(s.id).launch).toBeUndefined();
    expect(f.driver.launches).toHaveLength(1);
    expect(f.driver.grants).toHaveLength(0);
  });
  it("refuses corrupt durable launch failures instead of treating them as a retryable reservation", async () => {
    const f = await fixture(0); const s = await accepted(f.hub); await f.hub.close({ graceMs: 0 });
    const file = path.join(f.directory, "scheduler.json");
    const snapshot = JSON.parse(await readFile(file, "utf8"));
    snapshot.submissions[s.id].generation = 1;
    snapshot.submissions[s.id].launch = { id: "l-00000000-0000-0000-0000-000000000000", generation: 1, mode: "initial", phase: "reserved", reservedAt: s.acceptedAt, automatic: false, failure: { occurredAt: "invalid", message: "setup failed" } };
    await writeFile(file, JSON.stringify(snapshot));
    await expect(openHub(f.options).then((opened) => { hubs.push(opened); })).rejects.toThrow(/launch failure/);
  });
  it("preserves bounded non-ASCII launch failures across restart without faulting the hub", async () => {
    const f = await fixture(); const prepare = f.driver.prepare.bind(f.driver);
    f.driver.prepare = async (launch, submission) => {
      await prepare(launch, submission);
      throw new Error("启动失败".repeat(1024));
    };
    const s = await accepted(f.hub); await f.hub.tick();
    const reason = f.hub.inspect(s.id).blocker!;
    expect(reason.length).toBe(1024);
    expect(Buffer.byteLength(reason)).toBeGreaterThan(1024);
    expect(f.hub.list().fault).toBeUndefined();
    f.driver.unknownCleanup = true;
    await f.hub.close({ graceMs: 0 });
    const next = await openHub(f.options); hubs.push(next);
    expect(next.inspect(s.id)).toMatchObject({ state: "blocked", blocker: reason });
    expect(next.list().fault).toBeUndefined();
    expect(f.driver.launches).toHaveLength(1);
  });
});

describe("bounded continuation and fairness", () => {
  it("replays verified incomplete initialization after drainage and restart using the same run", async () => {
    const f = await fixture(); const a = await accepted(f.hub); await f.hub.tick();
    const initial = f.hub.inspect(a.id);
    const failedIntake: HubObservation = {
      protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 0, progressRevision: 0, status: "initialization-failed",
      continuation: { kind: "automatic", cause: "initialization-failed", fingerprint: "verified-incomplete-intake", stateRevision: 0 },
    };
    f.driver.executions.set(initial.launch!.id, { execution: "drained", ownerGone: true, externalStopped: false, observation: failedIntake });
    await f.hub.tick();
    expect(f.hub.list().occupiedSlots).toBe(1);
    expect(f.driver.grants).toHaveLength(1);
    f.driver.executions.set(initial.launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: failedIntake });
    await f.hub.tick();
    expect(f.hub.inspect(a.id)).toMatchObject({ state: "waiting", automaticResumes: 0 });
    await f.hub.close({ graceMs: 0 });
    const next = await openHub(f.options); hubs.push(next);
    expect(next.inspect(a.id).state).toBe("waiting");
    f.advance(10); await next.tick();
    expect(next.inspect(a.id)).toMatchObject({ runId: a.runId, input: a.input, state: "running", automaticResumes: 1, launch: { mode: "initial", automatic: true, generation: 2 } });
    f.driver.finish(next.inspect(a.id)); await next.tick();
    expect(next.inspect(a.id).state).toBe("succeeded");
    expect(f.driver.launches.map((entry) => entry.submission.runId)).toEqual([a.runId, a.runId]);
  });
  it("keeps repeated initialization failures within the automatic retry allowance", async () => {
    const { hub, driver, advance } = await fixture(); const a = await accepted(hub);
    await hub.updatePolicy(a.id, { ...a.retry, maxAutomaticResumes: 1 });
    await hub.tick();
    for (let attempt = 0; attempt < 2; attempt++) {
      driver.executions.set(hub.inspect(a.id).launch!.id, {
        execution: "drained", ownerGone: true, externalStopped: true,
        observation: { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 0, progressRevision: 0, status: "initialization-failed", continuation: { kind: "automatic", cause: "initialization-failed", fingerprint: "same-intake-failure", stateRevision: 0 } },
      });
      await hub.tick(); advance(100); await hub.tick();
    }
    expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", automaticResumes: 1 });
    expect(driver.launches.map((entry) => entry.launch.mode)).toEqual(["initial", "initial"]);
    expect(hub.list().occupiedSlots).toBe(0);
  });
  it("rejects remedies before initialization while allowing a plain manual retry", async () => {
    const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
    driver.executions.set(hub.inspect(a.id).launch!.id, {
      execution: "drained", ownerGone: true, externalStopped: true,
      observation: { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 0, progressRevision: 0, status: "initialization-failed", continuation: { kind: "automatic", cause: "initialization-failed", fingerprint: "intake", stateRevision: 0 } },
    });
    await hub.tick();
    await expect(hub.resume(a.id, { remedy: { reconciled: true } })).rejects.toThrow(/before initialization/);
    await hub.resume(a.id); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "running", automaticResumes: 0, launch: { mode: "initial", automatic: false } });
  });
  it("accepts a toolchain move of exact versions as a resume remedy, and refuses a path or an empty one", async () => {
    const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
    driver.finish(hub.inspect(a.id), { kind: "operator", cause: "pin-drift", evidenceRefs: [] });
    await hub.tick();
    await expect(hub.resume(a.id, { remedy: { toolchains: { go: "../../bin" } } })).rejects.toThrow(/invalid resume remedy toolchains/);
    await expect(hub.resume(a.id, { remedy: { toolchains: {} } })).rejects.toThrow(/invalid resume remedy toolchains/);
    await hub.resume(a.id, { remedy: { toolchains: { go: "1.27.4" } } }); await hub.tick();
    expect(hub.inspect(a.id).launch?.command?.remedy).toEqual({ toolchains: { go: "1.27.4" } });
  });
  it("blocks on a question the run's supervisor asked, and carries the operator's answer to the launch (core §19)", async () => {
    const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
    driver.finish(hub.inspect(a.id), { kind: "operator", cause: "question", evidenceRefs: ["ev-1"] });
    await hub.tick();
    expect(hub.inspect(a.id).state).toBe("blocked");
    await expect(hub.resume(a.id, { remedy: { answer: "grain" } })).rejects.toThrow(/needs both the question id and its text/);
    await expect(hub.resume(a.id, { remedy: { text: "per row" } })).rejects.toThrow(/needs both the question id and its text/);
    await expect(hub.resume(a.id, { remedy: { answer: "grain", text: "per row", decline: "grain" } })).rejects.toThrow(/an answer is one decision/);
    await expect(hub.resume(a.id, { remedy: { answer: "grain", text: "x".repeat(9_000) } })).rejects.toThrow(/8 KiB/);
    // A long answer (2,000 characters, beyond the old 2 KiB bound) is carried whole.
    const text = `Per row: ${"batches are an implementation detail. ".repeat(50)}`.slice(0, 2_000);
    await hub.resume(a.id, { remedy: { answer: "grain", text } }); await hub.tick();
    expect(hub.inspect(a.id).launch?.command?.remedy).toEqual({ answer: "grain", text });
  });
  it("carries a plugin update's bundle to the launch and records the driver's settled input", async () => {
    const { hub, driver, directory } = await fixture(); const a = await accepted(hub); await hub.tick();
    driver.finish(hub.inspect(a.id), { kind: "operator", cause: "pin-drift", evidenceRefs: [] });
    await hub.tick();
    const plugin = { bundlePath: "/plugins/hello-2", bundleDigest: "d".repeat(64) };
    await expect(hub.resume(a.id, { remedy: { plugin } })).rejects.toThrow(/needs updatePlugin/);
    await expect(hub.resume(a.id, { remedy: { updatePlugin: true, plugin: { ...plugin, bundlePath: "relative" } } })).rejects.toThrow(/invalid resume remedy plugin/);
    await expect(hub.resume(a.id, { remedy: { updatePlugin: true, plugin: { ...plugin, extra: "x" } as typeof plugin } })).rejects.toThrow(/invalid resume remedy plugin/);
    const settled: string[] = [];
    driver.settleInput = async (launch) => { settled.push(launch.id); return launch.command?.remedy?.plugin; };
    await hub.resume(a.id, { remedy: { updatePlugin: true, plugin } }); await hub.tick();
    const launch = hub.inspect(a.id).launch!;
    expect(launch.command?.remedy).toEqual({ updatePlugin: true, plugin });
    expect(hub.inspect(a.id).input.bundlePath).toBe("/plugins/hello");
    driver.finish(hub.inspect(a.id), { kind: "operator", cause: "pin-drift", evidenceRefs: [] });
    await hub.tick();
    expect(settled).toEqual([launch.id]);
    expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", input: { bundlePath: plugin.bundlePath, bundleDigest: plugin.bundleDigest } });
    // The recorded bundle survives a restart; a failing reconciliation blocks with its reason.
    await hub.close({ graceMs: 0 });
    const reopened = await openHub({ directory, driver, autoPoll: false, config: { maxConcurrentRuns: 1 } }); hubs.push(reopened);
    expect(reopened.inspect(a.id).input.bundlePath).toBe(plugin.bundlePath);
    driver.settleInput = async () => { throw new Error("link unreadable"); };
    await reopened.resume(a.id); await reopened.tick();
    driver.finish(reopened.inspect(a.id), retry());
    await reopened.tick();
    expect(reopened.inspect(a.id)).toMatchObject({ state: "blocked", blocker: "plugin reconciliation failed: link unreadable", input: { bundlePath: plugin.bundlePath } });
    // A resume accepted while the launch drained does not start another launch past the failure.
    await reopened.resume(a.id); await reopened.tick();
    const launches = driver.launches.length;
    await reopened.pause(a.id); await reopened.resume(a.id);
    expect(reopened.inspect(a.id).pendingCommand?.kind).toBe("resume");
    driver.finish(reopened.inspect(a.id), retry("other"));
    await reopened.tick(); await reopened.tick();
    expect(reopened.inspect(a.id)).toMatchObject({ state: "blocked", blocker: "plugin reconciliation failed: link unreadable" });
    expect(reopened.inspect(a.id).pendingCommand).toBeUndefined();
    expect(driver.launches).toHaveLength(launches);
  });
  it("puts a ready retry behind already queued work without blocking it while waiting", async () => {
    const { hub, driver, advance } = await fixture();
    const a = await accepted(hub); const b = await accepted(hub); const c = await accepted(hub);
    await hub.tick(); driver.finish(hub.inspect(a.id), retry()); await hub.tick();
    expect(hub.inspect(a.id).state).toBe("waiting");
    expect(hub.inspect(b.id).state).toBe("running");
    advance(10); driver.finish(hub.inspect(b.id)); await hub.tick();
    expect(hub.inspect(c.id).state).toBe("running");
    expect(hub.inspect(a.id).state).toBe("queued");
    driver.finish(hub.inspect(c.id)); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "running", automaticResumes: 1, runId: a.runId });
  });
  it("blocks three unchanged fingerprints, and a manual resume never renews allowance", async () => {
    const { hub, driver, advance } = await fixture();
    const a = await accepted(hub); await hub.tick();
    for (let i = 0; i < 3; i++) {
      driver.finish(hub.inspect(a.id), retry()); await hub.tick(); advance(100); await hub.tick();
    }
    expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", failureRepeats: 3, automaticResumes: 2 });
    await hub.resume(a.id); await hub.tick();
    driver.finish(hub.inspect(a.id), retry()); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", automaticResumes: 2 });
  });
  it("carries an explicit remedy through a queued retry or an unobserved crash", async () => {
    for (const unknownCrash of [false, true]) {
      const { hub, driver, advance } = await fixture();
      const a = await accepted(hub); await hub.tick(); await hub.setLimit(0);
      if (unknownCrash) driver.executions.set(hub.inspect(a.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true });
      else driver.finish(hub.inspect(a.id), retry());
      await hub.tick(); advance(10); await hub.tick();
      expect(hub.inspect(a.id)).toMatchObject({ state: "queued", automaticPending: true });
      await hub.resume(a.id, { commandId: "operator-remedy", remedy: { reconciled: true } });
      await hub.setLimit(1); await hub.tick();
      expect(hub.inspect(a.id)).toMatchObject({
        state: "running", automaticResumes: 0,
        launch: { mode: "resume", automatic: false, command: { id: "operator-remedy", remedy: { reconciled: true } } },
      });
    }
  });
  it("accepted progress clears repeated-fingerprint count but not total allowance or retry epoch", async () => {
    const { hub, driver, advance } = await fixture();
    const a = await accepted(hub); await hub.tick();
    driver.finish(hub.inspect(a.id), retry()); await hub.tick();
    const first = hub.inspect(a.id).retryStartedAt;
    advance(10); await hub.tick();
    driver.finish(hub.inspect(a.id), retry(), 1); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "waiting", failureRepeats: 1, automaticResumes: 1, retryStartedAt: first });
  });
  it("requires both elapsed delay and wall deadline; backward/forward jumps cannot shortcut a retry", async () => {
    const { hub, driver, wall, advance } = await fixture();
    const a = await accepted(hub); await hub.tick(); driver.finish(hub.inspect(a.id), retry()); await hub.tick();
    wall(5000); await hub.tick(); expect(hub.inspect(a.id).state).toBe("waiting");
    wall(-10000); advance(10); await hub.tick(); expect(hub.inspect(a.id).state).toBe("waiting");
    wall(5000); await hub.tick(); expect(hub.inspect(a.id).state).toBe("running");
  });
  it("blocks provider reset outside the retry window and rechecks deadline before admission", async () => {
    const f = await fixture(); const a = await accepted(f.hub); await f.hub.tick();
    f.driver.finish(f.hub.inspect(a.id), { ...retry(), kind: "automatic", cause: "provider-cooldown", fingerprint: "quota", stateRevision: 1, notBefore: new Date(300000).toISOString() });
    await f.hub.tick(); expect(f.hub.inspect(a.id).blocker).toMatch(/retry window/);
    await f.hub.resume(a.id); await f.hub.tick(); f.driver.finish(f.hub.inspect(a.id), retry("new")); await f.hub.tick();
    await f.hub.setLimit(0); f.advance(100001); await f.hub.tick(); await f.hub.setLimit(1); await f.hub.tick();
    expect(f.hub.inspect(a.id).state).toBe("blocked");
  });
  it("unknown or operator continuations never become automatic retries", async () => {
    const { hub, driver, advance } = await fixture();
    const a = await accepted(hub); await hub.tick();
    driver.finish(hub.inspect(a.id), { kind: "operator", cause: "reconciliation", evidenceRefs: ["effect"] });
    await hub.tick(); advance(1000); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", automaticResumes: 0 });
    expect(driver.launches).toHaveLength(1);
  });
  it("holds an invalid observation's reservation, refusing a forged completion", async () => {
    const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
    const launch = hub.inspect(a.id).launch!;
    driver.executions.set(launch.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: { ...observation({ kind: "complete" }), status: "stopped" } });
    await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "blocked" });
    expect(hub.list().occupiedSlots).toBe(1);
  });
  it("refuses initial replay observations that claim existing controller progress", async () => {
    const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
    driver.finish(hub.inspect(a.id), { kind: "automatic", cause: "initialization-failed", fingerprint: "contradiction", stateRevision: 1 }, 1);
    await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", blocker: expect.stringContaining("invalid continuation") });
    expect(hub.list().occupiedSlots).toBe(1);
  });
});

describe("restart reconciliation", () => {
  it("retains uncertain slots across shutdown and reconciles all of them before starting new work", async () => {
    const f = await fixture(); const a = await accepted(f.hub); const b = await accepted(f.hub); await f.hub.tick();
    f.driver.unknownCleanup = true;
    await f.hub.close({ graceMs: 0 });
    const next = await openHub(f.options); hubs.push(next);
    expect(next.list().occupiedSlots).toBe(1);
    expect(next.inspect(b.id).state).toBe("queued");
    expect(next.inspect(a.id).launch).toBeDefined();
    expect(f.driver.launches).toHaveLength(1);
    f.driver.unknownCleanup = false;
  });
  it("recovers a drained reserved launch without creating a second run identity", async () => {
    const f = await fixture(0); const a = await accepted(f.hub); await f.hub.close({ graceMs: 0 });
    const file = path.join(f.directory, "scheduler.json");
    const snapshot = JSON.parse(await readFile(file, "utf8"));
    snapshot.config.maxConcurrentRuns = 1;
    snapshot.submissions[a.id].generation = 1;
    snapshot.submissions[a.id].state = "starting";
    snapshot.submissions[a.id].launch = { id: "l-00000000-0000-0000-0000-000000000000", generation: 1, mode: "initial", phase: "reserved", reservedAt: a.acceptedAt, automatic: false };
    await writeFile(file, JSON.stringify(snapshot));
    const next = await openHub(f.options); hubs.push(next);
    expect(next.inspect(a.id)).toMatchObject({ runId: a.runId, generation: 2, state: "running", automaticResumes: 0 });
    expect(f.driver.launches[0]?.launch.mode).toBe("initial");
  });
  it("recognizes a matched planned interruption without spending a failure resume", async () => {
    const f = await fixture(); const a = await accepted(f.hub); await f.hub.tick();
    f.driver.stop = async (launch) => {
      f.driver.finish(f.hub.inspect(a.id), { kind: "automatic", cause: "service-interruption", fingerprint: "planned", stateRevision: 1, interruptionCommandId: launch.stopCommandId! });
    };
    f.driver.kill = async () => undefined;
    await f.hub.close({ graceMs: 0 });
    const next = await openHub(f.options); hubs.push(next);
    const pass = next.inspect(a.id);
    expect(pass).toMatchObject({ state: "running", automaticResumes: 0, launch: { mode: "reconcile", automatic: true, command: { kind: "service-interruption" } } });
    f.driver.finish(pass, { kind: "automatic", cause: "service-interruption", fingerprint: "planned", stateRevision: 1, interruptionCommandId: pass.launch!.command!.id });
    await next.tick();
    expect(next.inspect(a.id)).toMatchObject({ state: "running", automaticResumes: 0, launch: { mode: "resume", automatic: true } });
    f.driver.finish(next.inspect(a.id)); await next.tick();
    expect(next.inspect(a.id).state).toBe("succeeded");
  });
});

describe("archive index", () => {
  async function cancelAndArchive(hub: Hub, key: string): Promise<HubSubmission> {
    const s = await accepted(hub, key);
    await hub.cancel(s.id, { commandId: `cancel-${key}` });
    await hub.archive(s.id);
    return s;
  }
  it("records each archived submission durably, keeps its tombstone, and reloads it", async () => {
    const f = await fixture(0);
    const s = await accepted(f.hub, "ticket-9");
    await f.hub.cancel(s.id, { commandId: "c" });
    await f.hub.archive(s.id);
    await f.hub.archive(s.id);
    const [entry] = f.hub.archived();
    expect(f.hub.archived()).toHaveLength(1);
    expect(entry).toMatchObject({ archived: true, id: s.id, runId: s.runId, key: "ticket-9", repoPath: "/repos/example", taskPath: "/tasks/task.yaml", requestDigest: s.requestDigest, acceptedAt: s.acceptedAt, state: "canceled" });
    expect(Date.parse(entry!.archivedAt)).toBeGreaterThan(0);
    await f.hub.close({ graceMs: 0 });
    const reopened = await openHub(f.options); hubs.push(reopened);
    expect(reopened.archived()).toEqual([entry]);
    expect(await reopened.submit(request("ticket-9"))).toMatchObject({ archived: true, id: s.id });
  });
  it("marks an archived entry purged in place, keeps the first time, and refuses a live submission", async () => {
    const f = await fixture(0);
    const first = await cancelAndArchive(f.hub, "p1");
    const second = await cancelAndArchive(f.hub, "p2");
    const live = await accepted(f.hub, "p3");
    await expect(f.hub.markPurged(live.id)).rejects.toThrow(`hub submission ${live.id} is queued, not archived`);
    await expect(f.hub.markPurged("s-unknown")).rejects.toThrow("unknown hub submission s-unknown");
    expect(f.hub.archivedSubmission(live.id)).toBeUndefined();
    const before = f.hub.archived();
    const marked = await f.hub.markPurged(first.runId);
    expect(marked).toEqual({ ...before[0], purgedAt: expect.any(String) });
    expect((await f.hub.markPurged(first.id))?.purgedAt).toBe(marked!.purgedAt);
    expect(f.hub.archived().map((entry) => [entry.id, entry.purgedAt !== undefined])).toEqual([[first.id, true], [second.id, false]]);
    expect(f.hub.archivedSubmission(first.id)).toMatchObject({ tombstone: { id: first.id, runId: first.runId }, entry: { purgedAt: marked!.purgedAt } });
    await f.hub.close({ graceMs: 0 });
    const reopened = await openHub(f.options); hubs.push(reopened);
    expect(reopened.archived()[0]).toEqual(marked);
  });
  it("records what the describe hook reads, and archives without it when the hook fails", async () => {
    const f = await fixture(0); await f.hub.close({ graceMs: 0 });
    let fail = false;
    const hub = await openHub({ ...f.options, describeArchive: async (s) => {
      if (fail) throw new Error("task unreadable");
      return { graph: "hello", request: { graph: "hello", digest: "d".repeat(64), firstLine: "Fix the widgets" }, stateDir: `/hub/runs/${s.runId}` };
    } }); hubs.push(hub);
    const first = await cancelAndArchive(hub, "a");
    fail = true;
    await cancelAndArchive(hub, "b");
    const [a, b] = hub.archived();
    expect(a).toMatchObject({ graph: "hello", request: { firstLine: "Fix the widgets" }, stateDir: `/hub/runs/${first.runId}` });
    expect(b).not.toHaveProperty("graph"); expect(b).not.toHaveProperty("request");
  });
  it("evicts the oldest entries past its count and byte bounds; tombstones keep every key", async () => {
    const f = await fixture(0); await f.hub.close({ graceMs: 0 });
    const hub = await openHub({ ...f.options, archiveIndexBounds: { entries: 3, bytes: 1024 * 1024 } }); hubs.push(hub);
    const ids: string[] = [];
    for (const key of ["k1", "k2", "k3", "k4", "k5"]) ids.push((await cancelAndArchive(hub, key)).id);
    expect(hub.archived().map((entry) => entry.id)).toEqual(ids.slice(2));
    expect(await hub.submit(request("k1"))).toMatchObject({ archived: true, id: ids[0] });
    await hub.close({ graceMs: 0 });
    const small = await openHub({ ...f.options, archiveIndexBounds: { entries: 100, bytes: 1200 } }); hubs.push(small);
    await cancelAndArchive(small, "k6");
    const kept = small.archived();
    expect(kept.length).toBeLessThan(4);
    expect(kept.at(-1)?.key).toBe("k6");
    expect(Buffer.byteLength(await readFile(path.join(f.directory, "archive-index.json"), "utf8"))).toBeLessThanOrEqual(1200 + 1);
  });
  it("still names the unpurged submissions its index dropped, with a time they were archived at or before, for as long as their run directory exists", async () => {
    const f = await fixture(0); await f.hub.close({ graceMs: 0 });
    const options = { ...f.options, archiveIndexBounds: { entries: 2, bytes: 1024 * 1024 } };
    const hub = await openHub(options); hubs.push(hub);
    const archived = [];
    for (const key of ["k1", "k2", "k3", "k4"]) { archived.push(await cancelAndArchive(hub, key)); f.advance(60_000); }
    const [k1, k2, k3, k4] = archived as [typeof archived[0], typeof archived[0], typeof archived[0], typeof archived[0]];
    const everything = new Set(archived.map((item) => item.runId));
    const times = Object.fromEntries((JSON.parse(await readFile(path.join(f.directory, "scheduler.json"), "utf8")) as { tombstones: { id: string; archivedAt: string }[] }).tombstones.map((item) => [item.id, item.archivedAt]));
    expect(hub.unpurgedArchives(everything)).toEqual({ total: 4, refused: [], unindexed: [{ id: k1.id, runId: k1.runId, archivedBy: times[k1.id] }, { id: k2.id, runId: k2.runId, archivedBy: times[k2.id] }] });
    // Purged runs are gone from it: an indexed one by its mark, a dropped one by its missing directory.
    await hub.markPurged(k3.id);
    expect(hub.unpurgedArchives(new Set([k2.runId, k3.runId]))).toMatchObject({ total: 2, unindexed: [{ id: k2.id }] });
    await hub.close({ graceMs: 0 });

    // A store of an older GraphLoom: its tombstones have no time, so the next one the hub knows stands for it, never an earlier one.
    const file = path.join(f.directory, "scheduler.json");
    const stored = JSON.parse(await readFile(file, "utf8")) as { tombstones: { archivedAt?: string }[] };
    for (const item of stored.tombstones) delete item.archivedAt;
    await writeFile(file, `${JSON.stringify(stored)}\n`);
    const reopened = await openHub(options); hubs.push(reopened);
    const third = reopened.archived()[0]!.archivedAt;
    expect(reopened.archived()[0]!.id).toBe(k3.id);
    expect(reopened.unpurgedArchives(everything).unindexed.map((item) => item.archivedBy)).toEqual([third, third]);
    expect(Date.parse(third)).toBeGreaterThan(Date.parse(times[k2.id]!));
    expect(k4.id).toBe(reopened.archived()[1]!.id);
  });
  it("remembers a refused purge across restarts, until one is not refused", async () => {
    const f = await fixture(0);
    const item = await cancelAndArchive(f.hub, "a");
    await cancelAndArchive(f.hub, "b");
    const before = await readFile(path.join(f.directory, "scheduler.json"), "utf8");
    await f.hub.markPurgeRefused(item.id, "its worktree has uncommitted changes");
    // The state admission counts, and older GraphLooms read, does not grow with it.
    expect(await readFile(path.join(f.directory, "scheduler.json"), "utf8")).toBe(before);
    await f.hub.close({ graceMs: 0 });
    const hub = await openHub(f.options); hubs.push(hub);
    expect(hub.unpurgedArchives(new Set())).toMatchObject({ total: 2, refused: [{ id: item.id, reason: "its worktree has uncommitted changes" }] });
    expect(await hub.submit(request("a"))).toMatchObject({ archived: true, id: item.id });
    await hub.markPurgeRefused(item.id, undefined);
    expect(hub.unpurgedArchives(new Set()).refused).toEqual([]);
    await hub.markPurgeRefused("s-unknown", "x");
    expect(hub.unpurgedArchives(new Set()).refused).toEqual([]);
    await hub.markPurgeRefused(item.id, "x");
    await hub.close({ graceMs: 0 });
    await writeFile(path.join(f.directory, "purge-refusals.json"), "{not json");
    const again = await openHub(f.options); hubs.push(again);
    expect(again.unpurgedArchives(new Set())).toMatchObject({ total: 2, refused: [] });
  });
  it("names a dropped submission the hub would purge however many refused ones are older", async () => {
    const f = await fixture(0);
    await f.hub.close({ graceMs: 0 });
    const file = path.join(f.directory, "scheduler.json");
    const stored = JSON.parse(await readFile(file, "utf8")) as { hubId: string; tombstones: unknown[] };
    const at = (i: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString();
    stored.tombstones = Array.from({ length: 10_001 }, (_, i) => ({ archived: true, id: `s-${i}`, runId: `hub-${i}`, requestDigest: "sha256:a", contentDigest: "sha256:b", archivedAt: at(i) }));
    await writeFile(file, `${JSON.stringify(stored)}\n`);
    await writeFile(path.join(f.directory, "purge-refusals.json"), JSON.stringify({ schemaVersion: 1, hubId: stored.hubId, refused: Array.from({ length: 10_000 }, (_, i) => [`s-${i}`, "dirty"]) }));
    const hub = await openHub(f.options); hubs.push(hub);
    const { total, refused, unindexed } = hub.unpurgedArchives(new Set(Array.from({ length: 10_001 }, (_, i) => `hub-${i}`)));
    expect([total, refused.length, unindexed.length]).toEqual([10_001, 10_000, 10_000]);
    expect(unindexed.at(-1)).toEqual({ id: "s-10000", runId: "hub-10000", archivedBy: at(10_000) });
  });
  it("starts empty for a store without an index and sets a damaged index aside without faulting", async () => {
    const f = await fixture(0);
    expect(f.hub.archived()).toEqual([]);
    expect(f.hub.archiveIndexError).toBeUndefined();
    await cancelAndArchive(f.hub, "x");
    await f.hub.close({ graceMs: 0 });
    await writeFile(path.join(f.directory, "archive-index.json"), "{not json");
    const hub = await openHub(f.options); hubs.push(hub);
    expect(hub.archived()).toEqual([]);
    expect(hub.archiveIndexError).toMatch(/set aside as archive-index\.json\.damaged-/);
    expect(hub.list().fault).toBeUndefined();
    await cancelAndArchive(hub, "y");
    expect(hub.archived().map((entry) => entry.key)).toEqual(["y"]);
  });
});

describe("rehearsal submissions", () => {
  const rehearsalRequest = (key?: string, rehearsal: Record<string, unknown> = { scenario: "operator" }): HubSubmitRequest => {
    const base = request(key);
    return { ...base, requestDigest: createHash("sha256").update("rehearsal task").digest("hex"), input: { ...base.input, rehearsal } as HubSubmitRequest["input"] };
  };
  it("scopes a rehearsal's key apart from a real submission's, so the same key never collides", async () => {
    const f = await fixture(0);
    const real = await accepted(f.hub, "fix-1");
    const rehearsal = await f.hub.submit(rehearsalRequest("fix-1"));
    if ("archived" in rehearsal) throw new Error("unexpected tombstone");
    expect(rehearsal.id).not.toBe(real.id);
    expect(rehearsal).toMatchObject({ key: "rehearsal:fix-1", input: { rehearsal: { scenario: "operator" } } });
    expect(rehearsal.runId).toMatch(/^rehearsal-hub-[a-f0-9-]{36}$/);
    expect(real.runId).toMatch(/^hub-[a-f0-9-]{36}$/);
    // Each key still answers its own request idempotently.
    expect((await f.hub.submit(rehearsalRequest("fix-1"))).id).toBe(rehearsal.id);
    expect((await f.hub.submit(request("fix-1"))).id).toBe(real.id);
    // The rehearsal scope's prefix is not a real submission's to take.
    await expect(f.hub.submit(request("rehearsal:fix-1"))).rejects.toThrow(/reserved for rehearsal submissions/);
  });
  it("refuses unknown or invalid rehearsal settings", async () => {
    const f = await fixture(0);
    await expect(f.hub.submit(rehearsalRequest(undefined, { scenario: "../x" }))).rejects.toThrow(/invalid rehearsal setting scenario/);
    await expect(f.hub.submit(rehearsalRequest(undefined, { commands: "all" }))).rejects.toThrow(/invalid rehearsal setting commands/);
    await expect(f.hub.submit(rehearsalRequest(undefined, { synthesized: true }))).rejects.toThrow(/invalid rehearsal setting synthesized/);
    await expect(f.hub.submit(rehearsalRequest(undefined, { stopAt: "../round1" }))).rejects.toThrow(/invalid rehearsal setting stopAt/);
    // A stop point names a node by id or name, as `rehearse --stop-at` takes it.
    const stopped = await f.hub.submit(rehearsalRequest("stop", { scenario: "happy", stopAt: "Round 1" }));
    if ("archived" in stopped) throw new Error("unexpected tombstone");
    expect(stopped.input.rehearsal).toEqual({ scenario: "happy", stopAt: "Round 1" });
  });
  it("refuses a supervisor transition for a rehearsal, whose supervisor is its scenario's script, but takes the other remedies", async () => {
    const f = await fixture(1);
    const created = await f.hub.submit(rehearsalRequest());
    if ("archived" in created) throw new Error("unexpected tombstone");
    await f.hub.tick();
    f.driver.finish(f.hub.inspect(created.id), { kind: "operator", cause: "approval", evidenceRefs: [] });
    await f.hub.tick();
    expect(f.hub.inspect(created.id).state).toBe("blocked");
    await expect(f.hub.resume(created.id, { remedy: { supervisor: "codex" } })).rejects.toThrow(/scenario's script/);
    const resumed = await f.hub.resume(created.id, { remedy: { approve: "ruling", inputs: { ruling: "stands" } } });
    expect(resumed).toMatchObject({ state: "queued", pendingCommand: { remedy: { approve: "ruling" } } });
  });
  it("lists the blocked submissions that stopped final on a plugin defect, by key prefix, and no other blocked one", async () => {
    const f = await fixture(2);
    const defect = await f.hub.submit(rehearsalRequest("defect"));
    const asked = await f.hub.submit(rehearsalRequest("asked"));
    if ("archived" in defect || "archived" in asked) throw new Error("unexpected tombstone");
    await f.hub.tick();
    f.driver.finish(f.hub.inspect(defect.id), { kind: "operator", cause: "plugin-defect", evidenceRefs: [] });
    f.driver.finish(f.hub.inspect(asked.id), { kind: "operator", cause: "approval", evidenceRefs: [] });
    await f.hub.tick();
    expect(f.hub.pluginDefects("", true)).toEqual([defect.id]);
    expect(f.hub.pluginDefects("asked", true)).toEqual([]);
    expect(f.hub.pluginDefects("loop:", false)).toEqual([]);
  });
  it("records a rehearsal's settings in its archive entry", async () => {
    const f = await fixture(0);
    const created = await f.hub.submit(rehearsalRequest("arch"));
    if ("archived" in created) throw new Error("unexpected tombstone");
    await f.hub.cancel(created.id);
    await f.hub.archive(created.id);
    expect(f.hub.archived()).toEqual([expect.objectContaining({ key: "rehearsal:arch", rehearsal: { scenario: "operator" } })]);
  });
});

describe("operator commands and launch reports (campaign findings)", () => {
  const approval: HubContinuation = { kind: "operator", cause: "approval", evidenceRefs: [] };
  const waiting = (blocker = "waiting on approval ruling: graphloom resume --approve ruling --input ruling=<text>"): HubObservation => ({ ...observation(approval), blocker });
  /** The launch drains, reporting its end as a managed launch does (or not at all, when killed). */
  const end = (driver: FakeDriver, s: HubSubmission, observed: HubObservation | undefined, report?: Partial<HubLaunchReport>) => {
    const launch = s.launch!;
    driver.executions.set(launch.id, {
      execution: "drained", ownerGone: true, externalStopped: true, ...(observed ? { observation: observed } : {}),
      ...(report ? { report: { protocolVersion: 1, launchId: launch.id, generation: launch.generation, outcome: "completed", endedAt: new Date(0).toISOString(), ...report } as HubLaunchReport } : {}),
    });
  };
  const remedy = { approve: "ruling", inputs: { ruling: "approve it" } };
  async function blockedOnApproval() {
    const f = await fixture(); const a = await accepted(f.hub); await f.hub.tick();
    end(f.driver, f.hub.inspect(a.id), waiting(), { outcome: "completed" }); await f.hub.tick();
    expect(f.hub.inspect(a.id).state).toBe("blocked");
    return { ...f, a };
  }

  it("keeps an approval a pause withdrew before the run applied it: the next plain resume applies it", async () => {
    const { hub, driver, a } = await blockedOnApproval();
    await hub.resume(a.id, { commandId: "X", remedy }); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "running", launch: { command: { id: "X", remedy } }, lastResume: { commandId: "X", status: "launched" } });
    await hub.pause(a.id);
    expect(hub.inspect(a.id).state).toBe("stopping");
    end(driver, hub.inspect(a.id), waiting(), { outcome: "error", error: "managed execution grant was withdrawn", command: { id: "X", applied: false } });
    await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "paused", pendingCommand: { id: "X", remedy }, lastResume: { commandId: "X", status: "pending" } });
    // The held approval is not answered from the record: retrying it applies it.
    expect(await hub.knownCommand(a.id, "X")).toBe(false);
    await hub.resume(a.id); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "running", launch: { automatic: false, command: { id: "X", remedy } } });
    end(driver, hub.inspect(a.id), observation({ kind: "complete" }), { command: { id: "X", applied: true } }); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "succeeded", lastResume: { commandId: "X", status: "applied" } });
    // Now a retry is answered from the record and starts nothing.
    const launches = driver.launches.length;
    expect(await hub.knownCommand(a.id, "X")).toBe(true);
    await hub.resume(a.id, { commandId: "X", remedy }); await hub.tick();
    expect(driver.launches).toHaveLength(launches);
  });

  it("takes the plugin bundle resolved again when a held --update-plugin resume is resent", async () => {
    const { hub, a } = await blockedOnApproval();
    const update = (bundlePath: string) => ({ updatePlugin: true, plugin: { bundlePath, bundleDigest: "d".repeat(64) } });
    await hub.resume(a.id, { commandId: "U", remedy: update("/plugins/old") });
    await hub.pause(a.id);
    expect(hub.inspect(a.id)).toMatchObject({ state: "paused", pendingCommand: { id: "U" } });
    await hub.resume(a.id, { commandId: "U", remedy: update("/plugins/new") });
    expect(hub.inspect(a.id).pendingCommand).toMatchObject({ id: "U", remedy: update("/plugins/new") });
  });

  it("keeps an unapplied remedy when a plain resume arrives while its withdrawn launch drains", async () => {
    const { hub, driver, a } = await blockedOnApproval();
    await hub.resume(a.id, { commandId: "X", remedy }); await hub.tick();
    await hub.pause(a.id);
    await hub.resume(a.id, { commandId: "Y" });
    expect(hub.inspect(a.id)).toMatchObject({ state: "stopping", pendingCommand: { id: "Y" }, lastResume: { commandId: "X" } });
    end(driver, hub.inspect(a.id), waiting(), { outcome: "error", error: "managed execution grant was withdrawn", command: { id: "X", applied: false } });
    await hub.tick(); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "running", launch: { automatic: false, command: { id: "X", remedy } }, lastResume: { commandId: "X", status: "launched" } });
  });

  it("re-applies a held or withdrawn resume when its command ID is resent, never reporting success for nothing", async () => {
    // Held by a pause: resending the same command ID releases the hold and applies it.
    const held = await blockedOnApproval();
    await held.hub.resume(held.a.id, { commandId: "X", remedy }); await held.hub.tick();
    await held.hub.pause(held.a.id);
    end(held.driver, held.hub.inspect(held.a.id), waiting(), { outcome: "error", error: "managed execution grant was withdrawn", command: { id: "X", applied: false } });
    await held.hub.tick();
    await held.hub.resume(held.a.id, { commandId: "X", remedy }); await held.hub.tick();
    expect(held.hub.inspect(held.a.id)).toMatchObject({ state: "running", desiredAction: "execute", launch: { command: { id: "X", remedy } } });
    // Withdrawn by a crash before the run applied it: the record says so, and the retry applies it.
    const crashed = await blockedOnApproval();
    await crashed.hub.resume(crashed.a.id, { commandId: "Y", remedy }); await crashed.hub.tick();
    end(crashed.driver, crashed.hub.inspect(crashed.a.id), undefined);
    await crashed.hub.tick();
    expect(crashed.hub.inspect(crashed.a.id)).toMatchObject({ state: "waiting", lastResume: { commandId: "Y", status: "withdrawn", reason: expect.stringContaining("resend the same command ID") } });
    expect(crashed.hub.inspect(crashed.a.id).pendingCommand).toBeUndefined();
    await crashed.hub.resume(crashed.a.id, { commandId: "Y", remedy }); await crashed.hub.tick();
    expect(crashed.hub.inspect(crashed.a.id)).toMatchObject({ state: "running", launch: { automatic: false, command: { id: "Y", remedy } }, lastResume: { commandId: "Y", status: "launched" } });
    // A different request under the same ID is still a conflict.
    await expect(crashed.hub.resume(crashed.a.id, { commandId: "Y" })).rejects.toThrow(/conflicts/);
  });

  it("blocks with the run's refusal of a remedy, keeps the earlier stop visible, and still takes a corrected one", async () => {
    const { hub, driver, a } = await blockedOnApproval();
    await hub.resume(a.id, { commandId: "wrong", remedy: { approve: "not-an-approval" } }); await hub.tick();
    const reason = 'graph hello declares no approval "not-an-approval"; it declares ruling';
    end(driver, hub.inspect(a.id), waiting(), { outcome: "refused", refusal: { cause: "invalid-remedy", reason }, command: { id: "wrong", applied: false } });
    await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", lastResume: { commandId: "wrong", status: "refused", reason } });
    expect(hub.inspect(a.id).blocker).toBe(`resume refused: ${reason}; the run still stops on: ${waiting().blocker}`);
    // The refusal is the record's answer: resending it starts nothing.
    const launches = driver.launches.length;
    await hub.resume(a.id, { commandId: "wrong", remedy: { approve: "not-an-approval" } }); await hub.tick();
    expect(driver.launches).toHaveLength(launches);
    await hub.resume(a.id, { commandId: "right", remedy }); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "running", launch: { command: { id: "right", remedy } } });
  });

  it("blocks a launch refused for a deterministic cause at once, with the cause, and never retries it", async () => {
    const { hub, driver, advance } = await fixture(); const a = await accepted(hub); await hub.tick();
    const intake: HubObservation = { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 0, progressRevision: 0, status: "initialization-failed", continuation: { kind: "automatic", cause: "initialization-failed", fingerprint: "intake", stateRevision: 0 } };
    end(driver, hub.inspect(a.id), intake, { outcome: "refused", refusal: { cause: "invalid-scenario", reason: 'no scenario named "nope"; this bundle declares: happy' } });
    await hub.tick(); advance(1000); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", blocker: 'launch refused: no scenario named "nope"; this bundle declares: happy', automaticResumes: 0 });
    expect(driver.launches).toHaveLength(1);
    // Still recoverable: a plain manual retry runs the initial launch again.
    await hub.resume(a.id); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "running", launch: { mode: "initial", automatic: false } });
  });

  it("names the retry limit reached and the last cause when automatic retries stop", async () => {
    const crash = (stateRevision: number): HubContinuation => ({ kind: "automatic", cause: "controller-crash", fingerprint: "crash", stateRevision });
    const repeated = await fixture(); const a = await accepted(repeated.hub); await repeated.hub.tick();
    for (let i = 0; i < 3; i++) {
      end(repeated.driver, repeated.hub.inspect(a.id), observation(crash(1))); await repeated.hub.tick(); repeated.advance(100); await repeated.hub.tick();
    }
    expect(repeated.hub.inspect(a.id).blocker).toBe("automatic retry stopped: the same failure repeated 3 times without accepted progress; last cause: controller-crash: the launch ended without reporting its end (killed or crashed)");
    const allowance = await fixture(); const b = await accepted(allowance.hub);
    await allowance.hub.updatePolicy(b.id, { ...b.retry, maxAutomaticResumes: 1 }); await allowance.hub.tick();
    for (const fingerprint of ["one", "two"]) {
      end(allowance.driver, allowance.hub.inspect(b.id), observation({ kind: "automatic", cause: "transient-launch", fingerprint, stateRevision: 1 }), { outcome: "error", error: `spawn git ENOENT (${fingerprint})` });
      await allowance.hub.tick(); allowance.advance(100); await allowance.hub.tick();
    }
    expect(allowance.hub.inspect(b.id).blocker).toBe("automatic retry stopped: retry allowance used (1/1 automatic resumes); last cause: transient-launch: spawn git ENOENT (two)");
  });

  it("closes the log of a launch that ended without reporting its end, and only that one", async () => {
    const { hub, driver, a } = await blockedOnApproval();
    expect(driver.logs).toEqual([]);
    await hub.resume(a.id); await hub.tick();
    end(driver, hub.inspect(a.id), observation({ kind: "automatic", cause: "controller-crash", fingerprint: "crash", stateRevision: 2 }));
    await hub.tick();
    expect(driver.logs).toHaveLength(1);
    expect(driver.logs[0]).toMatch(new RegExp(`^graphloom: run ${a.runId} waiting: the launch ended without reporting its end; the hub settled it; next attempt at `));
  });

  it("keeps a long approval stop whole, with its declared approvals, and cuts one past its bound only at a line boundary", async () => {
    const command = "Rule on it: graphloom hub resume s --approve pick --input item=A7 --input side=left";
    const approvals = [{ id: "pick", inputs: [{ name: "item", pattern: "[A-Z][0-9]+", required: true }, { name: "note" }] }];
    {
      const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
      const blocker = [`Case one: ${"x".repeat(1200)}`, `Case two: ${"y".repeat(1200)}`, command].join("\n");
      end(driver, hub.inspect(a.id), { ...waiting(blocker), approvals }, { outcome: "completed" }); await hub.tick();
      // Well past the old 1024-character cut: the whole stop, its command intact.
      expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", blocker, observation: { approvals } });
    }
    {
      const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
      const blocker = [command, ...Array.from({ length: 6 }, (_, i) => `Line ${i}: ${"z".repeat(990)}`), command].join("\n");
      end(driver, hub.inspect(a.id), waiting(blocker), { outcome: "completed" }); await hub.tick();
      const kept = hub.inspect(a.id).blocker!;
      expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(3072);
      expect(kept.startsWith(`${command}\n`)).toBe(true);
      expect(kept).toMatch(new RegExp(`\\nLine 1: z{990}\\n…\\(clipped; graphloom hub inspect ${a.id} shows the whole blocker\\)$`));
      // The observation keeps the run's own (bounded) text; only the hub's copy is cut.
      expect(hub.inspect(a.id).observation?.blocker).toBe(blocker);
    }
    {
      // Quotes grow when stored (JSON escapes them): the hub's copy is bounded as stored, and the record settles.
      const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
      const quoted = [command, ...Array.from({ length: 3 }, () => '"'.repeat(1290))].join("\n");
      end(driver, hub.inspect(a.id), waiting(quoted), { outcome: "completed" }); await hub.tick();
      const kept = hub.inspect(a.id);
      expect(kept.state).toBe("blocked");
      expect(Buffer.byteLength(JSON.stringify(kept.blocker))).toBeLessThanOrEqual(3072 + 2);
      expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThanOrEqual(16 * 1024);
    }
    {
      // A runtime that sends more than the hub's observation bound is still refused.
      const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
      end(driver, hub.inspect(a.id), waiting("w".repeat(9_000)), { outcome: "completed" }); await hub.tick();
      expect(hub.inspect(a.id)).toMatchObject({ state: "blocked", blocker: "owning runtime returned an invalid continuation observation" });
    }
  });

  it("records no blocker for a succeeded submission, whatever its completion stop said", async () => {
    const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
    end(driver, hub.inspect(a.id), { ...observation({ kind: "complete" }), blocker: "none" }); await hub.tick();
    const done = hub.inspect(a.id);
    expect(done.state).toBe("succeeded");
    expect(submissionBlocker(done)).toBeUndefined();
    await hub.archive(a.id);
    expect(hub.archived()[0]).not.toHaveProperty("blocker");
  });

  it("keeps the stop a refused plugin update answered visible beside the pin mismatch, and records the update refused", async () => {
    const { hub, driver, a } = await blockedOnApproval();
    await hub.resume(a.id, { commandId: "update", remedy: { updatePlugin: true, plugin: { bundlePath: "/plugins/hello-2", bundleDigest: "d".repeat(64) } } }); await hub.tick();
    const drift: HubObservation = { ...observation({ kind: "operator", cause: "pin-drift", evidenceRefs: [] }), stateRevision: 2, blocker: "plugin stages changed since run start: node extra added" };
    // The run records its pin mismatch before its launch drains, and a poll sees it first:
    // the submission's observation is no longer the approval wait when the launch settles.
    driver.observe(hub.inspect(a.id), drift); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "exiting", observation: { blocker: drift.blocker }, launch: { priorBlocker: waiting().blocker } });
    end(driver, hub.inspect(a.id), drift, { outcome: "completed", command: { id: "update", applied: true } });
    await hub.tick();
    expect(hub.inspect(a.id).blocker).toBe(`plugin update refused: ${drift.blocker}; the run still stops on: ${waiting().blocker}`);
    expect(hub.inspect(a.id).lastResume).toMatchObject({ commandId: "update", status: "refused", reason: `plugin update refused: ${drift.blocker}` });
  });
});

describe("a launch the OOM killer ended (docs/design-run-hub.md §6.2)", () => {
  const GiB = 1024 ** 3;
  const atLimit: HubLaunchMemory = { oom: 1, oomKill: 3, oomGroupKill: 1, maxBytes: 6 * GiB, peakBytes: 6 * GiB };
  const crashed = (progressRevision = 0) => observation({ kind: "automatic", cause: "controller-crash", fingerprint: "crash", stateRevision: 1 }, progressRevision);
  const killed = (driver: FakeDriver, s: HubSubmission, memory: HubLaunchMemory, observed: HubObservation | null = crashed()) => {
    driver.executions.set(s.launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, memory, ...(observed ? { observation: observed } : {}) });
  };

  it("retries once at the launch's own limit, then blocks naming the limit and what to change", async () => {
    const { hub, driver, advance } = await fixture(); const a = await accepted(hub); await hub.tick();
    killed(driver, hub.inspect(a.id), atLimit); await hub.tick();
    const waiting = hub.inspect(a.id);
    expect(waiting).toMatchObject({ state: "waiting", automaticPending: true, failureFingerprint: `memory-limit:${a.runId}` });
    expect(waiting.lastFailure).toBe("controller-crash: memory limit reached (6 GiB): the kernel killed the launch at its cgroup's memory.max (launchMemoryMax); peak 6 GiB");
    expect(driver.logs[0]).toMatch(new RegExp(`^graphloom: run ${a.runId} waiting: the launch was killed: memory limit reached \\(6 GiB\\)`));
    advance(1000); await hub.tick();
    expect(hub.inspect(a.id).state).toBe("running");
    // The retry reaches the same limit with no accepted progress: the working set does not fit.
    killed(driver, hub.inspect(a.id), atLimit); await hub.tick();
    const blocked = hub.inspect(a.id);
    expect(blocked.state).toBe("blocked");
    expect(blocked.blocker).toBe(`memory limit reached (6 GiB): the kernel killed the launch at its cgroup's memory.max (launchMemoryMax); peak 6 GiB; reached again on its automatic retry with no accepted progress, so the hub does not retry it: raise launchMemoryMax in hub.json and restart the hub (or lower the run's parallel jobs), then graphloom hub resume ${a.id}`);
    expect(blocked.automaticResumes).toBe(1);
    advance(100_000); await hub.tick();
    expect(hub.inspect(a.id).state).toBe("blocked");
    // The operator's resume launches it again.
    await hub.resume(a.id); await hub.tick();
    expect(hub.inspect(a.id).state).toBe("running");
  });

  it("retries again when the run made accepted progress between the kills", async () => {
    const { hub, driver, advance } = await fixture(); const a = await accepted(hub); await hub.tick();
    killed(driver, hub.inspect(a.id), atLimit, crashed(1)); await hub.tick(); advance(1000); await hub.tick();
    killed(driver, hub.inspect(a.id), atLimit, crashed(2)); await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "waiting", automaticResumes: 1 });
  });

  it("treats a kill outside the launch's own limit as a crash under the normal allowance", async () => {
    const { hub, driver, advance } = await fixture(); const a = await accepted(hub); await hub.tick();
    const outside: HubLaunchMemory = { oom: 0, oomKill: 2, oomGroupKill: 1, maxBytes: 6 * GiB };
    killed(driver, hub.inspect(a.id), outside); await hub.tick(); advance(1000); await hub.tick();
    killed(driver, hub.inspect(a.id), outside); await hub.tick();
    const s = hub.inspect(a.id);
    expect(s).toMatchObject({ state: "waiting", failureFingerprint: `memory-outside:${a.runId}`, failureRepeats: 2 });
    expect(s.lastFailure).toContain("killed by the out-of-memory killer outside the launch's own limit");
  });

  it("reconciles an unobserved kill, and keeps an operator stop with the memory cause beside it", async () => {
    const unobserved = await fixture(); const a = await accepted(unobserved.hub); await unobserved.hub.tick();
    killed(unobserved.driver, unobserved.hub.inspect(a.id), atLimit, null); await unobserved.hub.tick();
    expect(unobserved.hub.inspect(a.id)).toMatchObject({ state: "waiting", reconciliationPending: true });
    const stopped = await fixture(); const b = await accepted(stopped.hub); await stopped.hub.tick();
    killed(stopped.driver, stopped.hub.inspect(b.id), atLimit, { ...observation({ kind: "operator", cause: "reconciliation", evidenceRefs: [] }), blocker: "an effect needs reconciling" });
    await stopped.hub.tick();
    expect(stopped.hub.inspect(b.id).blocker).toMatch(/^the launch was killed: memory limit reached \(6 GiB\).*; the run stops on: an effect needs reconciling$/);
  });

  it("keeps the latest finished launch's record with the submission, and in its archive entry", async () => {
    const { hub, driver, advance } = await fixture(); const a = await accepted(hub); await hub.tick();
    const first = hub.inspect(a.id).launch!;
    killed(driver, hub.inspect(a.id), { ...atLimit, highBytes: 4 * GiB }); await hub.tick();
    expect(hub.inspect(a.id).lastLaunchMemory).toEqual({ launchId: first.id, recordedAt: new Date(100000).toISOString(), peak: 6 * GiB, high: 4 * GiB, max: 6 * GiB, oom: 1, oomKills: 3 });
    expect(hub.list().submissions[0]!.lastLaunchMemory?.launchId).toBe(first.id);
    advance(1000); await hub.tick();
    // The retry runs: the record stays the previous launch's until this one ends.
    const second = hub.inspect(a.id).launch!;
    expect(hub.inspect(a.id).lastLaunchMemory?.launchId).toBe(first.id);
    driver.executions.set(second.id, { execution: "drained", ownerGone: true, externalStopped: true, memory: { oom: 0, oomKill: 0, oomGroupKill: 0, maxBytes: 6 * GiB, peakBytes: 2 * GiB }, observation: observation({ kind: "complete" }),
      report: { protocolVersion: 1, launchId: second.id, generation: second.generation, outcome: "completed", endedAt: new Date(0).toISOString() } });
    await hub.tick();
    expect(hub.inspect(a.id)).toMatchObject({ state: "succeeded", lastLaunchMemory: { launchId: second.id, peak: 2 * GiB, max: 6 * GiB, oom: 0, oomKills: 0 } });
    await hub.archive(a.id);
    expect(hub.archived()[0]!.lastLaunchMemory).toMatchObject({ launchId: second.id, peak: 2 * GiB, oomKills: 0 });
  });

  it("reads the newest memory record on disk for a submission settled before the hub kept it", async () => {
    const f = await fixture(); const a = await accepted(f.hub); await f.hub.tick();
    f.driver.finish(f.hub.inspect(a.id)); await f.hub.tick();
    expect(f.hub.inspect(a.id).lastLaunchMemory).toBeUndefined();
    await f.hub.close({ graceMs: 0 });
    const launches = path.join(f.directory, "submissions", a.id, "launches");
    await mkdir(launches, { recursive: true });
    const older = "l-00000000-0000-0000-0000-000000000001"; const newer = "l-00000000-0000-0000-0000-000000000002";
    await writeFile(path.join(launches, `${older}.memory.json`), JSON.stringify({ oom: 0, oomKill: 0, oomGroupKill: 0, maxBytes: 6 * GiB, peakBytes: 5 * GiB }));
    await writeFile(path.join(launches, `${newer}.memory.json`), JSON.stringify({ oom: 1, oomKill: 2, oomGroupKill: 1, maxBytes: 6 * GiB, peakBytes: 6 * GiB }));
    await writeFile(path.join(launches, "l-00000000-0000-0000-0000-000000000003.memory.json"), "not json");
    await utimes(path.join(launches, `${older}.memory.json`), new Date(1000), new Date(1000));
    await utimes(path.join(launches, `${newer}.memory.json`), new Date(2000), new Date(2000));
    await utimes(path.join(launches, "l-00000000-0000-0000-0000-000000000003.memory.json"), new Date(500), new Date(500));
    const reopened = await openHub(f.options); hubs.push(reopened);
    expect(reopened.inspect(a.id).lastLaunchMemory).toEqual({ launchId: newer, recordedAt: new Date(2000).toISOString(), peak: 6 * GiB, max: 6 * GiB, oom: 1, oomKills: 2 });
    expect(JSON.parse(await readFile(path.join(f.directory, "scheduler.json"), "utf8")).submissions[a.id].lastLaunchMemory.launchId).toBe(newer);
  });

  it("ignores the cgroup's OOM record when the launch reported its end, or no OOM killer acted", async () => {
    const { hub, driver } = await fixture(); const a = await accepted(hub); await hub.tick();
    const launch = hub.inspect(a.id).launch!;
    driver.executions.set(launch.id, { execution: "drained", ownerGone: true, externalStopped: true, memory: atLimit, observation: observation({ kind: "complete" }),
      report: { protocolVersion: 1, launchId: launch.id, generation: launch.generation, outcome: "completed", endedAt: new Date(0).toISOString() } });
    await hub.tick();
    expect(hub.inspect(a.id).state).toBe("succeeded");
    const quiet = await fixture(); const b = await accepted(quiet.hub); await quiet.hub.tick();
    killed(quiet.driver, quiet.hub.inspect(b.id), { oom: 0, oomKill: 0, oomGroupKill: 0, maxBytes: 6 * GiB });
    await quiet.hub.tick();
    expect(quiet.hub.inspect(b.id).lastFailure).toBe("controller-crash: the launch ended without reporting its end (killed or crashed)");
  });
});

describe("the launch watchdog (docs/design-run-hub.md §6.3)", () => {
  /** As the real driver does, a killed launch still reports the run state its controller saved. */
  const keepStateOnKill = (driver: FakeDriver) => {
    driver.kill = async (launch: HubLaunch) => {
      const observed = driver.executions.get(launch.id)?.observation;
      driver.executions.set(launch.id, { execution: "drained", ownerGone: true, externalStopped: true, ...(observed !== undefined ? { observation: observed } : {}) });
    };
  };
  it("stops a launch whose run is final but whose controller does not exit, and settles it as the run's own stop says", async () => {
    const f = await fixture();
    keepStateOnKill(f.driver);
    const s = await accepted(f.hub);
    await f.hub.tick();
    const launch = f.hub.inspect(s.id).launch!;
    // The run saved a retryable stop, but its controller is stuck (an exit-time scan in D state).
    f.driver.observe(f.hub.inspect(s.id), observation(retry()));
    await f.hub.tick();
    f.advance(119_000);
    await f.hub.tick();
    expect(f.hub.inspect(s.id).launch?.watchdog).toBeUndefined();
    expect(f.driver.stops).toEqual([]);
    f.advance(1_000);
    await f.hub.tick();
    const stopping = f.hub.inspect(s.id);
    expect(stopping.state).toBe("stopping");
    expect(stopping.launch).toMatchObject({ stopReason: "service-interruption", watchdog: { kind: "owner-outlived-run", detail: expect.stringMatching(/the run is stopped since \S+, but its launch was still running 2m later/) } });
    expect(f.driver.stops).toContain(launch.id);
    expect(f.driver.logs.some((line) => line.startsWith("graphloom: hub watchdog: the run is stopped"))).toBe(true);
    // shutdownGraceMs (0 here) passes: the drain path kills the launch; the next poll settles it.
    await f.hub.tick();
    await f.hub.tick();
    const settled = f.hub.inspect(s.id);
    expect(settled.launch).toBeUndefined();
    expect(settled.state).toBe("waiting");
    expect(settled.lastFailure).toMatch(/^transient-provider: the run is stopped since \S+, but its launch was still running/);
    expect(f.driver.logs.at(-1)).toMatch(/the run is stopped since \S+, but its launch was still running 2m later.*the hub settled it/);
  });

  it("settles a succeeded run whose controller hung as succeeded", async () => {
    const f = await fixture();
    keepStateOnKill(f.driver);
    const s = await accepted(f.hub);
    await f.hub.tick();
    f.driver.observe(f.hub.inspect(s.id), observation({ kind: "complete" }));
    await f.hub.tick();
    f.advance(600_000);
    await f.hub.tick();
    expect(f.hub.inspect(s.id).launch?.watchdog?.kind).toBe("owner-outlived-run");
    await f.hub.tick();
    await f.hub.tick();
    expect(f.hub.inspect(s.id).state).toBe("succeeded");
  });

  it("leaves a running run alone, and a final run whose controller exits within the grace", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    await f.hub.tick();
    f.driver.observe(f.hub.inspect(s.id), { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 1, progressRevision: 0, status: "running" });
    for (let i = 0; i < 5; i++) { f.advance(600_000); await f.hub.tick(); }
    expect(f.hub.inspect(s.id).state).toBe("running");
    expect(f.driver.stops).toEqual([]);
  });

  it("stops a launch stuck above memory.high, retries it once, and blocks when it happens again without progress", async () => {
    const f = await fixture();
    keepStateOnKill(f.driver);
    const s = await accepted(f.hub);
    await f.hub.tick();
    const running: HubObservation = { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 1, progressRevision: 0, status: "running" };
    let events = 100;
    const thrash = (id: string) => {
      events += 50;
      f.driver.executions.set(id, { execution: "live", ownerGone: false, externalStopped: false, observation: running, pressure: { current: 3_900_000_000, high: 2_500_000_000, highEvents: events, fullAvg60: 12 } });
    };
    thrash(f.hub.inspect(s.id).launch!.id);
    await f.hub.tick();
    // Throttled but recovering (no new high events) resets the clock.
    f.advance(300_000);
    f.driver.executions.set(f.hub.inspect(s.id).launch!.id, { execution: "live", ownerGone: false, externalStopped: false, observation: running, pressure: { current: 1_000_000_000, high: 2_500_000_000, highEvents: events, fullAvg60: 0 } });
    await f.hub.tick();
    for (let i = 0; i < 10; i++) { thrash(f.hub.inspect(s.id).launch!.id); f.advance(60_000); await f.hub.tick(); }
    expect(f.hub.inspect(s.id).launch?.watchdog).toBeUndefined();
    thrash(f.hub.inspect(s.id).launch!.id); f.advance(60_000); await f.hub.tick();
    expect(f.hub.inspect(s.id).launch?.watchdog).toMatchObject({ kind: "memory-pressure", detail: expect.stringMatching(/memory 3\.6 GiB above its memory\.high 2\.3 GiB/) });
    expect(f.hub.list().submissions[0]!.state).toBe("stopping");
    // The controller does not answer; the drain kills the launch (it records no stop of its own).
    await f.hub.tick(); await f.hub.tick();
    const retried = f.hub.inspect(s.id);
    expect(retried.state).toBe("waiting");
    expect(retried.reconciliationPending).toBeUndefined();
    expect(retried.lastFailure).toMatch(/^controller-crash: the launch stayed under memory pressure/);
    f.advance(1_000);
    await f.hub.tick();
    const second = f.hub.inspect(s.id);
    expect(second.launch).toMatchObject({ mode: "resume", automatic: true });
    for (let i = 0; i < 12; i++) { thrash(f.hub.inspect(s.id).launch!.id); f.advance(60_000); await f.hub.tick(); }
    await f.hub.tick(); await f.hub.tick();
    const blocked = f.hub.inspect(s.id);
    expect(blocked.state).toBe("blocked");
    expect(blocked.blocker).toMatch(/memory pressure.*happened again on its automatic retry with no accepted progress/);
  });

  it("resumes a run that yielded to the watchdog's stop, and blocks when the resumed run is stopped again without progress", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    await f.hub.tick();
    const running: HubObservation = { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 1, progressRevision: 0, status: "running" };
    const stalled = () => f.driver.executions.set(f.hub.inspect(s.id).launch!.id, { execution: "live", ownerGone: false, externalStopped: false, observation: running, pressure: { highEvents: 1, fullAvg60: 90 } });
    const trip = async () => { stalled(); await f.hub.tick(); f.advance(600_000); stalled(); await f.hub.tick(); };
    await trip();
    const stopId = f.hub.inspect(s.id).launch!.stopCommandId!;
    // The controller answers the stop: it records the hub's interruption and exits.
    const yielded: HubObservation = { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 2, progressRevision: 0, status: "stopped", continuation: { kind: "automatic", cause: "service-interruption", fingerprint: "yield-2", stateRevision: 2, interruptionCommandId: stopId } };
    f.driver.executions.set(f.hub.inspect(s.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: yielded });
    await f.hub.tick();
    expect(f.hub.inspect(s.id)).toMatchObject({ state: "waiting", failureFingerprint: `memory-pressure:${s.runId}` });
    f.advance(1_000);
    await f.hub.tick();
    expect(f.hub.inspect(s.id).launch).toMatchObject({ mode: "resume", automatic: true, continuationFingerprint: "yield-2" });
    // The resumed run makes no progress and stalls again.
    await trip();
    f.driver.executions.set(f.hub.inspect(s.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: { ...yielded, stateRevision: 3, continuation: { ...yielded.continuation!, stateRevision: 3, interruptionCommandId: f.hub.inspect(s.id).launch!.stopCommandId! } as HubContinuation } });
    await f.hub.tick();
    expect(f.hub.inspect(s.id)).toMatchObject({ state: "blocked", blocker: expect.stringMatching(/happened again on its automatic retry/) });
  });

  it("reconciles first a run that the watchdog's kill left with effects in flight", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    await f.hub.tick();
    const running: HubObservation = { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 1, progressRevision: 0, status: "running" };
    const stalled = () => f.driver.executions.set(f.hub.inspect(s.id).launch!.id, { execution: "live", ownerGone: false, externalStopped: false, observation: running, pressure: { highEvents: 1, fullAvg60: 90 } });
    stalled(); await f.hub.tick(); f.advance(600_000); stalled(); await f.hub.tick();
    expect(f.hub.inspect(s.id).launch?.watchdog?.kind).toBe("memory-pressure");
    f.driver.executions.set(f.hub.inspect(s.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: { ...running, status: "stopped", continuation: { kind: "operator", cause: "reconciliation", evidenceRefs: [] } } });
    await f.hub.tick();
    expect(f.hub.inspect(s.id)).toMatchObject({ state: "waiting", reconciliationPending: true });
    f.advance(1_000);
    await f.hub.tick();
    expect(f.hub.inspect(s.id).launch?.mode).toBe("reconcile");
  });

  it("starts the pressure clock over after a poll without a pressure sample", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    await f.hub.tick();
    const running: HubObservation = { protocolVersion: 1, observedAt: new Date(0).toISOString(), stateRevision: 1, progressRevision: 0, status: "running" };
    const sample = (pressure?: { highEvents: number; fullAvg60: number }) =>
      f.driver.executions.set(f.hub.inspect(s.id).launch!.id, { execution: "live", ownerGone: false, externalStopped: false, observation: running, ...(pressure !== undefined ? { pressure } : {}) });
    sample({ highEvents: 1, fullAvg60: 90 }); await f.hub.tick();
    f.advance(300_000); sample(); await f.hub.tick();
    f.advance(300_000); sample({ highEvents: 1, fullAvg60: 90 }); await f.hub.tick();
    expect(f.hub.inspect(s.id).launch?.watchdog).toBeUndefined();
    f.advance(600_000); sample({ highEvents: 1, fullAvg60: 90 }); await f.hub.tick();
    expect(f.hub.inspect(s.id).launch?.watchdog?.kind).toBe("memory-pressure");
  });

  it("can be turned off", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "graphloom-hub-"));
    folders.push(directory);
    const driver = new FakeDriver();
    let mono = 0;
    let now = 100_000;
    const hub = await openHub({ directory, driver, autoPoll: false, now: () => now, monotonic: () => mono, random: () => 0, config: { maxConcurrentRuns: 1, shutdownGraceMs: 0, watchdog: { ownerExitGraceMs: 0, memoryPressureMs: 0, memoryPressureFullPercent: 50 } } });
    hubs.push(hub);
    const s = await accepted(hub);
    await hub.tick();
    driver.observe(hub.inspect(s.id), observation(retry()));
    for (let i = 0; i < 5; i++) { mono += 3_600_000; now += 3_600_000; await hub.tick(); }
    expect(hub.inspect(s.id)).toMatchObject({ state: "exiting", launch: { runEndedAt: new Date(100_000 + 3_600_000).toISOString() } });
    expect(hub.inspect(s.id).launch?.watchdog).toBeUndefined();
    expect(driver.stops).toEqual([]);
  });
});

describe("a launch whose run is final while its processes still exit (docs/design-run-hub.md §6.3)", () => {
  const stopped = (stateRevision = 1): HubObservation => ({ ...observation(retry()), stateRevision, continuation: { ...retry(), stateRevision } as HubContinuation });
  it("shows exiting on the first poll that sees the run final, with when the run ended, and keeps the slot", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    const queued = await accepted(f.hub);
    await f.hub.tick();
    expect(f.hub.inspect(s.id).state).toBe("running");
    f.advance(5_000);
    f.driver.observe(f.hub.inspect(s.id), stopped());
    await f.hub.tick();
    const exiting = f.hub.inspect(s.id);
    const at = new Date(100_000 + 5_000).toISOString();
    expect(exiting).toMatchObject({ state: "exiting", launch: { runEndedAt: at } });
    expect(exiting.blocker).toBeUndefined();
    expect(submissionExiting(exiting)).toBe(`run stopped at ${at}; launch still exiting`);
    // It holds its slot: the next submission waits, and a key prefix still counts it live.
    expect(f.hub.list().occupiedSlots).toBe(1);
    expect(f.hub.inspect(queued.id).state).toBe("queued");
    // A later poll keeps the first time; the record is durable.
    f.advance(30_000);
    await f.hub.tick();
    expect(f.hub.inspect(s.id).launch?.runEndedAt).toBe(at);
    const snapshot = JSON.parse(await readFile(path.join(f.directory, "scheduler.json"), "utf8"));
    expect(snapshot.submissions[s.id]).toMatchObject({ state: "exiting", launch: { runEndedAt: at } });
    // The controller exits: the launch settles as the run's stop says, and the queued one starts.
    f.driver.finish(f.hub.inspect(s.id), retry());
    await f.hub.tick();
    expect(f.hub.inspect(s.id).state).toBe("waiting");
    expect(submissionExiting(f.hub.inspect(s.id))).toBeUndefined();
    expect(f.hub.inspect(queued.id).state).toBe("running");
  });

  it("does not count a resumed run's earlier stop, read before its first save, as its end", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    await f.hub.tick();
    f.driver.finish(f.hub.inspect(s.id), retry());
    await f.hub.tick();
    expect(f.hub.inspect(s.id).state).toBe("waiting");
    f.advance(1_000);
    await f.hub.tick();
    const resumed = f.hub.inspect(s.id);
    expect(resumed.launch).toMatchObject({ mode: "resume", priorStateRevision: 1 });
    // The resumed controller has not saved yet: its state still reads the earlier stop.
    f.driver.observe(resumed, stopped(1));
    for (let i = 0; i < 3; i++) { f.advance(120_000); await f.hub.tick(); }
    expect(f.hub.inspect(s.id).state).toBe("running");
    expect(f.hub.inspect(s.id).launch?.runEndedAt).toBeUndefined();
    expect(f.driver.stops).toEqual([]);
    // Its own final save is.
    f.driver.observe(f.hub.inspect(s.id), stopped(2));
    await f.hub.tick();
    expect(f.hub.inspect(s.id).state).toBe("exiting");
  });

  it("kills the launch once the configured grace passes, without the extra shutdown grace", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "graphloom-hub-"));
    folders.push(directory);
    const driver = new FakeDriver();
    const kills: string[] = [];
    const kill = driver.kill.bind(driver);
    driver.kill = async (launch: HubLaunch) => {
      kills.push(launch.id);
      const observed = driver.executions.get(launch.id)?.observation;
      await kill(launch);
      driver.executions.set(launch.id, { ...driver.executions.get(launch.id)!, ...(observed !== undefined ? { observation: observed } : {}) });
    };
    let now = 100_000;
    const hub = await openHub({ directory, driver, autoPoll: false, now: () => now, monotonic: () => now, random: () => 0, config: { maxConcurrentRuns: 1, shutdownGraceMs: 600_000, retry: { baseDelayMs: 10, maxDelayMs: 100, maxElapsedMs: 100000 }, watchdog: { ownerExitGraceMs: 45_000, memoryPressureMs: 0, memoryPressureFullPercent: 50 } } });
    hubs.push(hub);
    const s = await accepted(hub);
    await hub.tick();
    const launch = hub.inspect(s.id).launch!;
    driver.observe(hub.inspect(s.id), stopped());
    await hub.tick();
    now += 44_000;
    await hub.tick();
    expect(hub.inspect(s.id).state).toBe("exiting");
    expect(kills).toEqual([]);
    now += 1_000;
    await hub.tick();
    expect(hub.inspect(s.id).launch).toMatchObject({ watchdog: { kind: "owner-outlived-run", detail: expect.stringMatching(/still running 45s later/) } });
    expect(driver.stops).toEqual([launch.id]);
    // Killed in the same poll, not shutdownGraceMs (10 minutes here) later.
    expect(kills).toEqual([launch.id]);
    await hub.tick();
    expect(hub.inspect(s.id)).toMatchObject({ state: "waiting" });
    expect(hub.inspect(s.id).launch).toBeUndefined();
  });

  it("counts the grace from the persisted run end across a hub restart", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    await f.hub.tick();
    const launch = f.hub.inspect(s.id).launch!;
    f.driver.observe(f.hub.inspect(s.id), stopped());
    await f.hub.tick();
    const at = f.hub.inspect(s.id).launch!.runEndedAt!;
    f.advance(90_000);
    await f.hub.tick();
    // The hub process dies (a crash: nothing stops the launch, which keeps running) and starts again, its monotonic clock anew.
    const file = path.join(f.directory, "scheduler.json");
    const saved = await readFile(file, "utf8");
    const live = f.driver.executions.get(launch.id)!;
    hubs.splice(hubs.indexOf(f.hub), 1);
    await f.hub.close({ graceMs: 0 });
    await writeFile(file, saved);
    f.driver.executions.set(launch.id, live);
    f.driver.stops.length = 0;
    const kills: string[] = [];
    const kill = f.driver.kill.bind(f.driver);
    f.driver.kill = async (l: HubLaunch) => {
      kills.push(l.id);
      await kill(l);
      f.driver.executions.set(l.id, { ...f.driver.executions.get(l.id)!, observation: live.observation! });
    };
    let mono = 0;
    let now = 100_000 + 90_000;
    const reopened = await openHub({ ...f.options, now: () => now, monotonic: () => mono });
    hubs.push(reopened);
    expect(reopened.inspect(s.id)).toMatchObject({ state: "exiting", launch: { id: launch.id, runEndedAt: at } });
    expect(kills).toEqual([]);
    // 30 s after the restart is 2 minutes after the run ended: the watchdog fires, though this hub saw it for 30 s only.
    now += 30_000; mono += 30_000;
    await reopened.tick();
    expect(reopened.inspect(s.id).launch?.watchdog?.kind).toBe("owner-outlived-run");
    expect(kills).toEqual([launch.id]);
    await reopened.tick();
    expect(reopened.inspect(s.id).state).toBe("waiting");
  });

  it("blocks, naming what is left, when the controller exited but cleanup outside the launch is not confirmed", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    await f.hub.tick();
    const launch = f.hub.inspect(s.id).launch!;
    f.driver.observe(f.hub.inspect(s.id), stopped());
    await f.hub.tick();
    expect(f.hub.inspect(s.id).state).toBe("exiting");
    f.driver.executions.set(launch.id, { execution: "uncertain", ownerGone: true, externalStopped: false, observation: stopped(), reason: "container gl-run-x-exec is still running" });
    await f.hub.tick();
    const blocked = f.hub.inspect(s.id);
    expect(blocked).toMatchObject({ state: "blocked", blocker: expect.stringMatching(/the run is stopped and its controller exited, but cleanup outside the launch is not confirmed.*container gl-run-x-exec is still running/) });
    expect(f.hub.list().occupiedSlots).toBe(1);
    // Neither the poll nor the watchdog (its controller is gone: nothing to stop) moves it back to running.
    for (let i = 0; i < 3; i++) { f.advance(120_000); await f.hub.tick(); }
    expect(f.hub.inspect(s.id).state).toBe("blocked");
    expect(f.hub.inspect(s.id).launch?.watchdog).toBeUndefined();
    // The operator removed the container: the next poll confirms the cleanup and the launch settles as the run's stop says.
    f.driver.finish(f.hub.inspect(s.id), retry());
    await f.hub.tick();
    expect(f.hub.inspect(s.id)).toMatchObject({ state: "waiting" });
    expect(f.hub.inspect(s.id).blocker).toBeUndefined();
    expect(f.hub.inspect(s.id).launch).toBeUndefined();
  });

  it("still stops a launch whose controller cleared its owner claim but whose process lives on", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    await f.hub.tick();
    const launch = f.hub.inspect(s.id).launch!;
    f.driver.executions.set(launch.id, { execution: "live", ownerGone: true, externalStopped: false, observation: stopped() });
    await f.hub.tick();
    expect(f.hub.inspect(s.id).state).toBe("exiting");
    f.advance(120_000);
    await f.hub.tick();
    expect(f.hub.inspect(s.id).launch?.watchdog?.kind).toBe("owner-outlived-run");
    expect(f.driver.stops).toEqual([launch.id]);
  });

  it("leaves a launch that exits promptly as before: running, then settled, with no exiting record left", async () => {
    const f = await fixture();
    const s = await accepted(f.hub);
    await f.hub.tick();
    expect(f.hub.inspect(s.id).state).toBe("running");
    f.driver.finish(f.hub.inspect(s.id));
    await f.hub.tick();
    expect(f.hub.inspect(s.id)).toMatchObject({ state: "succeeded" });
    expect(f.driver.stops).toEqual([]);
    expect(f.driver.logs.some((line) => line.includes("watchdog"))).toBe(false);
  });
});

describe("the subject lock (docs/design-run-hub.md §3.4)", () => {
  const subjected = (key: string, subject: string, extra: Partial<HubSubmitRequest> = {}): HubSubmitRequest => ({ ...request(key), subject, ...extra });

  it("refuses a second submission of a live subject, naming the holder; forceSubject admits it", async () => {
    const { hub } = await fixture(0);
    const first = await hub.submit(subjected("hand", "github:o/r#1")) as HubSubmission;
    expect(first.subject).toBe("github:o/r#1");
    expect(hub.lookupSubject("github:o/r#1", false)).toEqual({ id: first.id, runId: first.runId, state: "queued", key: "hand" });
    await expect(hub.submit(subjected("loop:a:github:o/r#1:0", "github:o/r#1"))).rejects.toThrow(`subject github:o/r#1 is already held by submission ${first.id} (queued, key hand)`);
    // Another subject, or none, is not locked.
    await hub.submit(subjected("other", "github:o/r#2"));
    await hub.submit(request("plain"));
    const forced = await hub.submit(subjected("forced", "github:o/r#1", { forceSubject: true })) as HubSubmission;
    expect(forced.subject).toBe("github:o/r#1");
    // The holder named is the oldest live one.
    expect(hub.lookupSubject("github:o/r#1", false)?.id).toBe(first.id);
  });

  it("a retried submit with the same key returns its submission, whatever holds the subject", async () => {
    const { hub } = await fixture(0);
    const first = await hub.submit(subjected("k", "s1")) as HubSubmission;
    expect(((await hub.submit(subjected("k", "s1"))) as HubSubmission).id).toBe(first.id);
  });

  it("a canceled, failed or archived holder releases the subject; a succeeded one holds it until archived", async () => {
    const { hub, driver } = await fixture(1);
    const canceled = await hub.submit(subjected("a", "s")) as HubSubmission;
    await hub.cancel(canceled.id);
    expect(hub.lookupSubject("s", false)).toBeUndefined();
    const failing = await hub.submit(subjected("b", "s")) as HubSubmission;
    await hub.tick();
    driver.finish(hub.inspect(failing.id), { kind: "terminal", cause: "failed" });
    await hub.tick();
    expect(hub.inspect(failing.id).state).toBe("failed");
    expect(hub.lookupSubject("s", false)).toBeUndefined();
    const done = await hub.submit(subjected("c", "s")) as HubSubmission;
    await hub.tick();
    driver.finish(hub.inspect(done.id));
    await hub.tick();
    expect(hub.inspect(done.id).state).toBe("succeeded");
    expect(hub.lookupSubject("s", false)?.id).toBe(done.id);
    await expect(hub.submit(subjected("d", "s"))).rejects.toThrow(/already held by submission/);
    await hub.archive(done.id);
    expect(hub.lookupSubject("s", false)).toBeUndefined();
    await hub.submit(subjected("d", "s"));
  });

  it("keeps a rehearsal's subject apart from a real one's, validates the subject and survives a restart", async () => {
    const f = await fixture(0);
    const real = await f.hub.submit(subjected("r", "s")) as HubSubmission;
    await f.hub.submit({ ...subjected("r", "s"), input: { ...request().input, rehearsal: {} } });
    expect(f.hub.lookupSubject("s", true)).toBeDefined();
    for (const subject of ["", "a\nb", "x".repeat(257)]) await expect(f.hub.submit(subjected(`v${subject.length}`, subject))).rejects.toThrow(/invalid subject/);
    await expect(f.hub.submit({ ...request("nosubject"), forceSubject: true })).rejects.toThrow(/forceSubject/);
    await f.hub.close({ graceMs: 0 });
    hubs.splice(hubs.indexOf(f.hub), 1);
    const reopened = await openHub(f.options);
    hubs.push(reopened);
    expect(reopened.lookupSubject("s", false)?.id).toBe(real.id);
  });

  it("refuses to resume a failed submission whose subject another submission took since", async () => {
    const { hub, driver } = await fixture(1);
    const failing = await hub.submit(subjected("a", "s")) as HubSubmission;
    await hub.tick();
    driver.finish(hub.inspect(failing.id), { kind: "terminal", cause: "failed" });
    await hub.tick();
    const next = await hub.submit(subjected("b", "s")) as HubSubmission;
    await expect(hub.resume(failing.id)).rejects.toThrow(`subject s is already held by submission ${next.id}`);
    await expect(hub.pause(failing.id)).rejects.toThrow(`subject s is already held by submission ${next.id}`);
    expect(hub.inspect(failing.id).state).toBe("failed");
    await hub.cancel(next.id);
    for (let i = 0; i < 5 && hub.inspect(next.id).state !== "canceled"; i++) await hub.tick();
    expect((await hub.resume(failing.id)).state).toBe("queued");
  });

  it("lookupKey reports a succeeded run's outcome label", async () => {
    const { hub, driver } = await fixture(1);
    const s = await hub.submit(subjected("k", "s")) as HubSubmission;
    await hub.tick();
    driver.executions.set(hub.inspect(s.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: { ...observation({ kind: "complete" }), outcome: { label: "skipped", summary: "closed by a PR" } } });
    await hub.tick();
    expect(hub.lookupKey("k", false)).toMatchObject({ state: "succeeded", outcome: "skipped" });
  });

  it("carries a reported delivery in the observation's outcome, and refuses a malformed one", async () => {
    const { hub, driver } = await fixture(2);
    const delivery = { branch: "fix/7", commit: "869712f09abc", bodyArtifact: "artifacts/reports/op-1/deliver.out" };
    const ok = await hub.submit(subjected("kd", "sd")) as HubSubmission;
    const bad = await hub.submit(subjected("kb", "sb")) as HubSubmission;
    await hub.tick();
    driver.executions.set(hub.inspect(ok.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: { ...observation({ kind: "complete" }), outcome: { label: "delivered", summary: "acceptance: 1 met", delivery } } });
    driver.executions.set(hub.inspect(bad.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: { ...observation({ kind: "complete" }), outcome: { label: "delivered", summary: "x", delivery: { branch: "", commit: "c" } as never } } });
    await hub.tick();
    expect(hub.inspect(ok.id)).toMatchObject({ state: "succeeded", observation: { outcome: { label: "delivered", delivery } } });
    expect(hub.inspect(bad.id).state).not.toBe("succeeded");
  });

  it("accepts an observation whose outcome leaves nothing to deliver and that names the run's moved base, and refuses malformed ones", async () => {
    const { hub, driver } = await fixture(1);
    const s = await hub.submit(subjected("k2", "s2")) as HubSubmission;
    await hub.tick();
    const good = { ...observation({ kind: "complete" }), outcome: { label: "pushed", summary: "pushed", nothingToDeliver: true as const }, runBase: "b".repeat(40) };
    driver.executions.set(hub.inspect(s.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: good });
    await hub.tick();
    expect(hub.inspect(s.id)).toMatchObject({ state: "succeeded", observation: { outcome: { nothingToDeliver: true }, runBase: "b".repeat(40) } });
  });

  it("carries the run's cost in the submission's list entry, and drops a malformed one without blocking the launch (§8.3)", async () => {
    const { hub, driver } = await fixture(2);
    const ok = await hub.submit(subjected("kc", "sc")) as HubSubmission;
    const bad = await hub.submit(subjected("kx", "sx")) as HubSubmission;
    await hub.tick();
    const cost = { tokens: { input: 6200, output: 1000, cacheRead: 49000, cacheWrite: 2000, total: 58200 }, tokensComplete: false, costUsd: 0.42, costComplete: false, interventions: 2, wallMs: 3_600_000, runningMs: 1_800_000, since: "intake" };
    driver.executions.set(hub.inspect(ok.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: { ...observation({ kind: "complete" }), cost } });
    driver.executions.set(hub.inspect(bad.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: { ...observation({ kind: "complete" }), cost: { ...cost, tokens: { total: -1 } } as never } });
    await hub.tick();
    const entry = (id: string) => hub.list().submissions.find((item) => item.id === id)!;
    expect(entry(ok.id)).toMatchObject({ state: "succeeded", observation: { cost } });
    expect(entry(bad.id).state).toBe("succeeded");
    expect(entry(bad.id).observation).not.toHaveProperty("cost");
    // Archived, the entry keeps it: a digest of an archived window still sums it.
    await hub.archive(ok.id);
    await hub.archive(bad.id);
    expect(hub.archived().find((e) => e.id === ok.id)).toMatchObject({ cost });
    expect(hub.archived().find((e) => e.id === bad.id)).not.toHaveProperty("cost");

    // Fields it does not declare are not kept, so an oversized extra can neither block the launch nor grow the record.
    const extra = await hub.submit(subjected("ke", "se")) as HubSubmission;
    await hub.tick();
    driver.executions.set(hub.inspect(extra.id).launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation: { ...observation({ kind: "complete" }), cost: { ...cost, tokens: { ...cost.tokens, note: "y" }, debug: "x".repeat(8192) } as never } });
    await hub.tick();
    expect(hub.inspect(extra.id)).toMatchObject({ state: "succeeded" });
    expect(hub.inspect(extra.id).observation!.cost).toEqual(cost);
  });
});

describe("launch gate on free disk (docs/design-run-hub.md §6.4)", () => {
  const GIB = 1024 ** 3;
  /** A free-space reader per directory prefix, changed by the test. */
  function disk(free: Record<string, number>) {
    const reads: string[] = [];
    return { free, reads, read: async (dir: string): Promise<number | undefined> => { reads.push(dir); return (Object.entries(free).find(([prefix]) => dir.startsWith(prefix))?.[1] ?? 100) * GIB; } };
  }
  async function gated(limit: number, stub: ReturnType<typeof disk>, minFreeDiskGiB = 10, diskGateExemptLoops?: string[]) {
    const f = await fixture(limit);
    await f.hub.close({ graceMs: 0 });
    const hub = await openHub({ ...f.options, freeDiskBytes: stub.read, config: { ...f.options.config, minFreeDiskGiB, ...(diskGateExemptLoops !== undefined ? { diskGateExemptLoops } : {}) } });
    hubs.push(hub);
    return { ...f, hub };
  }

  it("holds a queued launch below the threshold, names the volume and both numbers, and starts it when space is back", async () => {
    const stub = disk({ "/repos": 3.25 });
    const { hub, driver } = await gated(1, stub);
    const s = await accepted(hub);
    await hub.tick();
    expect(driver.launches).toHaveLength(0);
    expect(hub.inspect(s.id)).toMatchObject({ state: "queued", generation: 0, diskHold: { path: "/repos/example", freeGiB: 3.2, minFreeGiB: 10 } });
    expect(hub.inspect(s.id).blocker).toBe("free disk on /repos/example is 3.2 GiB, below minFreeDiskGiB 10; the launch waits and starts when space is back (free space or lower minFreeDiskGiB in hub.json)");
    expect(submissionBlocker(hub.inspect(s.id))).toContain("below minFreeDiskGiB 10");
    stub.free["/repos"] = 40;
    await hub.tick();
    expect(driver.launches).toHaveLength(1);
    expect(hub.inspect(s.id)).toMatchObject({ state: "running" });
    expect(hub.inspect(s.id).diskHold).toBeUndefined();
    expect(hub.inspect(s.id).blocker).toBeUndefined();
  });

  it("checks the hub's state directory and the temp directory as well as the repository", async () => {
    const stub = disk({});
    const { hub, driver, directory } = await gated(1, stub);
    stub.free[directory] = 1;
    const s = await accepted(hub);
    await hub.tick();
    expect(driver.launches).toHaveLength(0);
    expect(hub.inspect(s.id).diskHold?.path).toBe(directory);
    stub.free[directory] = 50;
    stub.free[path.resolve(tmpdir())] = 2;
    await hub.tick();
    expect(hub.inspect(s.id).diskHold?.path).toBe(path.resolve(tmpdir()));
    stub.free[path.resolve(tmpdir())] = 50;
    await hub.tick();
    expect(stub.reads).toEqual(expect.arrayContaining([directory, "/repos/example", path.resolve(tmpdir())]));
    expect(driver.launches).toHaveLength(1);
  });

  it("holds only the launch whose volume is low: a later submission on another volume still starts", async () => {
    const stub = disk({ "/repos/low": 1 });
    const { hub, driver } = await gated(2, stub);
    const lowRequest = request("a"); lowRequest.input = { ...lowRequest.input, repoPath: "/repos/low" };
    const low = await hub.submit(lowRequest) as HubSubmission;
    const fine = await accepted(hub, "b");
    await hub.tick();
    expect(hub.inspect(low.id).state).toBe("queued");
    expect(hub.inspect(fine.id).state).toBe("running");
    expect(driver.launches).toHaveLength(1);
  });

  it("does not rewrite the hold for small changes in free space and keeps the hold's start", async () => {
    const stub = disk({ "/repos": 3.25 });
    const { hub } = await gated(1, stub);
    const s = await accepted(hub);
    await hub.tick();
    const first = hub.inspect(s.id).diskHold!;
    stub.free["/repos"] = 3.6;
    await hub.tick();
    expect(hub.inspect(s.id).diskHold).toEqual(first);
    stub.free["/repos"] = 5.1;
    await hub.tick();
    expect(hub.inspect(s.id).diskHold).toMatchObject({ freeGiB: 5.1, since: first.since });
  });

  it("is off with minFreeDiskGiB 0 and when the reader cannot tell", async () => {
    const off = await gated(1, disk({ "/": 0 }), 0);
    await accepted(off.hub);
    await off.hub.tick();
    expect(off.driver.launches).toHaveLength(1);
    const unknown = await gated(1, { free: {}, reads: [], read: async () => undefined });
    await accepted(unknown.hub);
    await unknown.hub.tick();
    expect(unknown.driver.launches).toHaveLength(1);
  });

  it("never holds a loop the operator exempted: the housekeeping that frees space must be able to start", async () => {
    const stub = disk({ "/": 1 });
    const { hub, driver } = await gated(2, stub, 10, ["hub-housekeeping"]);
    const janitor = await hub.submit(request("loop:hub-housekeeping:2026-12-24:1")) as HubSubmission;
    const other = await hub.submit(request("loop:other:x:1")) as HubSubmission;
    await hub.tick();
    expect(hub.inspect(janitor.id).state).toBe("running");
    expect(hub.inspect(other.id)).toMatchObject({ state: "queued", diskHold: { minFreeGiB: 10 } });
    expect(driver.launches).toHaveLength(1);
  });

  it("does not count the time a retrying submission is held against its retry window", async () => {
    const stub = disk({});
    const { hub, driver, advance } = await gated(1, stub);
    const s = await accepted(hub);
    await hub.tick();
    driver.finish(hub.inspect(s.id), retry());
    await hub.tick();
    expect(hub.inspect(s.id)).toMatchObject({ state: "waiting", automaticResumes: 0 });
    advance(60_000);
    stub.free["/"] = 1;
    await hub.tick();
    expect(hub.inspect(s.id)).toMatchObject({ state: "queued", diskHold: expect.anything() });
    // Held for longer than the whole retry window (maxElapsedMs 100000): space returns, and it starts instead of being blocked.
    advance(300_000);
    await hub.tick();
    expect(hub.inspect(s.id).state).toBe("queued");
    stub.free["/"] = 50;
    await hub.tick();
    expect(hub.inspect(s.id)).toMatchObject({ state: "running", generation: 2 });
    expect(hub.inspect(s.id).blocker).toBeUndefined();
  });

  it("drops the hold of a submission that is cancelled while held", async () => {
    const stub = disk({ "/repos": 1 });
    const { hub } = await gated(1, stub);
    const s = await accepted(hub);
    await hub.tick();
    expect(hub.inspect(s.id).diskHold).toBeDefined();
    await hub.cancel(s.id);
    await hub.tick();
    expect(hub.inspect(s.id).diskHold).toBeUndefined();
  });
});
