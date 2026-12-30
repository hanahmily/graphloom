// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { validateLoopReply, type EvidenceRecord, type LoopCandidatesInput } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import type { PullSnapshot } from "../src/evidence.js";
import { definitionFor, describing, loopCandidates, merging, parseMaintainProfile, queueItemOf, standing, updating } from "../src/index.js";
import { profileSet } from "./fixture.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = "2026-12-06T10:00:00.000Z";
const set = (merge: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => profileSet({ holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] }, merge: { enabled: true, via: "queue", blockLabels: ["do-not-merge"], ...merge }, ...more });
const profile = (merge: Record<string, unknown> = {}) => parseMaintainProfile(set(merge));

/** Events by minute after the head appeared at minute 0: `+1` an addition, `-2 failed_checks` a removal. */
function events(...list: string[]): Record<string, unknown>[] {
  return list.map((text, i) => {
    const m = /^([+-])(-?\d+)(?: (\S+))?$/.exec(text)!;
    const createdAt = new Date(Date.parse("2026-12-06T00:00:00Z") + Number(m[2]) * 60_000).toISOString();
    return m[1] === "+" ? { id: `E${i}`, event: "added", createdAt, actor: "maintainer" } : { id: `E${i}`, event: "removed", createdAt, actor: "github-merge-queue", reason: m[3] ?? null, beforeCommit: null };
  });
}
const item = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({ number: 7, state: "open", draft: false, headSha: HEAD, baseRef: "main", mergeQueueEnabled: true, queueEntry: null, headSince: "2026-12-06T00:00:00Z", headSetAt: "2026-12-06T00:00:00Z", events: [], complete: true, ...fields });
const entry = (fields: Record<string, unknown> = {}) => ({ state: "awaiting_checks", position: 2, enqueuedAt: "2026-12-06T00:05:00Z", enqueuer: "maintainer", atHead: true, ...fields });

describe("merge.via and merge.queue", () => {
  it("absent or direct leaves the profile, and the graph's definition, as they were; queue has its defaults", () => {
    const direct = parseMaintainProfile(set({ via: undefined }));
    expect(direct.maintain.merge).toEqual({ enabled: true, dryRun: false, blockLabels: ["do-not-merge"] });
    expect(parseMaintainProfile(set({ via: "direct" })).maintain).toEqual(direct.maintain);
    // Checked and unused without via: "queue", so a rollback is one line.
    expect(parseMaintainProfile(set({ via: "direct", queue: { maxQueued: 5 } })).maintain).toEqual(direct.maintain);
    expect(profile().maintain.merge).toMatchObject({ via: "queue", queue: { maxQueued: 3 } });
    expect(profile({ queue: { maxQueued: 1, firstLabel: "urgent" } }).maintain.merge?.queue).toEqual({ maxQueued: 1, firstLabel: "urgent" });
    const merged = (p: ReturnType<typeof profile>) => definitionFor(p).requirements.find((r) => r.id === "merged")!.statement;
    expect(merged(direct)).toContain("Pull request merge (docs/design-pr-maintain.md §14)");
    expect(merged(profile())).toContain("enqueue-pull-request");
    // Its own statements and the one edge Triage -> Merge (removal.test.ts) aside, the definition is the same.
    const rest = (p: ReturnType<typeof profile>) => { const d = definitionFor(p); return { ...d, requirements: [], edges: d.edges!.filter((e) => !(e.from === "triage" && e.to === "merge")) }; };
    expect(rest(profile())).toEqual(rest(direct));
  });

  it("refuses what it does not know", () => {
    for (const [merge, text] of [
      [{ via: "auto" }, "merge.via"],
      [{ queue: { maxQueued: 0 } }, "merge.queue.maxQueued"],
      [{ queue: { maxQueued: 1.5 } }, "merge.queue.maxQueued"],
      [{ queue: { maxQueued: "3" } }, "merge.queue.maxQueued"],
      [{ queue: { firstLabel: "" } }, "merge.queue.firstLabel"],
      [{ queue: { enqueuer: "bot" } }, "merge.queue.enqueuer is not a field"],
      [{ queue: 3 }, "merge.queue"],
      [{ via: "direct", queue: { maxQueued: -1 } }, "merge.queue.maxQueued"],
    ] as [Record<string, unknown>, string][]) expect(() => profile(merge)).toThrow(text);
  });
});

describe("where a pull request stands with the queue", () => {
  const of = (fields: Record<string, unknown>) => standing(queueItemOf(item(fields))!);

  it("a removal at the current head counts, whatever the reason and whoever added it", () => {
    for (const reason of ["failed_checks", "manual", "merge_conflict", "something_new"]) expect(of({ events: events("+1", `-2 ${reason}`) })).toMatchObject({ kind: "removed", times: 1, last: { reason } });
    expect(of({ events: events("+1", "-2 failed_checks", "+3", "-4 failed_checks") })).toMatchObject({ kind: "removed", times: 2 });
    expect(of({ events: events("+1", "-2") })).toMatchObject({ kind: "removed", last: { reason: null } });
    // The history's older part is missing: a removal seen is enough, none seen is not.
    expect(of({ complete: false, events: events("-2 manual") })).toMatchObject({ kind: "removed" });
    expect(of({ complete: false, events: [] })).toMatchObject({ kind: "unknown", why: expect.stringContaining("not read whole") });
  });

  it("an entry of an older head does not count, even when it was taken out after the push; with no time for the head everything counts", () => {
    expect(of({ events: events("+-9", "-1 manual") })).toEqual({ kind: "free", lastAddition: "E0" });
    expect(of({ events: events("+-9", "--5 failed_checks") })).toEqual({ kind: "free", lastAddition: "E0" });
    expect(of({ events: events("+-9", "--5 failed_checks", "+1", "-2 failed_checks") })).toMatchObject({ kind: "removed", times: 1 });
    expect(of({ headSince: null, events: events("+-9", "--5 failed_checks") })).toMatchObject({ kind: "removed" });
    expect(of({ events: events("+0", "-1 manual") })).toMatchObject({ kind: "removed" });
  });

  it("queued, no queue, never added, and an addition GitHub shows neither as an entry nor as removed", () => {
    expect(of({ queueEntry: entry(), events: events("+1") })).toMatchObject({ kind: "queued", entry: { position: 2, atHead: true } });
    expect(of({ mergeQueueEnabled: false })).toEqual({ kind: "no-queue" });
    expect(of({})).toEqual({ kind: "free", lastAddition: null });
    expect(of({ events: events("+1") })).toMatchObject({ kind: "unknown" });
    expect(queueItemOf({ number: 7 })).toBeUndefined();
    expect(queueItemOf(item({ events: [{ event: "renamed" }] }))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The loop

const sha = (n: number): string => String(n % 10).repeat(40);
const key = (n: number): string => `github:acme/widget#${n}@${sha(n).slice(0, 12)}`;
function ready(number: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number, title: `PR ${number}`, author: "dev", draft: false, labels: ["bug"], milestone: { number: 1, title: "1.0" }, headRef: `fix/${number}`, headSha: sha(number), headRepository: "dev/widget", crossRepository: true, baseRef: "main", baseSha: BASE,
    mergeable: "mergeable", mergeState: "clean", files: ["a.go"], fileTotal: 1, fileRenames: 0, ciState: "success", reviews: [{ user: "maintainer", state: "approved", commit: sha(number) }],
    checkSuites: [{ status: "completed", conclusion: "success" }], mergeQueueEnabled: true, queueEntry: null, ...fields,
  };
}
const listed = (id: string, items: unknown[]) => ({ id, ok: true, output: { github: { items, page: { complete: true } } } });
const round1 = (p: unknown, items: unknown[]): LoopCandidatesInput => ({ protocol: 1, profile: p, now: NOW, round: 1, results: [listed("pulls", items)] });
const round2 = (p: unknown, items: unknown[], history: unknown[] | string): LoopCandidatesInput => ({
  protocol: 1, profile: p, now: NOW, round: 2,
  results: [listed("pulls-again", items), typeof history === "string" ? { id: "queue-history", ok: false, error: history } : listed("queue-history", history)],
});
type Reply = { candidates: { key: string; exclusive?: string; group?: string }[]; skipped?: { key: string; reason: string }[] };
const past = (n: number, fields: Record<string, unknown> = {}) => item({ number: n, headSha: sha(n), ...fields });
const both = (p: unknown, items: Record<string, unknown>[], histories?: Record<string, unknown>[]): Reply => {
  const reply = loopCandidates(round2(p, items, histories ?? items.map((i) => past(i.number as number, i.queueEntry !== null ? { queueEntry: { ...(i.queueEntry as object), atHead: true } } : {}))));
  expect(validateLoopReply(reply, { maxReadsPerRound: 8, maxCandidates: 500 })).toBeTruthy();
  return reply as Reply;
};

describe("the loop's selection with merge.via: queue", () => {
  it("reads the queue history of the merge-ready and the queued pull requests beside the listing, those to add first", () => {
    const reply = loopCandidates(round1(set({ queue: { firstLabel: "Urgent" } }), [ready(1, { queueEntry: entry() }), ready(2), ready(3), ready(4, { labels: ["bug", "urgent"] }), ready(5, { reviews: [] })])) as { reads: { id: string; executor: string; input: Record<string, unknown> }[] };
    expect(reply.reads.map((r) => r.id)).toEqual(["pulls-again", "queue-history"]);
    expect(reply.reads[1]).toMatchObject({ executor: "graphloom.github/list-queue-history", input: { owner: "acme", repo: "widget", numbers: [4, 2, 3, 1] } });
    // Nothing queued and nothing to queue: no further round.
    expect(loopCandidates(round1(set(), [ready(5, { reviews: [] })]))).not.toHaveProperty("reads");
  });

  it("of more merge-ready pull requests than one read takes, each tick reads others, so none is starved", () => {
    const many = Array.from({ length: 60 }, (_, i) => ready(i + 1));
    const read = new Set<number>();
    for (let minute = 0; minute < 40; minute++) {
      const reply = loopCandidates({ ...round1(set(), many), now: new Date(Date.parse(NOW) + minute * 60_000).toISOString() }) as unknown as { reads: { id: string; input: { numbers: number[] } }[] };
      const { numbers } = reply.reads.find((r) => r.id === "queue-history")!.input;
      expect(numbers).toHaveLength(50);
      for (const n of numbers) read.add(n);
    }
    expect(read.size).toBe(60);
  });

  it("offers the first label's, then the lowest number, one start per tick and one run at a time; the subject names head and base", () => {
    const { candidates } = both(set({ queue: { firstLabel: "urgent" } }), [ready(3), ready(2), ready(4, { labels: ["bug", "urgent"] })]);
    expect(candidates).toEqual([4, 2, 3].map((n) => ({ key: `${key(n)}-queue-${BASE.slice(0, 12)}-live`, taskArgs: [`acme/widget#${n} at ${sha(n)}`], exclusive: "merge-queue", group: "merge-queue:acme/widget" })));
  });

  it("a dry run and merging switched off have a subject of their own, in no group", () => {
    for (const merge of [{ dryRun: true }, { enabled: false }]) expect(both(set(merge), [ready(2)]).candidates).toEqual([{ key: `${key(2)}-queue`, taskArgs: expect.any(Array) }]);
  });

  it("counts the entries of loop.author in that base's queue against maxQueued, and names them", () => {
    const mine = [1, 2, 3].map((n) => ready(n, { queueEntry: entry({ position: n, enqueuer: "Maintainer" }) }));
    const theirs = ready(6, { queueEntry: entry({ enqueuer: "someone" }) });
    const elsewhere = ready(7, { baseRef: "release", queueEntry: entry() });
    const full = both(set(), [...mine, theirs, elsewhere, ready(8)]);
    expect(full.candidates).toEqual([]);
    expect(full.skipped!.find((s) => s.key === key(8))!.reason).toBe("queue full: 3 of 3 (#1, #2, #3)");
    expect(both(set(), [...mine.slice(1), theirs, elsewhere, ready(8)]).candidates).toHaveLength(1);
    expect(both(set({ queue: { maxQueued: 1 } }), [mine[0]!, ready(8)]).candidates).toEqual([]);
  });

  it("a queued pull request is skipped for everything, with its place; an older head's entry and a lost approval are said", () => {
    const p = set({ reapproveAfterUpdate: true }, { update: { method: "merge", scope: "all" }, route: { enabled: true, reReview: { enabled: true }, advance: { enabled: true } } });
    const queued = { queueEntry: entry() };
    const items = [
      ready(1, queued),
      ready(2, { ...queued, mergeState: "behind" }),
      ready(3, { ...queued, mergeable: "conflicting", mergeState: "dirty" }),
      ready(4, { ...queued, labels: [], milestone: null }),
      ready(5, { ...queued, reviews: [{ user: "maintainer", state: "dismissed", commit: sha(5) }] }),
      ready(6, { ...queued, reviews: [], checkSuites: [{ status: "completed", conclusion: "action_required" }] }),
    ];
    const reply = both(p, items, [past(1, { queueEntry: entry({ atHead: false }) }), ...[2, 3, 4, 5, 6].map((n) => past(n, { queueEntry: entry() }))]);
    expect(reply.candidates).toEqual([]);
    const reason = (n: number) => reply.skipped!.find((s) => s.key === key(n))!.reason;
    expect(reason(2)).toBe("in the merge queue: position 2, awaiting_checks, since 2026-12-06T00:05:00Z, added by maintainer");
    expect(reason(1)).toContain("made for an older head: GitHub will merge the queued head, without the newer commits");
    expect(reason(5)).toContain("its current head is not approved");
    for (const n of [3, 4, 6]) expect(reason(n)).toContain("in the merge queue");
  });

  it("offers one whose checks failed in the queue at this head under a subject of that removal: the first while there is room, a second one always", () => {
    const stamp = (minute: number) => ((Date.parse("2026-12-06T00:00:00Z") / 1000) + minute * 60).toString(36);
    const base = BASE.slice(0, 12);
    const once = [past(2, { events: events("+1", "-2 failed_checks") })];
    const twice = [past(2, { events: events("+1", "-2 failed_checks", "+3", "-4 failed_checks") })];
    const group = { group: "merge-queue:acme/widget" };
    expect(both(set(), [ready(2)], once).candidates).toEqual([{ key: `${key(2)}-queue-r${stamp(2)}-${base}-live`, taskArgs: [`acme/widget#2 at ${sha(2)}`], exclusive: "merge-queue", ...group }]);
    expect(both(set(), [ready(2)], twice).candidates).toEqual([{ key: `${key(2)}-queue-r${stamp(4)}-${base}-live`, taskArgs: expect.any(Array), ...group }]);
    // Waiting on its author: one more look per removal, not one per base.
    expect(both(set(), [ready(2, { labels: ["bug", "gl:awaiting-author"] })], once).candidates[0]!.key).toBe(`${key(2)}-queue-r${stamp(2)}-live`);
    expect(both(set({ dryRun: true }), [ready(2)], once).candidates).toEqual([{ key: `${key(2)}-queue-r${stamp(2)}`, taskArgs: expect.any(Array) }]);
    const mine = [4, 5, 6].map((n) => ready(n, { queueEntry: entry() }));
    const queuedPast = mine.map((i) => past(i.number as number, { queueEntry: entry() }));
    expect(both(set(), [...mine, ready(2)], [...queuedPast, ...once])).toMatchObject({ candidates: [], skipped: expect.arrayContaining([{ key: key(2), reason: expect.stringContaining("queue full") }]) });
    expect(both(set(), [...mine, ready(2)], [...queuedPast, ...twice]).candidates).toHaveLength(1);
    // Merging switched off judges nothing.
    expect(both(set({ enabled: false }), [ready(2)], once).candidates).toEqual([]);
  });

  it("never offers one removed at this head for another reason, one with an unread or incomplete history, a blocked one, or one whose base has no queue", () => {
    const why = (fields: Record<string, unknown>, history: Record<string, unknown>[] | string): string => {
      const reply = loopCandidates(round2(set(), [ready(2, fields)], history)) as Reply;
      expect(reply.candidates).toEqual([]);
      return reply.skipped!.find((s) => s.key === key(2))!.reason;
    };
    expect(why({}, [past(2, { events: events("+1", "-2 merge_conflict") })])).toBe("removed from the merge queue at this head (merge_conflict, by github-merge-queue, 2026-12-06T00:02:00.000Z): not added again; push a new head, or add it by hand");
    expect(why({}, [past(2, { events: events("+1", "-2 failed_checks", "+3", "-4 manual") })])).toContain("2 times, last (manual");
    expect(why({}, [past(2, { events: events("+1", "-2 something_new") })])).toContain("(something_new, by github-merge-queue");
    expect(why({}, [past(2, { complete: false })])).toContain("not read whole");
    expect(why({}, [past(2, { complete: false, events: events("+1", "-2 failed_checks") })])).toContain("not read whole");
    expect(why({}, [past(2, { events: events("+1", "-2 failed_checks", "+3") })])).toContain("neither as an entry nor as removed");
    expect(why({}, "GitHub returned 502")).toContain("could not be read (GitHub returned 502)");
    expect(why({}, [])).toContain("not read this tick");
    expect(why({}, [past(2, { headSha: "c".repeat(40) })])).toContain("not read this tick");
    expect(why({ labels: ["bug", "Do-Not-Merge"] }, [past(2)])).toContain("carries do-not-merge");
    expect(why({ mergeQueueEnabled: false }, [past(2)])).toContain("main has no merge queue");
  });

  it("work other than merging is as before, with its subjects", () => {
    const others = [ready(1, { reviews: [], labels: [] }), ready(2, { mergeState: "behind" }), ready(3, { mergeable: "conflicting", mergeState: "dirty" })];
    expect((loopCandidates(round1(set(), others)) as Reply).candidates).toEqual((loopCandidates(round1(set({ via: undefined }), others)) as Reply).candidates);
  });

  it("without merge.via a base with a queue changes nothing: one round, the direct merge's subjects, no word of the queue", () => {
    const items = [ready(1, { queueEntry: entry() }), ready(2), ready(3, { mergeState: "behind" })];
    const bare = items.map(({ mergeQueueEnabled: _a, queueEntry: _b, ...rest }) => rest);
    const direct = set({ via: undefined });
    const reply = loopCandidates(round1(direct, items)) as Reply;
    expect(reply).toEqual(loopCandidates(round1(direct, bare)));
    expect(reply.candidates.map((c) => c.key)).toEqual([`${key(3)}-${BASE.slice(0, 12)}`, `${key(1)}-merge-live`, `${key(2)}-merge-live`]);
  });

  it("the author loop skips a queued pull request too", () => {
    const author = profileSet({ loop: { author: "dev" }, merge: { via: "queue" } });
    const behind = { crossRepository: false, mergeState: "behind" };
    const reply = loopCandidates(round1(author, [ready(1, { ...behind, queueEntry: entry() }), ready(2, behind)])) as Reply;
    expect(reply.candidates.map((c) => c.key)).toEqual([key(2)]);
    expect(reply.skipped).toEqual([{ key: key(1), reason: expect.stringContaining("in the merge queue: position 2") }]);
  });
});

// ---------------------------------------------------------------------------
// The run

const pull = (fields: Partial<PullSnapshot> = {}): PullSnapshot => ({
  number: 7, title: "fix(widget): x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD, headRepository: "acme/widget", baseRef: "main", baseRepository: "acme/widget",
  author: "contributor", labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "clean", closes: [], ...fields,
});
let seq = 0;
function job(name: string, stageId: string, github: Record<string, unknown> | undefined, failure?: string): EvidenceRecord[] {
  const operationId = `op-${++seq}`;
  const producer = { operationId, stageId, purpose: "diagnostic", readOnly: true, kind: "command", executorId: `graphloom.github/${name}` };
  return [
    ...(github !== undefined ? [{ ref: `ev-${seq}-a`, kind: "other" as const, payload: { github, producer } }] : []),
    ...(failure !== undefined ? [{ ref: `ev-${seq}-f`, kind: "other" as const, payload: { producer, executorFailure: { operationId, stageId, attempt: 1, status: "failed", summary: failure } } }] : []),
  ];
}
const now = (fields: Record<string, unknown> = {}) => job("get-pull", "merge", { item: { state: "open", draft: false, merged: false, head: { sha: HEAD }, mergeableState: "clean", labels: ["bug", "gl:review-passed"], ...fields } });
const reviews = (state = "APPROVED", commitId = HEAD, complete = true) => job("list-pull-reviews", "merge", { items: [{ user: "maintainer", state, commitId }], page: { complete } });
const suites = job("list-check-suites", "merge", { items: [{ status: "completed", conclusion: "success" }], page: { complete: true } });
const labels = job("list-labels", "describe", { items: [{ name: "bug" }, { name: "gl:review-passed" }], page: { complete: true } });
const history = (fields: Record<string, unknown> = {}, entries: Record<string, unknown>[] = [], stage = "merge", complete = true) => job("list-queue-history", stage, { items: [item(fields)], queue: { base: "main", enabled: true, entries, total: entries.length, complete }, page: { complete: true } });
const enqueued = (outcome: string, more: Record<string, unknown> = {}) => job("enqueue-pull-request", "merge", { outcome, ...more });

describe("Merge with merge.via: queue", () => {
  const step = (ev: EvidenceRecord[], merge: Record<string, unknown> = {}, granted = true) => merging(ev, pull(), profile(merge), undefined, granted);
  const start = [...labels, ...now(), ...reviews(), ...suites];

  it("judges the pull request again, counts the queue again, reads the reviews last, then queues the judged head and history, and ends without waiting", () => {
    expect(step([])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/get-pull" } });
    expect(step(start)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-queue-history", input: { numbers: [7], base: "main" } } });
    const judged = [...start, ...history({ events: events("+-9", "--5 manual") })];
    expect(step(judged)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-reviews" } });
    const last = [...judged, ...reviews()];
    expect(step(last)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/enqueue-pull-request", effect: "write", input: { owner: "acme", repo: "widget", number: 7, expectedHead: HEAD, lastAddition: "E0" } } });
    const done = [...last, ...enqueued("enqueued", { entry: entry({ atHead: undefined }) })];
    expect(step(done)).toMatchObject({ kind: "done", outcome: "queued", reason: expect.stringContaining("position 2, awaiting_checks") });
    // The validator does not see the grant.
    expect(step(done, {}, false)).toMatchObject({ kind: "done", outcome: "queued" });
  });

  it("an approval withdrawn, dismissed, moved past or not read whole at the last read queues nothing", () => {
    for (const again of [reviews("DISMISSED"), reviews("CHANGES_REQUESTED"), reviews("APPROVED", BASE), reviews("APPROVED", HEAD, false)]) {
      expect(step([...start, ...history(), ...again])).toMatchObject({ kind: "done", outcome: "merge-waiting" });
    }
  });

  it("each finding of the queue ends the run with its reason, never in a direct merge", () => {
    const ends = (h: EvidenceRecord[], text: string, outcome = "merge-waiting") => expect(step([...start, ...h, ...reviews()])).toMatchObject({ kind: "done", outcome, reason: expect.stringContaining(text) });
    ends(history({ mergeQueueEnabled: false }), "main has no merge queue; it is not merged directly instead");
    ends(history({ events: events("+1", "-2 failed_checks") }), "removed from the merge queue at this head");
    ends(history({ complete: false }), "not read whole");
    ends(history({}, [1, 2, 3].map((number) => ({ number, enqueuer: "maintainer" }))), "queue full: 3 of 3 (#1, #2, #3)");
    ends(history({}, [], "merge", false), "not all read");
    ends(history({ queueEntry: entry() }), "already in the merge queue (position 2", "queued");
    ends(history({ queueEntry: entry({ atHead: false }) }), "older head");
    ends(history({ headSha: BASE }), "nothing was queued", "superseded");
    ends(history({ baseRef: "release" }), "its base branch is release now");
    ends(job("list-queue-history", "merge", undefined, "502"), "could not be read");
    expect(step([...start, ...history({}, [{ number: 1, enqueuer: "someone" }, { number: 2, enqueuer: "maintainer" }])])).toMatchObject({ kind: "job" });
  });

  it("the review-passed label is written before the queue is counted and the reviews are read for the last time; from gl:awaiting-author it is one guarded move", () => {
    const bare = [...labels, ...now({ labels: ["bug"] }), ...reviews(), ...suites, ...history()];
    expect(step(bare)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/add-labels", input: { labels: ["gl:review-passed"] } } });
    const labelled = [...bare, ...job("add-labels", "merge", { outcome: "updated" })];
    expect(step(labelled)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-queue-history" } });
    expect(step([...labelled, ...history()])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-reviews" } });
    expect(step([...labelled, ...history(), ...reviews()])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/enqueue-pull-request" } });
    const awaiting = [...labels, ...now({ labels: ["bug", "gl:awaiting-author"] }), ...reviews(), ...suites, ...history()];
    expect(step(awaiting)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label", input: { from: "gl:awaiting-author", to: "gl:review-passed", expectedHead: HEAD } } });
  });

  it("a dry run, merging switched off and a missing grant write nothing, not even the label", () => {
    const bare = [...labels, ...now({ labels: ["bug"] }), ...reviews(), ...suites];
    expect(step(bare, { enabled: false })).toMatchObject({ kind: "done", outcome: "merge-ready" });
    expect(step([...bare, ...history()], {}, false)).toMatchObject({ kind: "done", outcome: "merge-ready", reason: expect.stringContaining("github.mergeTokenEnv") });
    expect(step([...bare, ...history(), ...reviews()], { dryRun: true })).toMatchObject({ kind: "done", outcome: "queue-dry-run", reason: expect.stringContaining("would queue") });
  });

  it("reports the executor's other outcomes", () => {
    const last = [...start, ...history(), ...reviews()];
    const ends = (outcome: string, more: Record<string, unknown>, want: Record<string, unknown>) => expect(step([...last, ...enqueued(outcome, more)])).toMatchObject({ kind: "done", ...want });
    ends("enqueued", { entry: null }, { outcome: "queued", reason: expect.stringContaining("taken it out again") });
    ends("enqueued", { entry: entry({ enqueuer: "graphloom-bot" }) }, { outcome: "queued", reason: expect.stringContaining("not loop.author maintainer: merge.queue.maxQueued does not count it") });
    ends("reconciled", { merged: false, entry: entry({ enqueuer: "someone" }) }, { outcome: "queued", reason: expect.not.stringContaining("not loop.author") });
    ends("reconciled", { merged: true }, { outcome: "merged" });
    ends("superseded", {}, { outcome: "superseded" });
    ends("stale-entry", { entry: entry({ atHead: false }) }, { outcome: "merge-waiting" });
    ends("no-queue", {}, { outcome: "merge-waiting" });
    ends("refused", { error: "FORBIDDEN", permission: true }, { outcome: "merge-waiting", reason: expect.stringContaining("may lack the permission") });
    expect(step([...last, ...job("enqueue-pull-request", "merge", { outcome: "ambiguous" }, "unknown")])).toMatchObject({ kind: "failed" });
  });

  it("after an attempt of unknown outcome that the operator resumed, everything is read again", () => {
    const failed = job("enqueue-pull-request", "merge", { outcome: "ambiguous" }, "unknown");
    const before = [...start, ...history(), ...reviews(), ...failed];
    const stale = (r: EvidenceRecord): boolean => before.includes(r);
    const again = (ev: EvidenceRecord[]) => merging(ev, pull(), profile(), stale, true);
    expect(again(before)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/get-pull" } });
    const fresh = [...before, ...now(), ...reviews(), ...job("list-check-suites", "merge", { items: [{ status: "completed", conclusion: "success" }] }), ...history({ events: events("+1", "-2 failed_checks") })];
    expect(again(fresh)).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining("removed from the merge queue") });
    // The validator sees neither the resume nor the grant: it knows the resumed attempt by the reads after it, also when the grant is gone.
    expect(merging(fresh, pull(), profile())).toEqual(again(fresh));
    const ungranted = [...before, ...now(), ...reviews(), ...job("list-check-suites", "merge", { items: [{ status: "completed", conclusion: "success" }] }), ...history()];
    expect(merging(ungranted, pull(), profile(), stale, false)).toMatchObject({ kind: "done", outcome: "merge-ready" });
    expect(merging(ungranted, pull(), profile())).toMatchObject({ kind: "done", outcome: "merge-ready" });
    // The second attempt is judged on the reads made for it.
    const second = [...ungranted, ...reviews(), ...enqueued("enqueued", { entry: entry() })];
    expect(again([...ungranted, ...reviews()])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/enqueue-pull-request" } });
    expect(merging(second, pull(), profile())).toMatchObject({ kind: "done", outcome: "queued" });
    // Not resumed: the unknown attempt stays a failure.
    expect(merging(before, pull(), profile(), undefined, true)).toMatchObject({ kind: "failed" });
  });
});

describe("the branch is left alone while queued", () => {
  const p = parseMaintainProfile(set({}, { update: { method: "merge", scope: "all" } }));

  it("Describe reads the queue before anything else and ends there for a queued pull request; an unreadable queue is recorded", () => {
    expect(describing([], pull(), p)).toMatchObject({ kind: "job", job: { stageId: "describe", executorId: "graphloom.github/list-queue-history" } });
    expect(describing(history({ queueEntry: entry() }, [], "describe"), pull(), p)).toMatchObject({ kind: "done", route: "queued", queuedHere: true, reason: expect.stringContaining("position 2") });
    expect(describing(history({ queueEntry: entry({ atHead: false }) }, [], "describe"), pull(), p)).toMatchObject({ route: "queued", queuedHere: false });
    expect(describing(history({}, [], "describe"), pull(), p)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-labels" } });
    expect(describing(job("list-queue-history", "describe", undefined, "502"), pull(), p)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-labels" } });
    expect(describing([], pull(), parseMaintainProfile(set({ via: undefined })))).toMatchObject({ job: { executorId: "graphloom.github/list-labels" } });
  });

  it("Update reads the queue right before each attempt, and updates nothing when it is queued or the queue cannot be read", () => {
    const behind = pull({ mergeableState: "behind" });
    const next = (ev: EvidenceRecord[], profileOf = p) => updating(ev, behind, profileOf, undefined, true);
    const isRead = { kind: "job", job: { stageId: "update", executorId: "graphloom.github/list-queue-history" } };
    const isUpdate = { kind: "job", job: { executorId: "graphloom.github/update-pull-branch" } };
    expect(next([])).toMatchObject(isRead);
    const free = history({}, [], "update");
    expect(next(free)).toMatchObject(isUpdate);
    const failed = job("update-pull-branch", "update", { outcome: "ambiguous" }, "unknown");
    expect(next([...free, ...failed])).toMatchObject(isRead);
    expect(next([...free, ...failed, ...history({}, [], "update")])).toMatchObject(isUpdate);
    const queued = history({ queueEntry: entry() }, [], "update");
    for (const ev of [queued, [...free, ...failed, ...queued]]) {
      expect(next(ev)).toMatchObject({ kind: "done", outcome: "queued" });
      expect(updating(ev, behind, p)).toMatchObject({ kind: "done", outcome: "queued" });
    }
    expect(next(job("list-queue-history", "update", undefined, "502"))).toMatchObject({ kind: "failed", unread: true });
    expect(next([...free, ...job("update-pull-branch", "update", { outcome: "updated", newHead: BASE })])).toMatchObject({ kind: "done", outcome: "updated" });
    expect(next([], parseMaintainProfile(set({ via: undefined })))).toMatchObject(isUpdate);
  });
});
