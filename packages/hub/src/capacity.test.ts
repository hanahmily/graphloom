// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HubContinuation, HubLaunch, HubObservation, HubSchedulingState, HubSubmission } from "@graphloom/sdk";
import { assertHubGrant, openHub, type Hub } from "./hub.js";
import { ADMISSION_LIMIT, assertAdmission, FINISHED_HEADROOM, type HubSnapshot, HubStore, RECORD_LIMIT, RECORD_RESERVE, RETAINED_LIMIT, serializeSnapshot, SNAPSHOT_LIMIT, storageUse } from "./store.js";
import type { HubDriver, HubExecutionObservation, HubSubmitRequest } from "./types.js";

const folders: string[] = [];
const hubs: Hub[] = [];
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.close({ graceMs: 0 }).catch(() => undefined);
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const AT = new Date(1_000_000).toISOString();
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** The record size measured on a hub in use: 3.2 KiB on average. */
const MEASURED = 3277;

class Driver implements HubDriver {
  executions = new Map<string, HubExecutionObservation>();
  async probe(): Promise<void> {}
  async prepare(launch: HubLaunch) { this.executions.set(launch.id, { execution: "live", ownerGone: false, externalStopped: false }); return { bootId: "boot", pid: 1234, startTime: "42" }; }
  async grant(): Promise<void> {}
  async inspect(launch: HubLaunch): Promise<HubExecutionObservation> { return this.executions.get(launch.id) ?? { execution: "drained", ownerGone: true, externalStopped: true }; }
  async stop(): Promise<void> {}
  async kill(launch: HubLaunch): Promise<void> { this.executions.set(launch.id, { execution: "drained", ownerGone: true, externalStopped: true }); }
  end(s: HubSubmission, observation: HubObservation, commandId?: string): void {
    this.executions.set(s.launch!.id, { execution: "drained", ownerGone: true, externalStopped: true, observation,
      report: { protocolVersion: 1, launchId: s.launch!.id, generation: s.launch!.generation, outcome: "completed", ...(commandId !== undefined ? { command: { id: commandId, applied: true } } : {}), endedAt: AT } });
  }
}
const observed = (continuation: HubContinuation, blocker?: string): HubObservation => ({
  protocolVersion: 1, observedAt: AT, stateRevision: 1, progressRevision: 0, status: continuation.kind === "complete" ? "succeeded" : "stopped", continuation, ...(blocker !== undefined ? { blocker } : {}),
});
const request = (key?: string): HubSubmitRequest => ({
  ...(key !== undefined ? { key } : {}), requestDigest: createHash("sha256").update("task").digest("hex"),
  input: { task: "graph: hello\n", taskPath: "/tasks/task.yaml", repoPath: "/repos/example", baseCommit: "a".repeat(40), bundlePath: "/plugins/hello", bundleDigest: "b".repeat(64), runtimePath: "/runtime/main.js", runtimeDigest: "c".repeat(64) },
});
const retry = { automatic: true, maxAutomaticResumes: 5, maxElapsedMs: 86_400_000, baseDelayMs: 10, maxDelayMs: 100 };
const HUB = "h-0a1b2c3d-0000-4000-8000-000000000000";
/** A stored submission of `bytes`, in `state`; `older` leaves out the mark this GraphLoom's submissions carry. */
function record(directory: string, state: HubSchedulingState, bytes: number, options: { older?: boolean; sequence?: number } = {}): HubSubmission {
  const id = `s-${randomUUID()}`;
  const s: HubSubmission = {
    id, runId: `hub-${randomUUID()}`, hubId: HUB, acceptedAt: AT, updatedAt: AT, requestDigest: "d".repeat(64), contentDigest: "e".repeat(64), key: `loop:nightly:github:owner/repo#${options.sequence ?? 1}:1`,
    input: { taskPath: "/tasks/task.yaml", repoPath: "/repos/example", baseCommit: "a".repeat(40), bundlePath: "/plugins/hello", bundleDigest: "b".repeat(64), runtimePath: "/runtime/main.js", runtimeDigest: "c".repeat(64), taskFile: path.join(directory, "submissions", id, "task.yaml") },
    desiredAction: "execute", state, queueSequence: options.sequence ?? 1, generation: 0, automaticResumes: 0, retry, failureRepeats: 0, progressRevision: 0, journalBytes: 0, ...(options.older ? {} : { stateBounds: 2 as const }),
    blocker: "",
  };
  s.blocker = "x".repeat(Math.max(0, bytes - size(s)));
  return s;
}
function snapshot(submissions: HubSubmission[]): HubSnapshot {
  return { schemaVersion: 1, hubId: HUB, config: { maxConcurrentRuns: 0, retry, pollIntervalMs: 5000, shutdownGraceMs: 0 }, sequence: submissions.length, submissions: Object.fromEntries(submissions.map((s) => [s.id, s])), tombstones: [] };
}
/** Adds finished submissions until not one more submission is admitted: the full hub. */
function fill(value: HubSnapshot, directory: string, bytes = MEASURED, options: { older?: boolean } = {}): void {
  const one = record(directory, "succeeded", bytes, options);
  const each = size(one) + FINISHED_HEADROOM;
  const add = (n: number) => { for (let i = 0; i < n; i++) { const s = record(directory, "succeeded", bytes, options); value.submissions[s.id] = s; } };
  if (storageUse(value).olderReaders !== undefined) return add(storageUse(value).room);
  add(Math.floor((ADMISSION_LIMIT - storageUse(value).reservedBytes) / each) - 1);
  while (storageUse(value).room > 0) add(1);
}
async function open(value: HubSnapshot, directory: string, limit = 0) {
  value.config.maxConcurrentRuns = limit;
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "scheduler.json"), `${JSON.stringify(value)}\n`);
  const driver = new Driver();
  let now = 2_000_000;
  const hub = await openHub({ directory, driver, autoPoll: false, now: () => now, monotonic: () => now, random: () => 0 });
  hubs.push(hub);
  return { hub, driver, advance: (ms: number) => { now += ms; } };
}
async function folder(): Promise<string> { const directory = await mkdtemp(path.join(tmpdir(), "graphloom-capacity-")); folders.push(directory); return directory; }

/** What a GraphLoom before the `stateBounds` mark refuses to read, its launches too: kept here as it was. */
function olderGraphLoomReads(value: HubSnapshot): boolean {
  const records = Object.values(value.submissions).length;
  const other = size({ ...value, submissions: {} });
  return other + records * 1024 <= 2 * 1024 * 1024 && other + records * 20 * 1024 <= 14 * 1024 * 1024;
}

describe("how many submissions the hub holds (docs/design-run-hub.md §4.4)", () => {
  it("holds more than 2,000 finished submissions of the measured size and still accepts new ones", async () => {
    const directory = await folder();
    const { hub } = await open(snapshot(Array.from({ length: 2000 }, () => record(directory, "succeeded", MEASURED))), directory);
    const before = hub.list().storage!;
    expect(before).toMatchObject({ finished: 2000, live: 0, archived: 0 });
    expect(before.usedPercent).toBeLessThan(80);
    expect(before.room).toBeGreaterThan(250);
    await hub.submit(request("new"));
    expect(hub.list().storage).toMatchObject({ finished: 2000, live: 1 });
  });

  it("fits about 3,400 finished submissions of the measured size, or 716 live ones, in any mix, and never the snapshot bound", async () => {
    const directory = await folder();
    const finishedOnly = snapshot([]);
    fill(finishedOnly, directory);
    expect(Object.keys(finishedOnly.submissions).length).toBeGreaterThan(3300);
    const liveOnly = snapshot(Array.from({ length: 716 }, () => record(directory, "blocked", RECORD_LIMIT)));
    expect(storageUse(liveOnly).room).toBe(0);
    // Every record at its bound, live or finished, is within what the snapshot holds, with the lifecycle reserve to spare.
    const mixed = snapshot(Array.from({ length: 300 }, () => record(directory, "blocked", RECORD_LIMIT)));
    fill(mixed, directory, RECORD_LIMIT);
    for (const value of [finishedOnly, liveOnly, mixed]) expect(Buffer.byteLength(serializeSnapshot(value))).toBeLessThan(ADMISSION_LIMIT);
    expect(SNAPSHOT_LIMIT - ADMISSION_LIMIT).toBe(2 * 1024 * 1024);
    const many = snapshot([]);
    const small = record(directory, "succeeded", 0);
    for (let i = 0; i < RETAINED_LIMIT + 1; i++) many.submissions[`s-${i}`] = small;
    expect(() => assertAdmission(many)).toThrow("hub durable capacity reached");
  });

  it("refuses a new submission on a full hub with the command that makes room, and that command does", async () => {
    const directory = await folder();
    const value = snapshot([]);
    fill(value, directory);
    const { hub } = await open(value, directory);
    const oldest = Object.values(value.submissions)[0]!;
    expect(hub.list().storage).toMatchObject({ room: 0, live: 0 });
    await expect(hub.submit(request("late"))).rejects.toThrow(`graphloom hub archive ${oldest.id} (the oldest;`);
    expect(hub.list().fault).toBeUndefined();
    // A live submission's room is that of several finished ones.
    for (const id of Object.keys(value.submissions).slice(0, 6)) await hub.archive(id);
    await hub.submit(request("late"));
  });

  it("takes every live submission of a full hub through its states, at its largest record, and lets the operator act on it", async () => {
    const directory = await folder();
    const live = { queued: record(directory, "queued", 0, { sequence: 1 }), blocked: record(directory, "blocked", 9000), waiting: { ...record(directory, "waiting", 0), eligibleAt: new Date(9_000_000).toISOString() }, paused: { ...record(directory, "paused", 0), desiredAction: "hold" as const } };
    const failed = { ...record(directory, "failed", MEASURED), blocker: "x" };
    const value = snapshot([...Object.values(live), failed]);
    fill(value, directory);
    const { hub, driver, advance } = await open(value, directory, 1);
    expect(hub.list().storage!.room).toBe(0);
    const big = (n: number): HubObservation => observed({ kind: "operator", cause: "question", evidenceRefs: [] }, "b".repeat(n));
    // Queued, launched, blocked on as long a stop as a run reports; answered with the longest remedy.
    const running = hub.inspect(live.queued.id);
    expect(running.state).toBe("running");
    driver.end(running, big(7500)); await hub.tick();
    expect(hub.inspect(running.id)).toMatchObject({ state: "blocked" });
    await hub.pause(live.waiting.id);
    await hub.resume(running.id, { commandId: "answer", remedy: { answer: "q", text: "t".repeat(2000) } });
    await hub.tick();
    expect(hub.inspect(running.id)).toMatchObject({ state: "running", launch: { command: { id: "answer" } } });
    driver.end(hub.inspect(running.id), observed({ kind: "automatic", cause: "transient-provider", fingerprint: "p", stateRevision: 1 })); await hub.tick();
    expect(hub.inspect(running.id).state).toBe("waiting");
    advance(1000); await hub.tick(); await hub.tick();
    driver.end(hub.inspect(running.id), observed({ kind: "complete" })); await hub.tick();
    expect(hub.inspect(running.id).state).toBe("succeeded");
    // The others: resumed and paused, canceled while running, canceled with no launch.
    await hub.resume(live.paused.id); await hub.tick();
    expect(hub.inspect(live.paused.id).state).toBe("running");
    await hub.cancel(live.paused.id); advance(1000); await hub.tick(); await hub.tick();
    expect(hub.inspect(live.paused.id).state).toBe("canceled");
    await hub.resume(live.blocked.id);
    await hub.cancel(live.blocked.id); advance(1000); await hub.tick(); await hub.tick();
    expect(hub.inspect(live.blocked.id).state).toBe("canceled");
    await hub.updatePolicy(live.waiting.id, retry, { renew: true });
    await hub.setLimit(1023);
    await hub.cancel(failed.id);
    for (const s of [...Object.values(live).filter((s) => s !== live.waiting), failed]) await hub.archive(s.id);
    await hub.cancel(live.waiting.id); await hub.archive(live.waiting.id);
    expect(hub.list().fault).toBeUndefined();
    expect(hub.list().storage).toMatchObject({ live: 0, archived: 5 });
  });

  it("checks the resume of a finished submission like a new one, and records nothing when it refuses", async () => {
    const directory = await folder();
    const failed = record(directory, "failed", MEASURED);
    const value = snapshot([failed]);
    fill(value, directory);
    const { hub } = await open(value, directory);
    await expect(hub.resume(failed.id, { commandId: "again" })).rejects.toThrow("hub durable capacity reached");
    await expect(hub.pause(failed.id)).rejects.toThrow("hub durable capacity reached");
    expect(await hub.knownCommand(failed.id, "again")).toBe(false);
    await expect(stat(path.join(directory, "submissions", failed.id, "commands.ndjson"))).rejects.toThrow("ENOENT");
    expect(hub.inspect(failed.id)).toMatchObject({ state: "failed", journalBytes: 0 });
    for (const s of Object.values(value.submissions).slice(1, 7)) await hub.archive(s.id);
    expect(await hub.resume(failed.id, { commandId: "again" })).toMatchObject({ state: "queued" });
  });

  it("starts on a state an older GraphLoom wrote at its bound, and keeps to that bound while one of its submissions is live", async () => {
    const directory = await folder();
    const blocked = record(directory, "blocked", MEASURED, { older: true });
    const value = snapshot([blocked]);
    // Submissions archived long ago: their tombstones take the older bound's 2 MiB, which archiving does not give back.
    value.tombstones = Array.from({ length: 4600 }, () => { const s = record(directory, "succeeded", 0); return { archived: true as const, id: s.id, runId: s.runId, requestDigest: s.requestDigest, contentDigest: s.contentDigest, key: s.key! }; });
    fill(value, directory, MEASURED, { older: true });
    expect(olderGraphLoomReads(value)).toBe(true);
    const { hub, driver } = await open(value, directory, 1);
    expect(hub.list().storage).toMatchObject({ room: 0, olderReaders: 1, archived: 4600 });
    await expect(hub.submit(request("a"))).rejects.toThrow("1 live submission belongs to an older GraphLoom");
    // Whatever happens to it, its launches still read the state.
    const reads = async () => olderGraphLoomReads(JSON.parse(await readFile(path.join(directory, "scheduler.json"), "utf8")) as HubSnapshot);
    await hub.resume(blocked.id); await hub.tick();
    expect(await reads()).toBe(true);
    driver.end(hub.inspect(blocked.id), observed({ kind: "operator", cause: "question", evidenceRefs: [] }, "which one?")); await hub.tick();
    expect(await reads()).toBe(true);
    // It holds the hub back until the run applied the move to this GraphLoom.
    await hub.resume(blocked.id, { commandId: "up", remedy: { upgrade: true } }); await hub.tick();
    expect(hub.list().storage!.olderReaders).toBe(1);
    driver.end(hub.inspect(blocked.id), observed({ kind: "operator", cause: "question", evidenceRefs: [] }, "which one?"), "up"); await hub.tick();
    expect(hub.inspect(blocked.id).stateBounds).toBe(2);
    expect(hub.list().storage!.olderReaders).toBeUndefined();
    expect(hub.list().storage!.room).toBeGreaterThan(100);
    for (const key of ["a", "b", "c", "d"]) await hub.submit(request(key));
    expect(await reads()).toBe(false);
  });

  it("an upgrade that is only queued, is replaced, or was never applied does not lift the older bound", async () => {
    const directory = await folder();
    const blocked = record(directory, "blocked", MEASURED, { older: true });
    const value = snapshot([blocked]);
    fill(value, directory, MEASURED, { older: true });
    const { hub, driver } = await open(value, directory, 0);
    // Queued with no slot free: a submission admitted now would outlive the upgrade the operator then replaces.
    await hub.resume(blocked.id, { commandId: "up", remedy: { upgrade: true } });
    await expect(hub.submit(request("a"))).rejects.toThrow("1 live submission belongs to an older GraphLoom");
    await hub.pause(blocked.id);
    await hub.resume(blocked.id, { commandId: "answer", remedy: { answer: "q", text: "yes" } });
    await hub.setLimit(1); await hub.tick();
    expect(hub.inspect(blocked.id).launch!.command!.remedy).toEqual({ answer: "q", text: "yes" });
    expect(olderGraphLoomReads(JSON.parse(await readFile(path.join(directory, "scheduler.json"), "utf8")) as HubSnapshot)).toBe(true);
    // Launched, but the run never reported it applied.
    driver.end(hub.inspect(blocked.id), observed({ kind: "operator", cause: "question", evidenceRefs: [] }, "which one?"), "answer"); await hub.tick();
    await hub.resume(blocked.id, { commandId: "up-2", remedy: { upgrade: true } }); await hub.tick();
    driver.end(hub.inspect(blocked.id), observed({ kind: "operator", cause: "question", evidenceRefs: [] }, "which one?"));
    delete driver.executions.get(hub.inspect(blocked.id).launch!.id)!.report;
    await hub.tick();
    expect(hub.list().storage!.olderReaders).toBe(1);
  });

  it("checks a launch's grant against a state past the older bound", async () => {
    const directory = await folder();
    const queued = record(directory, "queued", 0);
    const { hub } = await open(snapshot([queued, ...Array.from({ length: 1000 }, () => record(directory, "succeeded", MEASURED))]), directory, 1);
    const s = hub.inspect(queued.id);
    await mkdir(path.dirname(s.input.taskFile), { recursive: true });
    await writeFile(s.input.taskFile, "graph: hello\n");
    await assertHubGrant(directory, { hubId: HUB, submissionId: s.id, runId: s.runId, generation: 1, launchId: s.launch!.id });
    expect((await new HubStore(directory).load())!.submissions[s.id]).toMatchObject({ state: "running" });
  });

  it("stores exactly the state it holds, though a commit serializes only what it changed, and leaves the file alone when nothing did", async () => {
    const directory = await folder();
    const value = snapshot([record(directory, "queued", 0), record(directory, "failed", MEASURED), record(directory, "succeeded", MEASURED)]);
    expect(serializeSnapshot(value)).toBe(`${JSON.stringify(value)}\n`);
    const { hub, driver } = await open(value, directory, 1);
    const file = path.join(directory, "scheduler.json");
    const matches = async () => {
      const held = JSON.parse(await readFile(file, "utf8")) as HubSnapshot;
      expect(Object.values(held.submissions).sort((a, b) => a.queueSequence - b.queueSequence)).toEqual(hub.list().submissions);
      return held;
    };
    const [queued, failed, succeeded] = Object.values(value.submissions) as [HubSubmission, HubSubmission, HubSubmission];
    await matches();
    await hub.tick();
    const before = await stat(file, { bigint: true });
    await hub.tick(); await hub.tick();
    expect((await stat(file, { bigint: true })).ino).toBe(before.ino);
    await hub.resume(failed.id); await matches();
    await hub.updatePolicy(failed.id, { ...retry, maxAutomaticResumes: 2 }); await matches();
    await hub.archive(succeeded.id);
    expect((await matches()).tombstones).toEqual([expect.objectContaining({ id: succeeded.id })]);
    driver.end(hub.inspect(queued.id), observed({ kind: "complete" })); await hub.tick();
    expect((await matches()).submissions[failed.id]).toMatchObject({ state: "running", retry: { maxAutomaticResumes: 2 } });
  });

  it("reserves for a live submission more than its record can grow to", () => {
    expect(RECORD_RESERVE).toBeGreaterThan(RECORD_LIMIT + FINISHED_HEADROOM);
  });
});
