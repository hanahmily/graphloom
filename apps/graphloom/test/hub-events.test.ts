// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HubStatus, HubSubmission } from "@graphloom/sdk";
import { buildDigest, formatDigest } from "../src/hub-digest.js";
import { HubEvents, type HubEvent } from "../src/hub-events.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function directory(): Promise<string> { const root = await mkdtemp(path.join(os.tmpdir(), "hub-events-")); roots.push(root); return root; }
const status = (limit = 3): HubStatus => ({ hubId: "hub-events-test", maxConcurrentRuns: limit, occupiedSlots: 0, submissions: [] });

it("persists a stable cursor, excludes polling noise, and replays only later changes after restart", async () => {
  const root = await directory(); const events = await HubEvents.open(root, status().hubId);
  await events.capture(status()); const cursor = events.read().cursor;
  await Promise.all(Array.from({ length: 10 }, () => events.capture(status())));
  expect(events.read(cursor)).toEqual({ cursor, gap: false, events: [] });
  await events.capture(status(1));
  const restored = await HubEvents.open(root, status().hubId);
  const page = restored.read(cursor);
  expect(page.gap).toBe(false); expect(page.events).toHaveLength(1);
  expect(page.events[0]?.message).toContain("0/1");
  expect(page.events[0]?.sequence).toBe(cursor + 1);
});

it("bounds retained events and explicitly reports expired or future cursors", async () => {
  const root = await directory(); const events = await HubEvents.open(root, status().hubId);
  for (let index = 0; index < 515; index++) await events.capture(status(index % 2));
  const stored = JSON.parse(await readFile(path.join(root, "events.json"), "utf8")) as { events: unknown[] };
  expect(stored.events).toHaveLength(512);
  expect(events.read(0)).toMatchObject({ gap: true, events: [] });
  expect(events.read(events.read().cursor + 1)).toMatchObject({ gap: true, events: [] });
  expect(events.read(events.read().cursor - 1).events).toHaveLength(1);
});

it("volatile monitoring resumes with an explicit history gap after durable history is unavailable", async () => {
  const events = HubEvents.volatile(status().hubId);
  await events.capture(status());
  expect(events.read(123)).toMatchObject({ gap: true, events: [] });
  const cursor = events.read().cursor;
  await events.capture(status(4));
  expect(events.read(cursor)).toMatchObject({ gap: false, events: [expect.objectContaining({ kind: "capacity" })] });
});

it("raises one attention event when a launch is held for low disk, not one per poll, and none when it starts", async () => {
  const events = await HubEvents.open(await directory(), status().hubId);
  const item = (over: Record<string, unknown>) => ({
    id: "s-disk", runId: "r-disk", hubId: "h", acceptedAt: "2026-12-24T00:00:00.000Z", updatedAt: "2026-12-24T00:00:00.000Z", requestDigest: "a".repeat(64), contentDigest: "b".repeat(64),
    input: { repoPath: "/repos/x" }, desiredAction: "execute", state: "queued", queueSequence: 1, generation: 0, automaticResumes: 0, failureRepeats: 0, progressRevision: 0, journalBytes: 0,
    retry: {}, ...over,
  }) as unknown as HubStatus["submissions"][number];
  const held = (freeGiB: number, blocker: string) => ({ ...status(), submissions: [item({ blocker, diskHold: { path: "/repos/x", freeGiB, minFreeGiB: 10, since: "2026-12-24T00:00:01.000Z" } })] });
  await events.capture({ ...status(), submissions: [item({})] });
  const start = events.read().cursor;
  await events.capture(held(3.2, "free disk on /repos/x is 3.2 GiB, below minFreeDiskGiB 10"));
  const raised = events.read(start).events;
  expect(raised).toEqual([expect.objectContaining({ type: "submission.disk-low", severity: "attention", submissionId: "s-disk", message: expect.stringContaining("3.2 GiB, below minFreeDiskGiB 10"), next: expect.arrayContaining(["graphloom hub status", "graphloom hub doctor"]) })]);
  // The hold persists, polls go on, free space moves by a GiB: the same hold raises no second attention event.
  const cursor = events.read().cursor;
  await events.capture(held(3.2, "free disk on /repos/x is 3.2 GiB, below minFreeDiskGiB 10"));
  await events.capture(held(5.4, "free disk on /repos/x is 5.4 GiB, below minFreeDiskGiB 10"));
  expect(events.read(cursor).events.filter((event) => event.type === "submission.disk-low")).toEqual([]);
  // It starts when space is back.
  await events.capture({ ...status(), submissions: [item({ state: "running" })] });
  expect(events.read(cursor).events.filter((event) => event.severity === "attention")).toEqual([]);
});

describe("hub.storage-high: how full the hub's state is (docs/design-run-hub.md §4.4)", () => {
  const storage = (usedPercent: number) => ({ reservedBytes: usedPercent, limitBytes: 100, usedPercent, room: 100 - usedPercent, live: 2, finished: 2310, archived: 8000, archivedBytes: 1 });
  const done = (id: string, updatedAt: string) => ({
    id, runId: `r-${id}`, hubId: "h", acceptedAt: updatedAt, updatedAt, input: { repoPath: "/repos/x" }, desiredAction: "execute", state: "failed", queueSequence: 1, generation: 0, automaticResumes: 0, failureRepeats: 0, progressRevision: 0, journalBytes: 0, retry: {},
  }) as unknown as HubSubmission;
  const at = (usedPercent: number): HubStatus => ({ ...status(), storage: storage(usedPercent), submissions: [done("s-new", "2026-12-24T00:00:00.000Z"), done("s-old", "2026-12-20T00:00:00.000Z")] });
  const raised = (events: HubEvents): HubEvent[] => events.history().events.filter((event) => event.type === "hub.storage-high");

  it("raises one attention event at the mark, none while it stays high or wavers around it, and resolves it below the clearing mark", async () => {
    const root = await directory(); let events = await HubEvents.open(root, status().hubId);
    await events.capture(at(79));
    expect(raised(events)).toEqual([]);
    await events.capture(at(80));
    expect(raised(events)).toEqual([expect.objectContaining({ severity: "attention", next: ["graphloom hub status", "graphloom hub list", "graphloom hub archive s-old"],
      message: "Hub storage 80% full (2,310 finished and 2 live submissions retained, 8,000 archived; room for 20 more). At 100% the hub refuses new submissions, a loop's too: archive finished submissions" })]);
    for (const percent of [85, 79, 80, 76, 81]) await events.capture(at(percent));
    // A restart remembers it, and an acknowledgement does not raise it again.
    events = await HubEvents.open(root, status().hubId);
    await events.acknowledge({ ids: [raised(events)[0]!.id] });
    await events.capture(at(90));
    expect(raised(events)).toHaveLength(1);
    expect(raised(events)[0]!.resolvedAt).toBeUndefined();
    await events.capture(at(74));
    expect(raised(events)[0]).toMatchObject({ resolvedReason: "the hub's storage is below 75%" });
    await events.capture(at(80));
    expect(raised(events)).toHaveLength(2);
    expect(events.inbox({ all: true }, false).events.map((event) => event.type)).toContain("hub.storage-high");
    // Hub-wide: a wait on one submission or loop never gets it.
    expect(events.inbox({ loops: ["x"], submissions: ["s-old"] }, false).events.map((event) => event.type)).not.toContain("hub.storage-high");
  });

  it("raises it on the first capture of a log, and says nothing for a hub without the figure", async () => {
    const first = await HubEvents.open(await directory(), status().hubId);
    await first.capture(at(95));
    expect(raised(first)).toHaveLength(1);
    const without = await HubEvents.open(await directory(), status().hubId);
    await without.capture(status());
    expect(raised(without)).toEqual([]);
  });

  it("the digest lists it as the hub's own need, not as a count", async () => {
    const events = await HubEvents.open(await directory(), status().hubId);
    await events.capture(at(82));
    const { events: all, floor } = events.history();
    const reply = buildDigest({ hubId: "h", since: "2000-01-01T00:00:00.000Z", until: "2100-01-01T00:00:00.000Z", scope: { all: true }, submissions: [], archived: [], events: all, floor });
    expect(reply).toMatchObject({ needsYou: 1, hubNeedsYou: [expect.objectContaining({ type: "hub.storage-high" })] });
    expect(formatDigest(reply)).toContain("hub: needs you (1):");
  });
});

describe("resolution: the hub marks an attention event whose condition ended (docs/design-run-hub.md §8.1)", () => {
  const sub = (id: string, over: Record<string, unknown> = {}) => ({
    id, runId: `r-${id}`, hubId: "h", acceptedAt: "2026-12-24T00:00:00.000Z", updatedAt: "2026-12-24T00:00:00.000Z", requestDigest: "a".repeat(64), contentDigest: "b".repeat(64),
    input: { repoPath: "/repos/x", baseCommit: "c".repeat(40) }, desiredAction: "execute", state: "queued", queueSequence: 1, generation: 0, automaticResumes: 0, failureRepeats: 0, progressRevision: 0, journalBytes: 0,
    retry: {}, ...over,
  }) as unknown as HubSubmission;
  const of = (...submissions: HubSubmission[]): HubStatus => ({ ...status(), submissions });
  const find = (events: HubEvents, id: string, type: string) => events.read(0).events.filter((event) => event.submissionId === id && event.type === type).at(-1)!;
  const blocked = (id: string, blocker = "needs an answer: graphloom hub resume x --answer q1 --text \"<answer>\"") => sub(id, { state: "blocked", blocker });

  it("resolves a blocked submission's event when it is resumed, canceled or archived, and when a new blocker takes its place", async () => {
    const root = await directory();
    const events = await HubEvents.open(root, status().hubId);
    await events.capture(of(sub("a"), sub("b"), sub("c"), sub("d")));
    await events.capture(of(blocked("a"), blocked("b"), blocked("c"), blocked("d")));
    for (const id of ["a", "b", "c", "d"]) expect(find(events, id, "submission.blocked")).toMatchObject({ severity: "attention" });
    expect(events.inbox({ all: true }, false).events.map((event) => event.submissionId)).toEqual(["a", "b", "c", "d"]);
    // a is resumed (queued again), b canceled, c archived (gone from the queue), d blocked on something else.
    await events.capture(of(sub("a"), sub("b", { state: "canceled" }), blocked("d", "approval publish: graphloom hub resume d --approve publish")));
    const moved = find(events, "a", "submission.moved");
    expect(events.read(0).events.find((event) => event.submissionId === "a" && event.type === "submission.blocked")).toMatchObject({ resolvedAt: expect.any(String), resolvedReason: "submission a is queued", resolvedBy: moved.id });
    expect(events.read(0).events.find((event) => event.submissionId === "b" && event.type === "submission.blocked")).toMatchObject({ resolvedReason: "submission b is canceled", resolvedBy: find(events, "b", "submission.canceled").id });
    const archived = events.read(0).events.find((event) => event.submissionId === "c" && event.type === "submission.blocked")!;
    expect(archived).toMatchObject({ resolvedReason: "submission c was archived" });
    expect(archived.resolvedBy).toBeUndefined();
    const [first, second] = events.read(0).events.filter((event) => event.submissionId === "d" && event.type === "submission.blocked");
    expect(first).toMatchObject({ resolvedReason: `superseded by ${second!.id}`, resolvedBy: second!.id });
    expect(second!.resolvedAt).toBeUndefined();
    // Resolution is not acknowledgement: nothing is acknowledged, and the inbox lists what still waits (b's cancel, d's new block).
    expect(events.read(0).events.every((event) => event.ackedAt === undefined)).toBe(true);
    expect(events.inbox({ all: true }, false)).toMatchObject({ events: [expect.objectContaining({ submissionId: "b", type: "submission.canceled" }), expect.objectContaining({ id: second!.id })], resolvedHidden: 4 });
    expect(events.inbox({ all: true }, false, true).events).toHaveLength(6);
    // A resolved event can still be acknowledged by the operator, and acknowledging never resolves.
    expect(await events.acknowledge({ ids: [first!.id, second!.id] })).toMatchObject({ acknowledged: [first!.id, second!.id] });
    expect(find(events, "d", "submission.blocked")).toMatchObject({ ackedAt: expect.any(String) });
    expect(find(events, "d", "submission.blocked").resolvedAt).toBeUndefined();
  });

  it("resolves a plugin defect when its submission leaves blocked, a disk hold when it clears, and keeps ends (succeeded, failed, canceled) open", async () => {
    const events = await HubEvents.open(await directory(), status().hubId);
    const defect = sub("p", { state: "blocked", blocker: "undeclared edge", observation: { protocolVersion: 1, observedAt: "x", stateRevision: 1, progressRevision: 1, status: "stopped", continuation: { kind: "operator", cause: "plugin-defect", evidenceRefs: [] } } });
    const hold = sub("k", { blocker: "free disk on /repos/x is 3 GiB, below minFreeDiskGiB 10", diskHold: { path: "/repos/x", freeGiB: 3, minFreeGiB: 10, since: "2026-12-24T00:00:01.000Z" } });
    await events.capture(of(sub("p"), sub("k"), sub("s"), sub("f")));
    await events.capture(of(defect, hold, sub("s", { state: "succeeded", observation: { protocolVersion: 1, observedAt: "x", stateRevision: 1, progressRevision: 1, status: "succeeded" } }), sub("f", { state: "failed" })));
    expect(find(events, "p", "submission.plugin-defect")).toMatchObject({ severity: "attention" });
    expect(find(events, "k", "submission.disk-low")).toMatchObject({ severity: "attention" });
    await events.capture(of(sub("p", { state: "queued", generation: 1 }), sub("k", { state: "running" })));
    expect(find(events, "p", "submission.plugin-defect")).toMatchObject({ resolvedReason: "submission p is queued" });
    expect(find(events, "k", "submission.disk-low")).toMatchObject({ resolvedReason: "the launch of k is no longer held for disk (running)" });
    // s and f are archived now (gone), but an end is a fact, not a condition: the delivery and the diagnosis stay the operator's.
    expect(find(events, "s", "submission.succeeded")).toMatchObject({ severity: "attention" });
    expect(find(events, "s", "submission.succeeded").resolvedAt).toBeUndefined();
    expect(find(events, "f", "submission.failed").resolvedAt).toBeUndefined();
    expect(events.inbox({ all: true }, false).events.map((event) => event.type)).toEqual(["submission.succeeded", "submission.failed"]);
  });

  it("makes a memory kill the hub retries by itself info, and one with its retries spent (blocked) attention until the submission is resumed", async () => {
    const events = await HubEvents.open(await directory(), status().hubId);
    const oom = (launchId: string) => ({ launchId, recordedAt: "2026-12-24T00:00:00.000Z", oom: 1, oomKills: 1 });
    await events.capture(of(sub("m")));
    await events.capture(of(sub("m", { state: "waiting", eligibleAt: "2026-12-24T00:01:00.000Z", lastLaunchMemory: oom("l-1") })));
    expect(find(events, "m", "submission.memory-killed")).toMatchObject({ severity: "info" });
    expect(events.inbox({ all: true }, false).events).toEqual([]);
    expect(events.poll({ since: 0, scope: { all: true }, until: "attention" }).events).toEqual([]);
    await events.capture(of(sub("m", { state: "blocked", blocker: "automatic retries spent", lastLaunchMemory: oom("l-2") })));
    expect(find(events, "m", "submission.memory-killed")).toMatchObject({ severity: "attention", message: expect.stringContaining("launch l-2 was killed for memory") });
    expect(events.inbox({ all: true }, false).events.map((event) => event.type)).toEqual(["submission.memory-killed", "submission.blocked"]);
    await events.capture(of(sub("m", { state: "queued", generation: 3, lastLaunchMemory: oom("l-2") })));
    expect(find(events, "m", "submission.memory-killed")).toMatchObject({ resolvedReason: "submission m is queued" });
    expect(events.inbox({ all: true }, false).events).toEqual([]);
  });

  it("resolves loop.held on a release (by the release's event), loop.blocked on a clean tick or a new reason, and loop.subject-blocked when none is left", async () => {
    const events = await HubEvents.open(await directory(), status().hubId);
    await events.capture(status());
    const held = await events.loopMark("nightly", "held", "a\nfailed", { type: "loop.held", severity: "attention", loop: "nightly", message: "loop nightly is held" });
    const block1 = await events.loopMark("nightly", "blocked", "preflight: git", { type: "loop.blocked", severity: "attention", loop: "nightly", message: "blocked: preflight" });
    const block2 = await events.loopMark("nightly", "blocked", "bundle changed", { type: "loop.blocked", severity: "attention", loop: "nightly", message: "blocked: bundle" });
    const subjects = await events.loopMark("other", "subjects", "s-1", { type: "loop.subject-blocked", severity: "attention", loop: "other", message: "1 subject blocked" });
    const byId = (id: string) => events.read(0).events.find((event) => event.id === id)!;
    expect(byId(block1!.id)).toMatchObject({ resolvedBy: block2!.id, resolvedReason: `superseded by ${block2!.id}` });
    expect(byId(held!.id).resolvedAt).toBeUndefined();
    const released = await events.release("nightly", { type: "loop.released", severity: "info", loop: "nightly", message: "released by tester" });
    expect(byId(held!.id)).toMatchObject({ resolvedBy: released!.id, resolvedReason: "loop nightly is no longer held" });
    await events.loopMark("nightly", "blocked", undefined);
    expect(byId(block2!.id)).toMatchObject({ resolvedReason: "loop nightly's ticks are no longer blocked" });
    expect(byId(subjects!.id).resolvedAt).toBeUndefined();
    await events.loopMark("other", "subjects", undefined);
    expect(byId(subjects!.id)).toMatchObject({ resolvedReason: "no subject of loop other is blocked" });
    expect(events.inbox({ all: true }, false).events).toEqual([]);
  });

  it("raises a loop's notice once per loop and id, over restarts and acknowledgement, and resolves it a day after the hook stopped reporting it", async () => {
    const root = await directory();
    let now = Date.parse("2027-01-01T00:00:00Z");
    const hours = (n: number) => { now += n * 3_600_000; };
    let events = await HubEvents.open(root, status().hubId, () => now);
    await events.capture(status());
    const notices = () => events.read(0).events.filter((event) => event.type === "loop.notice");
    const a = { id: "constructor", text: "look at a" };
    const b = { id: "b", text: "look at b" };
    await events.loopNotices("nightly", []);
    await events.loopNotices("nightly", [a]);
    expect(notices()).toEqual([expect.objectContaining({ severity: "attention", loop: "nightly", notice: "constructor", message: "loop nightly: look at a", next: [`graphloom hub inbox --ack ${notices()[0]!.id}`] })]);
    // Again, with another text, after a restart, and after it was acknowledged: nothing new. Another loop's same id is its own.
    await events.loopNotices("nightly", [{ ...a, text: "look at a, 2 days" }]);
    events = await HubEvents.open(root, status().hubId, () => now);
    await events.loopNotices("nightly", [a, b]);
    expect(events.poll({ since: 0, scope: { loops: ["nightly"], submissions: [] }, until: "attention" }).events.map((event) => event.notice)).toEqual(["constructor", "b"]);
    await events.acknowledge({ ids: [notices()[0]!.id] });
    await events.loopNotices("nightly", [a, b]);
    await events.loopNotices("other", [b]);
    expect(notices().map((event) => [event.loop, event.notice])).toEqual([["nightly", "constructor"], ["nightly", "b"], ["other", "b"]]);
    // A tick without it does not end it; one that has it again starts the wait over.
    await events.loopNotices("nightly", [a]);
    hours(23); await events.loopNotices("nightly", [a, b]);
    hours(1); await events.loopNotices("nightly", [a]);
    hours(23); await events.loopNotices("nightly", [a]);
    expect(notices()[1]!.resolvedAt).toBeUndefined();
    hours(1); await events.loopNotices("nightly", [a]);
    expect(notices()[1]).toMatchObject({ resolvedReason: "loop nightly no longer reports it" });
    expect(notices()[1]!.ackedAt).toBeUndefined();
    expect(notices()[2]!.resolvedAt).toBeUndefined();
    // Back after it was over: news again.
    await events.loopNotices("nightly", [a, b]);
    expect(notices().filter((event) => event.loop === "nightly").map((event) => event.notice)).toEqual(["constructor", "b", "b"]);
    // Removed loops: their notices end at the hub's next start; a loop that is there, or cannot be read, keeps its own.
    await events.reconcileHolds(new Map([["nightly", "free"]]));
    expect(events.inbox({ all: true }, false).events.map((event) => event.loop)).toEqual(["nightly"]);
  });

  it("remembers at most 200 notices of a loop: one past it is raised once there is room, never twice", async () => {
    let now = Date.parse("2027-01-01T00:00:00Z");
    const events = HubEvents.volatile(status().hubId, () => now);
    const many = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, text: "x" }));
    const raised = () => events.history().events.filter((event) => event.type === "loop.notice").length;
    await events.loopNotices("nightly", many);
    await events.loopNotices("nightly", many);
    expect(raised()).toBe(200);
    await events.loopNotices("nightly", many.slice(1));
    now += 24 * 3_600_000;
    await events.loopNotices("nightly", many.slice(1));
    expect(raised()).toBe(201);
    // All loops together: 2000, so the log never outgrows what a start reads.
    const { events: log } = events.history();
    const before = log.at(-1)!.sequence;
    for (let i = 0; i < 10; i++) await events.loopNotices(`loop-${i}`, many.slice(0, 200));
    expect(events.history().events.at(-1)!.sequence - before).toBe(1800);
  });

  it("keeps resolutions across a restart, resolves on the first change after it what ended meanwhile, and resolves what an older hub left open", async () => {
    const root = await directory();
    const first = await HubEvents.open(root, status().hubId);
    await first.capture(of(sub("a"), sub("b")));
    await first.capture(of(blocked("a"), blocked("b")));
    await first.capture(of(sub("a"), blocked("b")));
    // Restarted: a's resolution was written with the log; b ended while the hub was down (archived) and is resolved at the first capture.
    const second = await HubEvents.open(root, status().hubId);
    expect(find(second, "a", "submission.blocked")).toMatchObject({ resolvedReason: "submission a is queued" });
    expect(find(second, "b", "submission.blocked").resolvedAt).toBeUndefined();
    await second.capture(of(sub("a")));
    expect(find(second, "b", "submission.blocked")).toMatchObject({ resolvedReason: "submission b was archived" });
    const stored = JSON.parse(await readFile(path.join(root, "events.json"), "utf8")) as { events: HubEvent[] };
    expect(stored.events.filter((event) => event.type === "submission.blocked").every((event) => event.resolvedAt !== undefined)).toBe(true);
    // A log an older hub wrote: a loop.held its operator released hours ago (its mark is gone) is still open, as are a block of a
    // run that went on. The first change after the upgrade resolves both; a wait from before them hands out neither.
    const old = await directory();
    await writeFile(path.join(old, "events.json"), JSON.stringify({
      version: 2, hubId: status().hubId, sequence: 3, floor: 0, seeded: true, marks: {}, seen: { x: { state: "running" } }, loops: {},
      events: [
        { id: "e1", sequence: 1, at: "2026-12-27T00:00:00.000Z", kind: "loop.held", type: "loop.held", severity: "attention", loop: "nightly", message: "held", next: [] },
        { id: "e2", sequence: 2, at: "2026-12-27T00:00:00.000Z", kind: "blocked", type: "submission.blocked", severity: "attention", submissionId: "x", runId: "r-x", message: "blocked", next: [] },
        { id: "e3", sequence: 3, at: "2026-12-27T00:00:00.000Z", kind: "loop.released", type: "loop.released", severity: "info", loop: "nightly", message: "released", next: [] },
      ],
    }));
    const upgraded = await HubEvents.open(old, status().hubId);
    expect(upgraded.inbox({ all: true }, false).events.map((event) => event.id)).toEqual(["e1", "e2"]);
    await upgraded.capture(of(sub("x", { state: "running" })));
    expect(upgraded.inbox({ all: true }, false)).toMatchObject({ events: [], resolvedHidden: 2 });
    expect(upgraded.poll({ since: 0, scope: { all: true }, until: "attention" }).events).toEqual([]);
  });

  it("never hands a resolved event to a wait, in any mode, and leaves it to ordinary retention", async () => {
    const events = await HubEvents.open(await directory(), status().hubId);
    await events.capture(of(sub("a")));
    const cursor = events.read().cursor;
    await events.capture(of(blocked("a")));
    expect(events.poll({ since: cursor, scope: { all: true }, until: "attention" }).events.map((event) => event.type)).toEqual(["submission.blocked"]);
    await events.capture(of(sub("a", { state: "running" })));
    // A session that missed both now hears neither the block nor (for attention) the move: the run went on without the operator.
    for (const until of ["attention", "done"] as const) expect(events.poll({ since: cursor, scope: { all: true }, until }).events).toEqual([]);
    expect(events.poll({ since: cursor, scope: { all: true }, until: "moves" }).events.map((event) => event.type)).toEqual(["submission.moved"]);
    // The full trace (hub watch --json) still has it, marked.
    expect(events.read(cursor).events.find((event) => event.type === "submission.blocked")).toMatchObject({ resolvedAt: expect.any(String) });
    // Not kept past the move retention as an open attention event would be.
    for (let index = 0; index < 600; index++) await events.capture({ ...of(sub("a", { state: "running" })), maxConcurrentRuns: index % 2 });
    expect(events.read(0).events.some((event) => event.type === "submission.blocked")).toBe(false);
  });
});

describe("long and repeated blocks (docs/design-run-hub.md §8.1)", () => {
  const MINUTE = 60_000;
  const LONG = { longBlockedMs: 120 * MINUTE };
  const sub = (id: string, over: Record<string, unknown> = {}) => ({
    id, runId: `r-${id}`, hubId: "h", acceptedAt: "2026-12-24T00:00:00.000Z", updatedAt: "2026-12-24T00:00:00.000Z", requestDigest: "a".repeat(64), contentDigest: "b".repeat(64),
    input: { repoPath: "/repos/x", baseCommit: "c".repeat(40) }, desiredAction: "execute", state: "running", queueSequence: 1, generation: 1, automaticResumes: 0, failureRepeats: 0, progressRevision: 0, journalBytes: 0,
    retry: {}, ...over,
  }) as unknown as HubSubmission;
  const of = (...submissions: HubSubmission[]): HubStatus => ({ ...status(), submissions });
  const blocked = (id: string, blocker = "question q1: which flag?") => sub(id, { state: "blocked", blocker });
  const ofType = (events: HubEvents, type: string) => events.read(0).events.filter((event) => event.type === type);
  let clock = Date.parse("2026-12-24T00:00:00.000Z");
  const open = (root: string) => HubEvents.open(root, status().hubId, () => clock);

  it("raises one long-blocked event per block once the threshold passes, never before, and resolves it when the block ends", async () => {
    clock = Date.parse("2026-12-24T00:00:00.000Z");
    const events = await open(await directory());
    await events.capture(of(sub("a")), LONG);
    await events.capture(of(blocked("a")), LONG);
    clock += 119 * MINUTE;
    await events.capture(of(blocked("a")), LONG);
    expect(ofType(events, "submission.long-blocked")).toEqual([]);
    clock += 2 * MINUTE;
    await events.capture(of(blocked("a")), LONG);
    const [long] = ofType(events, "submission.long-blocked");
    expect(long).toMatchObject({ severity: "attention", submissionId: "a", next: ["graphloom hub inspect a", "graphloom hub logs a"], message: expect.stringContaining("blocked for 2h 01m") });
    expect(long!.message).toContain("question q1");
    for (let index = 0; index < 5; index++) { clock += 30 * MINUTE; await events.capture(of(blocked("a")), LONG); }
    expect(ofType(events, "submission.long-blocked")).toHaveLength(1);
    expect(events.blockMarks().a).toMatchObject({ longBlocked: true });
    // The block ends: the event is resolved with the reason, never acknowledged.
    await events.capture(of(sub("a")), LONG);
    expect(ofType(events, "submission.long-blocked")[0]).toMatchObject({ resolvedReason: "submission a is running" });
    expect(ofType(events, "submission.long-blocked")[0]!.ackedAt).toBeUndefined();
    expect(events.inbox({ all: true }, false).events.map((event) => event.type)).toEqual(["submission.blocked"].filter(() => false));
    // The next block is its own block: a new event after another threshold.
    await events.capture(of(blocked("a")), LONG);
    clock += 121 * MINUTE;
    await events.capture(of(blocked("a")), LONG);
    expect(ofType(events, "submission.long-blocked")).toHaveLength(2);
  });

  it("does not raise it twice across a hub restart", async () => {
    clock = Date.parse("2026-12-24T00:00:00.000Z");
    const root = await directory();
    let events = await open(root);
    await events.capture(of(blocked("a")), LONG);
    clock += 3 * 60 * MINUTE;
    await events.capture(of(blocked("a")), LONG);
    await events.capture(of(blocked("a")), LONG);
    expect(ofType(events, "submission.long-blocked")).toHaveLength(1);
    events = await open(root);
    clock += 60 * MINUTE;
    await events.capture(of(blocked("a")), LONG);
    expect(ofType(events, "submission.long-blocked")).toHaveLength(1);
    expect(events.blockMarks().a).toMatchObject({ longBlocked: true, since: "2026-12-24T00:00:00.000Z" });
  });

  it("raises nothing when the threshold is off, and a changed blocker starts a new block that resolves the old long one", async () => {
    clock = Date.parse("2026-12-24T00:00:00.000Z");
    const events = await open(await directory());
    await events.capture(of(blocked("a")), { longBlockedMs: 0 });
    clock += 10 * 60 * MINUTE;
    await events.capture(of(blocked("a")), { longBlockedMs: 0 });
    expect(ofType(events, "submission.long-blocked")).toEqual([]);
    // Turned on, a block already past the threshold is raised at the next capture.
    await events.capture(of(blocked("a")), LONG);
    expect(ofType(events, "submission.long-blocked")).toHaveLength(1);
    await events.capture(of(blocked("a", "approval publish")), LONG);
    expect(ofType(events, "submission.long-blocked")[0]).toMatchObject({ resolvedReason: "the block of a that was long ended" });
  });

  it("marks a submission that blocks again on the same blocker text after a resume or an answer, and not one with a new blocker", async () => {
    clock = Date.parse("2026-12-24T00:00:00.000Z");
    const events = await open(await directory());
    await events.capture(of(sub("a")), LONG);
    await events.capture(of(blocked("a")), LONG);
    expect(events.blockMarks().a).toEqual({ since: new Date(clock).toISOString(), occurrences: 1 });
    expect(ofType(events, "submission.blocked")[0]!.repeat).toBeUndefined();
    // Resumed, then blocked on the same question again.
    await events.capture(of(sub("a")), LONG);
    await events.capture(of(blocked("a")), LONG);
    expect(events.blockMarks().a).toMatchObject({ occurrences: 2, repeated: true });
    expect(ofType(events, "submission.blocked").at(-1)).toMatchObject({ repeat: 2, message: expect.stringContaining("blocked again on the same blocker (2nd time)") });
    // A different blocker is a first time; the first text again is the third.
    await events.capture(of(sub("a")), LONG);
    await events.capture(of(blocked("a", "something else")), LONG);
    expect(events.blockMarks().a).toMatchObject({ occurrences: 1 });
    expect(events.blockMarks().a!.repeated).toBeUndefined();
    await events.capture(of(sub("a")), LONG);
    await events.capture(of(blocked("a")), LONG);
    expect(ofType(events, "submission.blocked").at(-1)).toMatchObject({ repeat: 3, message: expect.stringContaining("(3rd time)") });
  });

  it("counts a resume that re-blocks on the same text between two captures as a new block, and keeps the most recently met blocker texts", async () => {
    clock = Date.parse("2026-12-24T00:00:00.000Z");
    const events = await open(await directory());
    await events.capture(of(blocked("a")), LONG);
    clock += 3 * 60 * MINUTE;
    await events.capture(of(blocked("a")), LONG);
    expect(ofType(events, "submission.long-blocked")).toHaveLength(1);
    // Resumed and blocked again (a later launch) with no capture in between.
    clock += MINUTE;
    await events.capture(of(sub("a", { state: "blocked", blocker: "question q1: which flag?", generation: 2 })), LONG);
    expect(events.blockMarks().a).toMatchObject({ occurrences: 2, repeated: true, since: new Date(clock).toISOString() });
    expect(events.blockMarks().a!.longBlocked).toBeUndefined();
    expect(ofType(events, "submission.long-blocked")[0]).toMatchObject({ resolvedReason: "the block of a that was long ended" });
    // The history keeps the 16 texts met last: a text that recurs stays.
    for (let index = 0; index < 16; index++) { await events.capture(of(sub("b")), LONG); await events.capture(of(blocked("b", `q${index}`)), LONG); }
    await events.capture(of(sub("b")), LONG); await events.capture(of(blocked("b", "q0")), LONG);
    await events.capture(of(sub("b")), LONG); await events.capture(of(blocked("b", "new")), LONG);
    await events.capture(of(sub("b")), LONG); await events.capture(of(blocked("b", "q0")), LONG);
    expect(events.blockMarks().b).toMatchObject({ occurrences: 3, repeated: true });
  });

  it("keeps the repeat count across a restart", async () => {
    const root = await directory();
    let events = await open(root);
    await events.capture(of(sub("a")), LONG);
    await events.capture(of(blocked("a")), LONG);
    await events.capture(of(sub("a")), LONG);
    events = await open(root);
    await events.capture(of(blocked("a")), LONG);
    expect(events.blockMarks().a).toMatchObject({ occurrences: 2, repeated: true });
  });
});
