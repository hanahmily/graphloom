// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decide, LoopStore, parseLoopDefinition, runOutcome, scanOutcomes, tickDecisions, type DecideInput, type KeyView, type LoopState } from "./index.js";

const loop = parseLoopDefinition({ name: "L", every: "1m", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 10, maxLiveRuns: 10, maxStartsPerDay: 10 } });
const NOW = "2026-03-04T05:06:07Z";

describe("decide: the subject lock and a held loop (docs/design-loop.md section 8.1)", () => {
  const input = (over: Partial<DecideInput> = {}): DecideInput => ({ loop, now: NOW, candidates: [{ key: "a", taskArgs: [] }, { key: "b", taskArgs: [] }], knownKeys: new Map(), liveRunCount: 0, startsToday: 0, ...over });

  it("skips a subject another submission holds, and starts the rest", () => {
    const ds = decide(input({ subjectLocks: new Map([["a", "held by s-1 (running)"]]) }));
    expect(ds.map((d) => [d.subject, d.action, d.action === "skip" ? d.reason : ""])).toEqual([["a", "skip", "held by s-1 (running)"], ["b", "start", ""]]);
  });

  it("a held loop starts nothing; a known key and a locked subject keep their own reasons", () => {
    const ds = decide(input({
      candidates: [{ key: "a", taskArgs: [] }, { key: "b", taskArgs: [] }, { key: "c", taskArgs: [] }],
      knownKeys: new Map([["loop:L:a:0", { state: "running", generation: 0 }]]), subjectLocks: new Map([["b", "held by s-2 (blocked)"]]),
      held: { subject: "x", outcome: "failed" },
    }));
    expect(ds.map((d) => (d.action === "skip" ? d.reason : "start"))).toEqual(["live: already running", "held by s-2 (blocked)", "held by x (failed)"]);
  });

  it("tickDecisions asks the hub for each candidate's subject", () => {
    const asked: string[] = [];
    const result = tickDecisions({ loop, now: NOW, outcome: { kind: "candidates", candidates: [{ key: "a", taskArgs: [] }, { key: "b", taskArgs: [] }] }, lookup: () => undefined, liveRunCount: 0, startsToday: 0,
      lookupSubject: (subject) => { asked.push(subject); return subject === "b" ? { id: "s-9", state: "succeeded" } : undefined; } });
    expect(asked).toEqual(["a", "b"]);
    expect(result.kind === "decided" && result.decisions.map((d) => (d.action === "skip" ? d.reason : "start"))).toEqual(["start", "held by s-9 (succeeded)"]);
  });
});

describe("runOutcome and scanOutcomes", () => {
  it.each<[KeyView, ReturnType<typeof runOutcome>]>([
    [{ state: "running", archived: false }, undefined],
    [{ state: "exiting", archived: false }, undefined],
    [{ state: "waiting", archived: false, memoryKilled: true }, undefined],
    [{ state: "paused", archived: false }, undefined],
    [{ state: "succeeded", archived: false }, { outcome: "succeeded", bad: false }],
    [{ state: "succeeded", archived: false, outcome: "skipped" }, { outcome: "succeeded (skipped)", bad: false }],
    [{ state: "blocked", archived: false }, { outcome: "blocked", bad: true }],
    [{ state: "blocked", archived: false, memoryKilled: true }, { outcome: "blocked (killed for memory)", bad: true }],
    [{ state: "failed", archived: false }, { outcome: "failed", bad: true }],
    [{ state: "canceled", archived: false }, { outcome: "canceled", bad: true }],
    [{ state: "failed", archived: true }, { outcome: "failed (archived)", bad: true }],
    [{ state: "succeeded", archived: true }, { outcome: "succeeded (archived)", bad: false }],
    [{ archived: true }, { outcome: "archived", bad: false }],
  ])("%j is %j", (view, expected) => expect(runOutcome(view)).toEqual(expected));

  it.each<[KeyView, "loop" | "subject", ReturnType<typeof runOutcome>]>([
    [{ state: "canceled", archived: false, canceledWhileBlocked: true }, "subject", { outcome: "canceled while blocked", bad: false }],
    [{ state: "canceled", archived: true, canceledWhileBlocked: true }, "subject", { outcome: "canceled while blocked (archived)", bad: false }],
    [{ state: "canceled", archived: false, canceledWhileBlocked: true }, "loop", { outcome: "canceled", bad: true }],
    [{ state: "canceled", archived: false }, "subject", { outcome: "canceled", bad: true }],
    [{ state: "failed", archived: false, canceledWhileBlocked: true }, "subject", { outcome: "failed", bad: true }],
    [{ state: "succeeded", archived: false, outcome: "superseded" }, "subject", { outcome: "succeeded (superseded)", bad: false }],
  ])("%j under hold %s is %j", (view, hold, expected) => expect(runOutcome(view, hold)).toEqual(expected));

  const state = (over: Partial<LoopState> = {}): LoopState => ({
    schema: "graphloom-loop-v1", generations: { b: 1 },
    submissions: {
      "loop:L:a:0": { subject: "a", key: "loop:L:a:0", generation: 0, intentAt: "2026-03-04T01:00:00Z", runId: "r-a" },
      "loop:L:b:0": { subject: "b", key: "loop:L:b:0", generation: 0, intentAt: "2026-03-04T00:00:00Z", runId: "r-b0" },
      "loop:L:c:0": { subject: "c", key: "loop:L:c:0", generation: 0, intentAt: "2026-03-04T02:00:00Z", runId: "r-c" },
      "loop:L:d:0": { subject: "d", key: "loop:L:d:0", generation: 0, intentAt: "2026-03-04T00:30:00Z" },
      "loop:L:e:0": { subject: "e", key: "loop:L:e:0", generation: 0, intentAt: "2026-03-04T00:10:00Z", runId: "r-e", settled: { outcome: "failed", bad: true, at: NOW } },
    },
    ...over,
  });

  it("looks only at started, unsettled runs of the current generation, oldest first; the first bad one is the hold", () => {
    const asked: string[] = [];
    const views: Record<string, KeyView> = { "loop:L:a:0": { state: "canceled", archived: false, id: "s-a" }, "loop:L:c:0": { state: "failed", archived: false, id: "s-c" }, "loop:L:b:0": { state: "failed", archived: false } };
    const found = scanOutcomes(state(), (key) => { asked.push(key); return views[key]; });
    // b is unparked (generation 1), d has no run, e is settled.
    expect(asked).toEqual(["loop:L:a:0", "loop:L:c:0"]);
    expect(found.settled).toEqual([{ key: "loop:L:a:0", outcome: "canceled", bad: true }, { key: "loop:L:c:0", outcome: "failed", bad: true }]);
    expect(found.first).toEqual({ subject: "a", key: "loop:L:a:0", runId: "r-a", submissionId: "s-a", outcome: "canceled" });
  });

  it("a live or unknown run is left for later; a succeeded one is settled without a hold", () => {
    const found = scanOutcomes(state(), (key) => (key === "loop:L:a:0" ? { state: "succeeded", archived: false, outcome: "skipped" } : key === "loop:L:c:0" ? { state: "running", archived: false } : undefined));
    expect(found).toEqual({ settled: [{ key: "loop:L:a:0", outcome: "succeeded (skipped)", bad: false }] });
  });
});

describe("LoopStore: the hold", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "loop-hold-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function started(store: LoopStore, subject: string): Promise<string> {
    const key = `loop:L:${subject}:0`;
    await store.intent(subject, key, NOW);
    await store.started(key, `r-${subject}`);
    return key;
  }

  it("observe settles runs once and holds the loop once, durably; release lifts it and records who and when", async () => {
    const store = await LoopStore.open(dir);
    const a = await started(store, "a");
    const b = await started(store, "b");
    const hold = await store.observe([{ key: a, outcome: "failed", bad: true }], NOW, { subject: "a", key: a, runId: "r-a", outcome: "failed" });
    expect(hold).toEqual({ subject: "a", key: a, runId: "r-a", outcome: "failed", at: NOW });
    // A second bad outcome does not replace the first hold, and a settled run is not settled again.
    expect(await store.observe([{ key: a, outcome: "canceled", bad: true }, { key: b, outcome: "canceled", bad: true }], "2026-03-04T06:00:00Z", { subject: "b", key: b, runId: "r-b", outcome: "canceled" })).toEqual(hold);
    await store.close();
    const disk = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8")) as LoopState;
    expect(disk.hold).toEqual(hold);
    expect(disk.submissions[a]!.settled).toEqual({ outcome: "failed", bad: true, at: NOW });
    expect(disk.submissions[b]!.settled).toMatchObject({ outcome: "canceled" });

    const reopened = await LoopStore.open(dir);
    expect(reopened.snapshot().hold).toEqual(hold);
    const released = await reopened.release("gao", "2026-03-04T07:00:00Z", []);
    expect(released).toEqual({ at: "2026-03-04T07:00:00Z", by: "gao", hold });
    expect(reopened.snapshot().hold).toBeUndefined();
    await expect(reopened.release("gao", "2026-03-04T07:00:00Z", [])).rejects.toThrow(/not held/);
    await reopened.close();
    expect((await LoopStore.peek(dir)).lastRelease).toEqual(released);
  });

  it("release lifts a hold found but not recorded, and settles what it acknowledges", async () => {
    const store = await LoopStore.open(dir);
    const a = await started(store, "a");
    const released = await store.release("gao", NOW, [{ key: a, outcome: "blocked", bad: true }], { subject: "a", key: a, runId: "r-a", outcome: "blocked" });
    expect(released.hold).toEqual({ subject: "a", key: a, runId: "r-a", outcome: "blocked", at: NOW });
    expect(store.snapshot().submissions[a]!.settled).toEqual({ outcome: "blocked", bad: true, at: NOW });
    await expect(store.release("", NOW, [])).rejects.toThrow(/by must be/);
    await store.close();
  });

  it("refuses a malformed hold or settled record on read", async () => {
    const store = await LoopStore.open(dir);
    const a = await started(store, "a");
    await store.observe([{ key: a, outcome: "failed", bad: true }], NOW, { subject: "a", key: a, runId: "r-a", outcome: "failed" });
    await store.close();
    const file = path.join(dir, "state.json");
    const good = JSON.parse(await readFile(file, "utf8")) as Record<string, any>;
    await writeFile(file, JSON.stringify({ ...good, hold: { ...good.hold, outcome: "a\nb" } }));
    await expect(LoopStore.peek(dir)).rejects.toThrow(/hold needs an outcome/);
    await writeFile(file, JSON.stringify({ ...good, submissions: { [a]: { ...good.submissions[a], settled: { outcome: "x", bad: "yes", at: NOW } } } }));
    await expect(LoopStore.peek(dir)).rejects.toThrow(/malformed settled record/);
  });
});
