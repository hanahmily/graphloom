// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { ciState, parseMaintainProfile, routeHoldMarker, routing } from "../src/index.js";
import { CLASSIFY_CONTRACT } from "../src/classify.js";
import type { PullSnapshot } from "../src/evidence.js";
import { profileSet } from "./fixture.js";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const config = (route: Record<string, unknown>) => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "maintainer" }, routing: { feature: ["enhancement"], fix: ["bug"] }, route }));
const live = config({ enabled: true });
const dry = config({ enabled: true, dryRun: true });

function pull(fields: Partial<PullSnapshot> = {}): PullSnapshot {
  return {
    number: 7, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD, headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget",
    author: "contributor", labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "blocked", closes: [], ...fields,
  };
}

let seq = 0;
function job(executorId: string, github: Record<string, unknown> | undefined, failure?: string): EvidenceRecord[] {
  const operationId = `op-${++seq}`;
  const producer = { operationId, stageId: "route", purpose: "diagnostic", readOnly: true, kind: "command", executorId };
  const out: EvidenceRecord[] = [];
  if (github !== undefined) out.push({ ref: `ev-${seq}-a`, kind: "other", payload: { github, producer } });
  if (failure !== undefined) out.push({ ref: `ev-${seq}-f`, kind: "other", payload: { producer, executorFailure: { operationId, stageId: "route", attempt: 1, status: "failed", summary: failure } } });
  return out;
}
const fresh = (item: Record<string, unknown> = {}) => job("graphloom.github/get-pull", { item: { state: "open", draft: false, merged: false, head: { sha: HEAD }, labels: ["bug"], ...item } });
const suites = (...items: Array<{ status: string; conclusion: string | null }>) => job("graphloom.github/list-check-suites", { items, page: { complete: true } });
const statuses = (state: string, totalCount: number) => job("graphloom.github/list-commit-statuses", { state, totalCount, items: [], complete: true });
const green = [...suites({ status: "completed", conclusion: "success" }), ...statuses("success", 1)];
const comments = (...bodies: string[]) => job("graphloom.github/list-issue-comments", { items: bodies.map((body) => ({ body })), page: { complete: true } });
const moved = (github: Record<string, unknown>) => job("graphloom.github/transition-stage-label", github);

describe("CI state", () => {
  const ok = { status: "completed", conclusion: "success" };
  const table: Array<[string, Parameters<typeof ciState>, string]> = [
    ["suites unreadable", [undefined, { state: "success", totalCount: 1 }], "pending"],
    ["statuses unreadable", [[ok], undefined], "pending"],
    ["no checks at all", [[], { state: "pending", totalCount: 0 }], "pending"],
    ["green suites, no statuses", [[ok, { status: "completed", conclusion: "skipped" }], { state: "pending", totalCount: 0 }], "green"],
    ["green suites and statuses", [[ok], { state: "success", totalCount: 2 }], "green"],
    ["a suite still running", [[ok, { status: "in_progress", conclusion: null }], { state: "success", totalCount: 1 }], "pending"],
    ["a suite awaiting approval", [[ok, { status: "completed", conclusion: "action_required" }], { state: "success", totalCount: 1 }], "pending"],
    ["a failed suite", [[ok, { status: "completed", conclusion: "failure" }], { state: "success", totalCount: 1 }], "red"],
    ["a cancelled suite", [[{ status: "completed", conclusion: "cancelled" }], { state: "pending", totalCount: 0 }], "red"],
    ["a failing status", [[ok], { state: "failure", totalCount: 1 }], "red"],
    ["a pending status", [[ok], { state: "pending", totalCount: 1 }], "pending"],
    ["statuses not all read", [[ok], { state: "success", totalCount: 1, complete: false }], "pending"],
    ["a red suite beats a pending one", [[{ status: "in_progress", conclusion: null }, { status: "completed", conclusion: "failure" }], { state: "pending", totalCount: 0 }], "red"],
  ];
  it.each(table)("%s is %s", (_name, args, expected) => {
    expect(ciState(...args).state).toBe(expected);
  });
});

describe("Route's reads", () => {
  it("reads the pull request, then the head's check suites and commit statuses", () => {
    expect(routing([], pull(), live, false)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/get-pull", stageId: "route", effect: "read" } });
    expect(routing(fresh(), pull(), live, false)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-check-suites", input: { sha: HEAD } } });
    expect(routing([...fresh(), ...suites({ status: "completed", conclusion: "success" })], pull(), live, false)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-commit-statuses" } });
  });

  it("a documents-only pull request is not routed and nothing is written: no label, no CI read", () => {
    const step = routing(fresh(), pull(), live, true);
    expect(step).toMatchObject({ kind: "done", outcome: "route-waiting", reason: expect.stringContaining("documents only") });
    expect(step).toMatchObject({ reason: expect.stringContaining("no label is applied") });
  });
});

describe("Route's decisions", () => {
  const waits = (ev: EvidenceRecord[], text: string, p = pull(), docs = false) => expect(routing(ev, p, live, docs)).toMatchObject({ kind: "done", outcome: "route-waiting", reason: expect.stringContaining(text) });

  it("waits, writing nothing, while anything is unsettled or unknown", () => {
    waits([...fresh({ draft: true })], "is a draft");
    waits([...fresh({ labels: ["gl:intake-review"] })], "already carries gl:intake-review");
    waits([...fresh({ labels: ["gl:review-passed"] })], "already carries gl:review-passed");
    waits([...fresh({ labels: ["gl:code-review", "gl:awaiting-author"] })], "more than one stage label");
    waits([...fresh({ labels: ["area/server"] })], "no kind label");
    waits([...fresh(), ...suites({ status: "in_progress", conclusion: null }), ...statuses("pending", 0)], "not settled");
    waits([...fresh(), ...job("graphloom.github/list-check-suites", undefined, "502"), ...statuses("success", 1)], "could not be read");
    waits([...fresh(), ...suites(), ...statuses("pending", 0)], "no check suite and no commit status");
  });

  it("a pull request that moved or closed is superseded, never routed", () => {
    for (const item of [{ state: "closed" }, { head: { sha: OLD } }]) expect(routing(fresh(item), pull(), live, false)).toMatchObject({ kind: "done", outcome: "superseded" });
  });

  it.each([
    ["a fix with green CI goes to review", ["bug"], "gl:code-review"],
    ["a feature with green CI goes to intake review", ["enhancement"], "gl:intake-review"],
    ["a pull request with both kind labels is a feature", ["bug", "enhancement"], "gl:intake-review"],
  ])("%s", (_name, labels, to) => {
    const step = routing([...fresh({ labels }), ...green], pull({ labels }), live, false);
    expect(step).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label", input: { from: "", to, expectedHead: HEAD, idempotencyKey: `route-${"a".repeat(12)}-${to.slice(3)}` } } });
    expect(routing([...fresh({ labels }), ...green, ...moved({ outcome: "updated" })], pull({ labels }), live, false)).toMatchObject({ kind: "done", outcome: "routed", reason: expect.stringContaining(to) });
  });

  it("red CI goes to awaiting-author and leaves one comment for this head, once", () => {
    const red = [...fresh(), ...suites({ status: "completed", conclusion: "failure" }), ...statuses("success", 1)];
    expect(routing(red, pull(), live, false)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label", input: { from: "", to: "gl:awaiting-author" } } });
    const after = [...red, ...moved({ outcome: "updated" })];
    expect(routing(after, pull(), live, false)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-issue-comments" } });
    const post = routing([...after, ...comments("hi")], pull(), live, false) as unknown as { job: { executorId: string; input: { body: string } } };
    expect(post.job.executorId).toBe("graphloom.github/create-issue-comment");
    expect(post.job.input.body).toContain(routeHoldMarker(HEAD, "ci-red"));
    expect(post.job.input.body).toContain("CI is red");
    expect(routing([...after, ...comments(`x\n${routeHoldMarker(HEAD, "ci-red")}`)], pull(), live, false)).toMatchObject({ kind: "done", outcome: "routed" });
    expect(routing([...after, ...comments("hi"), ...job("graphloom.github/create-issue-comment", { outcome: "created" })], pull(), live, false)).toMatchObject({ kind: "done", outcome: "routed" });
  });

  it("red CI on a head behind its base, as Route's own read says or else Inspect's, asks nothing of the author; a green one is routed (#579)", () => {
    const red = [...suites({ status: "completed", conclusion: "failure" }), ...statuses("success", 1)];
    const old = "the failure may come from the old base";
    waits([...fresh({ mergeableState: "behind" }), ...red], old);
    waits([...fresh({ mergeableState: "unknown" }), ...red], old, pull({ mergeableState: "behind" }));
    waits([...fresh({ mergeableState: "behind", labels: ["bug", "gl:awaiting-author"] }), ...comments(routeHoldMarker(OLD, "ci-red")), ...red], old, pull({ labels: ["bug", "gl:awaiting-author"] }));
    // Brought up to date since Inspect read it: the failure is this head's on the current base.
    expect(routing([...fresh({ mergeableState: "blocked" }), ...red], pull({ mergeableState: "behind" }), live, false)).toMatchObject({ kind: "job", job: { input: { to: "gl:awaiting-author" } } });
    expect(routing([...fresh({ mergeableState: "behind" }), ...green], pull({ mergeableState: "behind" }), live, false)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label", input: { to: "gl:code-review", expectedHead: HEAD } } });
  });

  it("a pull request waiting on its author is routed again only after routing's own hold, and only when the head changed or CI is green", () => {
    const waiting = [...fresh({ labels: ["bug", "gl:awaiting-author"] })];
    expect(routing(waiting, pull({ labels: ["bug", "gl:awaiting-author"] }), live, false)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-issue-comments" } });
    const p = pull({ labels: ["bug", "gl:awaiting-author"] });
    waits([...waiting, ...comments("a review's open items")], "re-review request", p);
    // Held for this very head and still red: left alone.
    const red = [...suites({ status: "completed", conclusion: "failure" }), ...statuses("success", 1)];
    waits([...waiting, ...comments(routeHoldMarker(HEAD, "ci-red")), ...red], "waits for its author on this head's red CI", p);
    // Held for an older head, still red: keeps the label, comments for the new head.
    const stillRed = routing([...waiting, ...comments(routeHoldMarker(OLD, "ci-red")), ...red], p, live, false);
    expect(stillRed).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/create-issue-comment" } });
    expect((stillRed as unknown as { job: { input: { body: string } } }).job.input.body).toContain(routeHoldMarker(HEAD, "ci-red"));
    // Held for this head, now green: from awaiting-author to the review stage.
    expect(routing([...waiting, ...comments(routeHoldMarker(HEAD, "ci-red")), ...green], p, live, false)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label", input: { from: "gl:awaiting-author", to: "gl:code-review" } } });
  });

  it("ends by the transition's outcome: stale and moved are recorded, a failure fails", () => {
    const base = [...fresh(), ...green];
    expect(routing([...base, ...moved({ outcome: "reconciled" })], pull(), live, false)).toMatchObject({ kind: "done", outcome: "routed" });
    expect(routing([...base, ...moved({ outcome: "stale" })], pull(), live, false)).toMatchObject({ kind: "done", outcome: "superseded" });
    expect(routing([...base, ...moved({ outcome: "moved", stageLabels: ["gl:needs-maintainer"] })], pull(), live, false)).toMatchObject({ kind: "done", outcome: "route-moved", reason: expect.stringContaining("gl:needs-maintainer") });
    expect(routing([...base, ...moved({ outcome: "ambiguous" })], pull(), live, false)).toMatchObject({ kind: "failed" });
    expect(routing([...base, ...job("graphloom.github/transition-stage-label", undefined, "403")], pull(), live, false)).toMatchObject({ kind: "failed" });
  });

  it("route.dryRun decides and records what it would do, writing nothing", () => {
    expect(routing([...fresh(), ...green], pull(), dry, false)).toMatchObject({ kind: "done", outcome: "route-dry-run", reason: expect.stringContaining("would move pull request #7") });
    expect(routing([...fresh(), ...green], pull(), dry, false)).toMatchObject({ reason: expect.stringContaining("to gl:code-review") });
    // A documents-only pull request is never routed, dry run or not.
    expect(routing(fresh(), pull(), dry, true)).toMatchObject({ outcome: "route-waiting" });
  });
});

describe("route.intakeFirst: every pull request gets an intake review first (docs/design-pr-maintain.md §17.1)", () => {
  const intake = config({ enabled: true, intakeFirst: true });
  it("sends a fix to gl:intake-review with green CI, and a feature as before; off, a fix still goes to code review", () => {
    expect(routing([...fresh(), ...green], pull(), intake, false)).toMatchObject({ kind: "job", job: { input: { from: "", to: "gl:intake-review", idempotencyKey: `route-${HEAD.slice(0, 12)}-intake-review` } } });
    expect(routing([...fresh({ labels: ["enhancement"] }), ...green], pull({ labels: ["enhancement"] }), intake, false)).toMatchObject({ kind: "job", job: { input: { to: "gl:intake-review" } } });
    expect(routing([...fresh(), ...green], pull(), live, false)).toMatchObject({ kind: "job", job: { input: { to: "gl:code-review" } } });
  });
  it("red CI still goes to the author and pending CI waits, whatever the kind", () => {
    expect(routing([...fresh(), ...suites({ status: "completed", conclusion: "failure" }), ...statuses("success", 0)], pull(), intake, false)).toMatchObject({ kind: "job", job: { input: { to: "gl:awaiting-author" } } });
    expect(routing([...fresh(), ...suites({ status: "in_progress", conclusion: null }), ...statuses("pending", 0)], pull(), intake, false)).toMatchObject({ kind: "done", outcome: "route-waiting" });
  });
  it("two stage labels stay ambiguous: nothing is moved", () => {
    expect(routing([...fresh({ labels: ["bug", "gl:intake-review", "gl:code-review"] })], pull(), intake, false)).toMatchObject({ kind: "done", outcome: "route-waiting", reason: expect.stringContaining("more than one stage label") });
  });
  it("the profile reads intakeFirst, advance and the intake cap; each defaults off", () => {
    expect(config({ enabled: true }).maintain.route).toMatchObject({ enabled: true });
    expect(config({ enabled: true }).maintain.route?.intakeFirst).toBeUndefined();
    expect(config({ enabled: true, advance: { enabled: true, dryRun: true } }).maintain.route?.advance).toEqual({ enabled: true, dryRun: true });
    expect(config({ enabled: true, advance: {} }).maintain.route?.advance).toEqual({ enabled: false, dryRun: false });
    expect(() => config({ enabled: true, advance: { enabled: "yes" } })).toThrow(/route.advance.enabled must be true or false/);
    expect(() => config({ enabled: true, intakeFirst: "yes" })).toThrow(/route.intakeFirst must be true or false/);
    expect(parseMaintainProfile(profileSet({ holds: "label", loop: { author: "maintainer" }, route: { reReview: { enabled: true, maxIntakeReviews: 2 } } })).maintain.route?.reReview?.maxIntakeReviews).toBe(2);
    expect(() => parseMaintainProfile(profileSet({ holds: "label", loop: { author: "maintainer" }, route: { reReview: { maxIntakeReviews: 0 } } }))).toThrow(/maxIntakeReviews must be a whole number from 1 to 20/);
  });
});

describe("route.unknownKind (§15.7)", () => {
  const withMode = (unknownKind?: string, extra: Record<string, unknown> = {}) => config({ enabled: true, ...(unknownKind !== undefined ? { unknownKind } : {}), ...extra });
  const unlabelled = (extra: Record<string, unknown> = {}) => fresh({ labels: [], ...extra });
  const lean = (label: string | null, confidence: string, status = "completed"): EvidenceRecord[] => {
    const operationId = `op-${++seq}`;
    const producer = { operationId, stageId: "describe", purpose: "diagnostic", readOnly: true, kind: "agent", executorId: "graphloom.coding-agent/run" };
    return [{ ref: `ev-${seq}-a`, kind: "other", resultSchema: CLASSIFY_CONTRACT, payload: { codingAgent: { status, output: { label, confidence, reason: "it reads like one" } }, producer } } as EvidenceRecord];
  };
  const route = (p: ReturnType<typeof withMode>, ev: EvidenceRecord[]) => routing([...unlabelled(), ...green, ...ev], pull({ labels: [] }), p, false);

  it("wait (the default, and when unset) is today's behaviour: no kind label, no route", () => {
    for (const mode of [undefined, "wait"]) {
      expect(route(withMode(mode), lean("bug", "medium"))).toMatchObject({ kind: "done", outcome: "route-waiting", reason: expect.stringContaining("carries no kind label yet") });
    }
  });

  it("lean routes on the recorded lean: a bug as a fix, an enhancement as a feature, saying so", () => {
    expect(route(withMode("lean"), lean("bug", "medium"))).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label", input: { to: "gl:code-review" } } });
    expect(route(withMode("lean", { intakeFirst: true }), lean("bug", "medium"))).toMatchObject({ kind: "job", job: { input: { to: "gl:intake-review" } } });
    expect(route(withMode("lean"), lean("enhancement", "low"))).toMatchObject({ kind: "job", job: { input: { to: "gl:intake-review" } } });
    const dryRun = routing([...unlabelled(), ...green, ...lean("bug", "medium")], pull({ labels: [] }), config({ enabled: true, dryRun: true, unknownKind: "lean" }), false);
    expect(dryRun).toMatchObject({ kind: "done", outcome: "route-dry-run", reason: expect.stringContaining("kind not labelled: classifier leaned bug at medium confidence; routed as a fix") });
  });

  it("lean with no recorded lean (no classifier run, a failed one, or none named) falls back to a feature, intake first", () => {
    for (const ev of [[], lean(null, "low"), lean("bug", "medium", "failed")]) {
      expect(route(withMode("lean"), ev)).toMatchObject({ kind: "job", job: { input: { to: "gl:intake-review" } } });
    }
    const dryRun = routing([...unlabelled(), ...green], pull({ labels: [] }), config({ enabled: true, dryRun: true, unknownKind: "lean" }), false);
    expect(dryRun).toMatchObject({ reason: expect.stringContaining("no classifier lean recorded; routed as a feature") });
  });

  it("feature always routes as a feature, whatever the lean, and a labelled pull request is untouched by the key", () => {
    expect(route(withMode("feature"), lean("bug", "medium"))).toMatchObject({ kind: "job", job: { input: { to: "gl:intake-review" } } });
    expect(routing([...fresh(), ...green], pull(), withMode("feature"), false)).toMatchObject({ kind: "job", job: { input: { to: "gl:code-review" } } });
  });

  it("never writes a kind label, and a documents-only pull request still waits for the maintainer", () => {
    const step = route(withMode("lean"), lean("bug", "medium"));
    expect(step).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label" } });
    expect(routing([...unlabelled()], pull({ labels: [] }), withMode("feature"), true)).toMatchObject({ outcome: "route-waiting", reason: expect.stringContaining("documents only") });
  });

  it("is checked in the profile", () => {
    expect(() => config({ enabled: true, unknownKind: "guess" })).toThrow(/route.unknownKind/);
    expect(withMode("lean").maintain.route?.unknownKind).toBe("lean");
    expect(withMode("wait").maintain.route?.unknownKind).toBeUndefined();
  });
});
