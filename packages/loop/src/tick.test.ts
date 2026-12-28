// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { describe, expect, it } from "vitest";
import { blockedSubjects, holdReleasable, scanOutcomes, MAX_RUN_KEY_BYTES, mapHubState, parseLoopDefinition, tickDecisions, type KeyView, type TickDecisionsInput } from "./index.js";

const loop = (limits: object = {}, name = "L") => parseLoopDefinition({ name, every: "1m", graph: "g", profile: "p", sink: "hub", limits: { maxStartsPerTick: 10, maxLiveRuns: 10, maxStartsPerDay: 10, ...limits } });
const cand = (key: string) => ({ key, taskArgs: [`arg-${key}`] });
const input = (over: Partial<TickDecisionsInput> & { limits?: object } = {}): TickDecisionsInput => {
  const { limits, ...rest } = over;
  return { loop: loop(limits), now: "2026-01-01T00:00:00Z", outcome: { kind: "candidates", candidates: [cand("a")] }, lookup: () => undefined, liveRunCount: 0, startsToday: 0, ...rest };
};
const reasons = (result: ReturnType<typeof tickDecisions>) => (result.kind === "decided" ? result.decisions.map((d) => [d.subject, d.action, "reason" in d ? d.reason : ""]) : result);
const rows = (result: ReturnType<typeof tickDecisions>): string[][] => { if (result.kind !== "decided") throw new Error(`not decided: ${result.kind}`); return result.decisions.map((d) => [d.subject, d.action, "reason" in d ? d.reason : ""]); };

describe("mapHubState", () => {
  it.each([
    ["queued", false, "queued"], ["starting", false, "running"], ["running", false, "running"], ["exiting", false, "running"], ["stopping", false, "running"],
    ["paused", false, "waiting"], ["waiting", false, "waiting"], ["blocked", false, "blocked"], ["failed", false, "failed"],
    ["succeeded", false, "succeeded"], ["canceled", false, "canceled"],
    ["succeeded", true, "archived"], ["failed", true, "archived"], [undefined, true, "archived"],
    ["something-new", false, "running"], [undefined, false, "running"],
  ])("%s (archived %s) is %s", (hub, archived, expected) => {
    expect(mapHubState(hub, { archived })).toBe(expected);
  });
});

describe("holdReleasable", () => {
  const view = (state: string | undefined, archived = false, outcome?: string): KeyView => ({ ...(state !== undefined ? { state } : {}), archived, ...(outcome !== undefined ? { outcome } : {}) });
  it("lifts the hold of a run that was blocked and has since succeeded, been canceled or been archived", () => {
    expect(holdReleasable("blocked", view("succeeded"))).toBe("succeeded");
    expect(holdReleasable("blocked (killed for memory)", view("succeeded", false, "merged"))).toBe("succeeded (merged)");
    expect(holdReleasable("blocked", view("canceled"))).toBe("canceled");
    expect(holdReleasable("blocked", view("succeeded", true))).toBe("succeeded (archived)");
    expect(holdReleasable("blocked", view(undefined, true))).toBe("archived");
  });
  it("keeps it for a run still blocked, live or failed (archived too), a key the hub does not know, and a hold from a failed or canceled run", () => {
    for (const v of [view("blocked"), view("running"), view("waiting"), view("queued"), view("failed"), view("failed", true), undefined]) expect(holdReleasable("blocked", v)).toBeUndefined();
    expect(holdReleasable("failed", view("succeeded"))).toBeUndefined();
    expect(holdReleasable("canceled", view("succeeded"))).toBeUndefined();
  });
});

describe("tickDecisions", () => {
  it("starts a new subject", () => {
    expect(tickDecisions(input())).toEqual({ kind: "decided", decisions: [{ action: "start", subject: "a", key: "loop:L:a:0", generation: 0, taskArgs: ["arg-a"] }] });
  });

  it.each<[KeyView, RegExp]>([
    [{ state: "running", archived: false }, /^live: already running/],
    [{ state: "starting", archived: false }, /^live: already running/],
    [{ state: "paused", archived: false }, /^live: already waiting/],
    [{ state: "queued", archived: false }, /^live: already queued/],
    [{ state: "blocked", archived: false }, /waiting for the operator/],
    [{ state: "failed", archived: false }, /needs the operator/],
    [{ state: "succeeded", archived: false }, /already succeeded/],
    [{ state: "canceled", archived: false }, /already canceled/],
    [{ state: "succeeded", archived: true }, /archived/],
    [{ archived: true }, /archived/],
  ])("skips a key the hub knows as %j", (view, reason) => {
    const asked: string[] = [];
    const result = tickDecisions(input({ lookup: (key) => { asked.push(key); return view; } }));
    expect(result.kind).toBe("decided");
    const [d] = (result as { decisions: Array<{ action: string; reason: string }> }).decisions;
    expect(d!.action).toBe("skip");
    expect(d!.reason).toMatch(reason);
    expect(asked).toEqual(["loop:L:a:0"]);
  });

  it("records each subject the hook skipped as a skip with its reason, after the candidates, using none of the caps", () => {
    const asked: string[] = [];
    const result = tickDecisions(input({
      limits: { maxStartsPerTick: 1 },
      generations: { c: 3 },
      outcome: { kind: "candidates", candidates: [cand("a")], skipped: [{ key: "b", reason: "blocked by #20 (open)" }, { key: "c", reason: "umbrella: 15 sub-issues" }, { key: "a", reason: "ignored: also a candidate" }, { key: "b", reason: "ignored: twice" }] },
      lookup: (key) => { asked.push(key); return undefined; },
    }));
    expect(result).toEqual({ kind: "decided", decisions: [
      { action: "start", subject: "a", key: "loop:L:a:0", generation: 0, taskArgs: ["arg-a"] },
      { action: "skip", subject: "b", key: "loop:L:b:0", generation: 0, reason: "blocked by #20 (open)" },
      { action: "skip", subject: "c", key: "loop:L:c:3", generation: 3, reason: "umbrella: 15 sub-issues" },
    ] });
    // A skipped subject is not looked up: nothing about it can start.
    expect(asked).toEqual(["loop:L:a:0"]);
  });

  describe("one live run per group (limits.maxLivePerGroup)", () => {
    const grouped = (key: string, group = "pr:o/r#1") => ({ key, taskArgs: [`arg-${key}`], group });
    const record = (key: string, group: string | undefined, over: object = {}) => ({ subject: key, key: `loop:L:${key}:0`, generation: 0, intentAt: "2026-01-01T00:00:00Z", runId: `run-${key}`, ...(group !== undefined ? { group } : {}), ...over });
    const submissions = (...records: Array<ReturnType<typeof record>>) => Object.fromEntries(records.map((r) => [r.key, r]));
    const views: Record<string, KeyView> = { "loop:L:old:0": { state: "running", archived: false, id: "s-old" } };

    it("skips the newer head's candidate while an older run of its group is live, naming the holder, and starts another group's", () => {
      const result = tickDecisions(input({
        limits: { maxLivePerGroup: 1 },
        outcome: { kind: "candidates", candidates: [grouped("new"), grouped("other", "pr:o/r#2")] },
        submissions: submissions(record("old", "pr:o/r#1")),
        lookup: (key) => views[key],
      }));
      expect(reasons(result)).toEqual([
        ["new", "skip", 'waiting: 1 run of group "pr:o/r#1" is live (s-old (running)); maxLivePerGroup 1; offered again when it has ended'],
        ["other", "start", ""],
      ]);
    });

    it("picks the candidate up once the older run has ended, was archived, or is blocked on the operator; queued and waiting runs hold the group", () => {
      const at = (view: KeyView | undefined, over: object = {}) => rows(tickDecisions(input({
        limits: { maxLivePerGroup: 1 }, outcome: { kind: "candidates", candidates: [grouped("new")] },
        submissions: submissions(record("old", "pr:o/r#1", over)), lookup: (key) => (key === "loop:L:old:0" ? view : undefined),
      })))[0]![1];
      expect(at({ state: "succeeded", archived: false })).toBe("start");
      expect(at({ state: "failed", archived: false })).toBe("start");
      expect(at({ state: "canceled", archived: false })).toBe("start");
      expect(at({ state: "blocked", archived: false })).toBe("start");
      expect(at({ state: "running", archived: true })).toBe("start");
      // A run recorded as settled (a blocked one under hold "loop") that the operator resumed is live again and holds the group.
      expect(at({ state: "running", archived: false }, { settled: { outcome: "blocked", bad: true, at: "2026-01-01T00:00:00Z" } })).toBe("skip");
      expect(at({ state: "queued", archived: false })).toBe("skip");
      expect(at({ state: "paused", archived: false })).toBe("skip");
      // An intent whose submit has not landed holds the group; an abandoned one, or a started run the hub forgot, does not.
      expect(at(undefined, { runId: undefined })).toBe("skip");
      expect(at(undefined, { runId: undefined, abandonedAt: "2026-01-01T00:01:00Z" })).toBe("start");
      expect(at(undefined)).toBe("start");
    });

    it("counts only records of its group, and reads nothing of the records when the loop sets no group limit", () => {
      const asked: string[] = [];
      const outcome = { kind: "candidates" as const, candidates: [grouped("new")] };
      const lookup = (key: string) => { asked.push(key); return views[key]; };
      expect(rows(tickDecisions(input({ limits: { maxLivePerGroup: 1 }, outcome, submissions: submissions(record("old", "pr:o/r#9")), lookup })))[0]![1]).toBe("start");
      asked.length = 0;
      expect(rows(tickDecisions(input({ outcome, submissions: submissions(record("old", "pr:o/r#1")), lookup })))[0]![1]).toBe("start");
      expect(asked).toEqual(["loop:L:new:0"]);
    });
  });

  it("looks a key up with the subject's current generation", () => {
    const asked: string[] = [];
    const result = tickDecisions(input({ generations: { a: 2 }, lookup: (key) => { asked.push(key); return key === "loop:L:a:1" ? { state: "failed", archived: false } : undefined; } }));
    expect(asked).toEqual(["loop:L:a:2"]);
    expect(result).toMatchObject({ decisions: [{ action: "start", key: "loop:L:a:2", generation: 2 }] });
  });

  it("applies the caps through decide()", () => {
    const many = { kind: "candidates" as const, candidates: ["a", "b", "c"].map(cand) };
    expect(reasons(tickDecisions(input({ outcome: many, limits: { maxStartsPerTick: 1 } })))).toEqual([["a", "start", ""], ["b", "skip", "maxStartsPerTick reached"], ["c", "skip", "maxStartsPerTick reached"]]);
    expect(reasons(tickDecisions(input({ outcome: many, liveRunCount: 9, limits: { maxLiveRuns: 10 } })))).toEqual([["a", "start", ""], ["b", "skip", "maxLiveRuns reached"], ["c", "skip", "maxLiveRuns reached"]]);
    expect(reasons(tickDecisions(input({ outcome: many, startsToday: 10 })))).toEqual([["a", "skip", "maxStartsPerDay reached"], ["b", "skip", "maxStartsPerDay reached"], ["c", "skip", "maxStartsPerDay reached"]]);
  });

  it("does not start a duplicate subject twice", () => {
    const outcome = { kind: "candidates" as const, candidates: [cand("a"), cand("a"), cand("b")] };
    expect(reasons(tickDecisions(input({ outcome })))).toEqual([["a", "start", ""], ["a", "skip", "duplicate subject in this tick"], ["b", "start", ""]]);
  });

  it("skips a candidate whose run key exceeds the hub's key limit, never truncates it, and spends no cap on it", () => {
    const room = MAX_RUN_KEY_BYTES - "loop:L::0".length;
    const exact = "x".repeat(room);
    const over = "y".repeat(room + 1);
    const multibyte = "é".repeat(Math.floor(room / 2) + 1); // fewer characters than the limit, more bytes
    const outcome = { kind: "candidates" as const, candidates: [cand(over), cand(multibyte), cand(exact), cand("b")] };
    const result = tickDecisions(input({ outcome, limits: { maxStartsPerTick: 1 } }));
    expect(reasons(result)).toEqual([[over, "skip", "run key too long"], [multibyte, "skip", "run key too long"], [exact, "start", ""], ["b", "skip", "maxStartsPerTick reached"]]);
    const decisions = (result as { decisions: Array<{ key: string }> }).decisions;
    expect(decisions[0]!.key).toBe(`loop:L:${over}:0`);
    expect(Buffer.byteLength(decisions[2]!.key)).toBe(MAX_RUN_KEY_BYTES);
  });

  it("counts a bigger generation's digits toward the limit", () => {
    const subject = "x".repeat(MAX_RUN_KEY_BYTES - "loop:L::0".length);
    expect(reasons(tickDecisions(input({ outcome: { kind: "candidates", candidates: [cand(subject)] }, generations: { [subject]: 10 } })))).toEqual([[subject, "skip", "run key too long"]]);
  });

  it("an empty candidate list decides nothing", () => {
    expect(tickDecisions(input({ outcome: { kind: "candidates", candidates: [] } }))).toEqual({ kind: "decided", decisions: [] });
  });

  it("mirrors the evaluator's other outcomes and asks the hub nothing", () => {
    const lookup = () => { throw new Error("must not be called"); };
    expect(tickDecisions(input({ lookup, outcome: { kind: "refused", reason: "bad profile" } }))).toEqual({ kind: "refused", reason: "bad profile" });
    expect(tickDecisions(input({ lookup, outcome: { kind: "blocked", reason: "hook failed" } }))).toEqual({ kind: "blocked", reason: "hook failed" });
    expect(tickDecisions(input({ lookup, outcome: { kind: "deferred", until: "2026-01-01T01:00:00Z", reason: "rate limit" } }))).toEqual({ kind: "deferred", until: "2026-01-01T01:00:00Z", reason: "rate limit" });
  });

  it("treats __proto__ as an ordinary subject", () => {
    expect(reasons(tickDecisions(input({ outcome: { kind: "candidates", candidates: [cand("__proto__")] }, generations: Object.create(null) })))).toEqual([["__proto__", "start", ""]]);
  });
});

describe("a loop that holds by subject", () => {
  const rec = (subject: string, key: string, at: string) => [key, { subject, key, generation: 0, intentAt: at, runId: `run-${subject}` }] as const;
  const state = { generations: {}, submissions: Object.fromEntries([rec("a", "k:a", "1"), rec("b", "k:b", "2"), rec("c", "k:c", "3")]) };
  const views: Record<string, KeyView> = { "k:a": { state: "blocked", archived: false, id: "s-a" }, "k:b": { state: "succeeded", archived: false }, "k:c": { state: "failed", archived: false } };
  const lookup = (key: string) => views[key];

  it("leaves a blocked run unrecorded and unheld; a failed one still holds; the default holds on the first bad outcome", () => {
    const subject = scanOutcomes(state, lookup, { hold: "subject" });
    expect(subject.settled.map((s) => s.key)).toEqual(["k:b", "k:c"]);
    expect(subject.first).toMatchObject({ subject: "c", outcome: "failed" });
    expect(scanOutcomes(state, lookup).first).toMatchObject({ subject: "a", outcome: "blocked" });
    expect(scanOutcomes(state, lookup, { hold: "loop" }).settled.map((s) => s.key)).toEqual(["k:a", "k:b", "k:c"]);
  });

  it("lists the blocked subjects from the hub's answer, never an archived, resumed or finished one", () => {
    expect(blockedSubjects(state, lookup)).toEqual([{ subject: "a", key: "k:a", runId: "run-a", submissionId: "s-a" }]);
    expect(blockedSubjects(state, (key) => (key === "k:a" ? { state: "blocked", archived: true } : undefined))).toEqual([]);
    expect(blockedSubjects(state, (key) => (key === "k:a" ? { state: "running", archived: false } : undefined))).toEqual([]);
  });
});
