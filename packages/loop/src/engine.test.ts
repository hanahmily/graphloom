// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { decide, parseLoopDefinition, runKey, type DecideInput, type KnownKey, type SubmissionState } from "./index.js";

const loop = (limits: object = {}) => parseLoopDefinition({ name: "L", every: "1m", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 10, maxLiveRuns: 10, maxStartsPerDay: 10, ...limits } });
const input = (over: Partial<DecideInput> & { limits?: object } = {}): DecideInput => {
  const { limits, ...rest } = over;
  return { loop: loop(limits), now: "2026-01-01T00:00:00Z", candidates: [{ key: "a", taskArgs: ["x"] }], knownKeys: new Map(), liveRunCount: 0, startsToday: 0, ...rest };
};

describe("decide", () => {
  it("starts a new subject at generation 0 with its run key and args", () => {
    expect(decide(input())).toEqual([{ action: "start", subject: "a", key: "loop:L:a:0", generation: 0, taskArgs: ["x"] }]);
  });

  it.each<[SubmissionState, RegExp]>([
    ["queued", /^live/], ["running", /^live/], ["waiting", /^live/],
    ["blocked", /waiting for the operator, subject skipped/], ["failed", /needs the operator/],
    ["succeeded", /already succeeded/], ["canceled", /already canceled/],
    ["archived", /archived/],
  ])("never restarts a %s key", (state, reason) => {
    const [d] = decide(input({ knownKeys: new Map([["loop:L:a:0", { state, generation: 0 }]]) }));
    expect(d!.action).toBe("skip");
    expect((d as { reason: string }).reason).toMatch(reason);
  });

  it("does not start or count a duplicate subject twice", () => {
    const ds = decide(input({ limits: { maxStartsPerTick: 2 }, candidates: [{ key: "a", taskArgs: [] }, { key: "a", taskArgs: [] }, { key: "b", taskArgs: [] }] }));
    expect(ds.map((d) => d.action)).toEqual(["start", "skip", "start"]);
    expect((ds[1] as { reason: string }).reason).toBe("duplicate subject in this tick");
  });

  it("starts at most one candidate of an exclusivity group per tick, counting only one that can start; the rest are deferred, not stopped", () => {
    const g = (key: string) => ({ key, taskArgs: [], exclusive: "merge" });
    // The first is already known (succeeded without merging): it does not use the slot, the second starts, the third is deferred.
    const ds = decide(input({ candidates: [g("a"), g("b"), g("c"), { key: "d", taskArgs: [] }], knownKeys: new Map([["loop:L:a:0", { state: "succeeded" as const, generation: 0 }]]) }));
    expect(ds.map((d) => d.action)).toEqual(["skip", "start", "skip", "start"]);
    expect((ds[0] as { reason: string }).reason).toMatch(/already succeeded/);
    expect((ds[2] as { reason: string }).reason).toBe('deferred: one "merge" start per tick (b started first); offered again next tick');
    // A candidate the caps block does not use the slot either; a failed first one hands it on.
    const next = decide(input({ candidates: [g("a"), g("b")], knownKeys: new Map([["loop:L:a:0", { state: "failed" as const, generation: 0 }]]) }));
    expect(next.map((d) => d.action)).toEqual(["skip", "start"]);
  });

  it("limits live runs per group: a group at its limit waits with the holder named, other groups and ungrouped candidates start, and starts this tick count", () => {
    const g = (key: string, group?: string) => ({ key, taskArgs: [], ...(group !== undefined ? { group } : {}) });
    const live = new Map([["pr:o/r#1", ["s-1 (running)"]]]);
    const ds = decide(input({ limits: { maxLivePerGroup: 1 }, liveGroups: live, candidates: [g("a", "pr:o/r#1"), g("b", "pr:o/r#2"), g("c", "pr:o/r#2"), g("d")] }));
    expect(ds.map((d) => d.action)).toEqual(["skip", "start", "skip", "start"]);
    expect((ds[0] as { reason: string }).reason).toBe('waiting: 1 run of group "pr:o/r#1" is live (s-1 (running)); maxLivePerGroup 1; offered again when it has ended');
    expect((ds[2] as { reason: string }).reason).toMatch(/^waiting: 1 run of group "pr:o\/r#2" is live \(b \(starting this tick\)\)/);
    expect(ds[1]).toMatchObject({ group: "pr:o/r#2" });
    expect(ds[3]).not.toHaveProperty("group");
    // A limit of 2 admits a second; without a limit the group is only data.
    expect(decide(input({ limits: { maxLivePerGroup: 2 }, liveGroups: live, candidates: [g("a", "pr:o/r#1"), g("b", "pr:o/r#1")] })).map((d) => d.action)).toEqual(["start", "skip"]);
    expect(decide(input({ liveGroups: live, candidates: [g("a", "pr:o/r#1")] })).map((d) => d.action)).toEqual(["start"]);
  });

  it("a group that waits uses no cap and no exclusivity slot", () => {
    const live = new Map([["G", ["s-1 (queued)"]]]);
    const ds = decide(input({ limits: { maxLivePerGroup: 1, maxStartsPerTick: 1 }, liveGroups: live, candidates: [{ key: "a", taskArgs: [], group: "G", exclusive: "x" }, { key: "b", taskArgs: [], exclusive: "x" }] }));
    expect(ds.map((d) => d.action)).toEqual(["skip", "start"]);
  });

  it("an absent maxStartsPerDay never limits; a declared one still does", () => {
    const withoutCap = parseLoopDefinition({ name: "L", every: "1m", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 100, maxLiveRuns: 100 } });
    expect(withoutCap.limits.maxStartsPerDay).toBeUndefined();
    const many = Array.from({ length: 30 }, (_, i) => ({ key: `s${i}`, taskArgs: [] }));
    expect(decide({ ...input(), loop: withoutCap, candidates: many, startsToday: 1_000_000 }).every((d) => d.action === "start")).toBe(true);
    const capped = decide(input({ limits: { maxStartsPerDay: 3 }, candidates: many.slice(0, 5), startsToday: 1 }));
    expect(capped.map((d) => d.action)).toEqual(["start", "start", "skip", "skip", "skip"]);
    expect((capped[2] as { reason: string }).reason).toBe("maxStartsPerDay reached");
  });

  it("accepts a plain record for known keys", () => {
    const [d] = decide(input({ knownKeys: { "loop:L:a:0": { state: "failed", generation: 0 } } }));
    expect(d!.action).toBe("skip");
  });

  it("an unparked subject uses the new generation and starts again", () => {
    const known = new Map<string, KnownKey>([["loop:L:a:0", { state: "failed", generation: 0 }]]);
    const [d] = decide(input({ knownKeys: known, generations: new Map([["a", 1]]) }));
    expect(d).toMatchObject({ action: "start", key: "loop:L:a:1", generation: 1 });
    const [e] = decide(input({ knownKeys: new Map([...known, ["loop:L:a:1", { state: "running" as const, generation: 1 }]]), generations: { a: 1 } }));
    expect(e!.action).toBe("skip");
  });

  it("keeps candidate order and stops at maxStartsPerTick", () => {
    const candidates = ["a", "b", "c"].map((key) => ({ key, taskArgs: [] }));
    const out = decide(input({ candidates, limits: { maxStartsPerTick: 2 } }));
    expect(out.map((d) => [d.subject, d.action])).toEqual([["a", "start"], ["b", "start"], ["c", "skip"]]);
    expect((out[2] as { reason: string }).reason).toBe("maxStartsPerTick reached");
  });

  it.each([
    ["maxLiveRuns", { limits: { maxLiveRuns: 3 }, liveRunCount: 2 }, 1],
    ["maxStartsPerDay", { limits: { maxStartsPerDay: 4 }, startsToday: 3 }, 1],
    ["maxLiveRuns", { limits: { maxLiveRuns: 2 }, liveRunCount: 5 }, 0],
    ["maxStartsPerDay", { limits: { maxStartsPerDay: 1 }, startsToday: 1 }, 0],
  ])("caps on %s", (name, over, starts) => {
    const candidates = ["a", "b"].map((key) => ({ key, taskArgs: [] }));
    const out = decide(input({ candidates, ...over } as Partial<DecideInput>));
    expect(out.filter((d) => d.action === "start")).toHaveLength(starts);
    expect(out.filter((d) => d.action === "skip").every((d) => (d as { reason: string }).reason === `${name} reached`)).toBe(true);
  });

  it("an existing key does not consume a slot", () => {
    const candidates = ["a", "b"].map((key) => ({ key, taskArgs: [] }));
    const out = decide(input({ candidates, limits: { maxStartsPerTick: 1 }, knownKeys: new Map([["loop:L:a:0", { state: "succeeded" as const, generation: 0 }]]) }));
    expect(out.map((d) => d.action)).toEqual(["skip", "start"]);
  });

  it("is pure: the input is not mutated and repeats give the same answer", () => {
    const i = input();
    const before = JSON.stringify(i.candidates);
    expect(decide(i)).toEqual(decide(i));
    expect(JSON.stringify(i.candidates)).toBe(before);
  });

  it("runKey format", () => expect(runKey("n", "s:1", 2)).toBe("loop:n:s:1:2"));
});
