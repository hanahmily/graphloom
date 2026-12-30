// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** CI out of the review stages, and run only once the pull request is approved (docs/design-pr-maintain.md §21): `route.ci: "ignore"` with `ci.approveWhen: "approved"`. */
import type { EvidenceRecord, LoopCandidatesInput } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { approvalGate, definitionFor, describing, loopCandidates, parseMaintainProfile, rereviewing, routeHoldMarker, routing } from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { queueMarker } from "../src/removal.js";
import { profileSet } from "./fixture.js";

type Section = Record<string, unknown>;
/** The live combination §21 is for. */
const LIVE: Section = {
  holds: "label",
  loop: { author: "maintainer", includeAuthor: true },
  routing: { feature: ["enhancement"], fix: ["bug"] },
  documents: ["docs/**"],
  update: { scope: "approved" },
  ci: { autoApprove: true, approveWhen: "approved", trustedWorkflows: [".github/workflows/ci.yml"], triage: { enabled: true, scope: "approved" } },
  route: { enabled: true, ci: "ignore", intakeFirst: true, unknownKind: "lean", includeAuthor: false, advance: { enabled: true }, reReview: { enabled: true } },
  merge: { enabled: true, dryRun: true, via: "queue", selfApproval: "committer" },
};
const sectionOf = (more: Section = {}): Section => ({ ...LIVE, ...more });
const route = (more: Section): Section => ({ ...(LIVE.route as Section), ...more });
const ci = (more: Section): Section => ({ ...(LIVE.ci as Section), ...more });
const parse = (more: Section = {}) => parseMaintainProfile(profileSet(sectionOf(more)));
const without = (o: unknown, key: string): Section => Object.fromEntries(Object.entries(o as Section).filter(([k]) => k !== key));

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const h12 = HEAD.slice(0, 12);

describe("the profile", () => {
  it("reads both settings, and leaves the defaults out", () => {
    expect(parse().maintain).toMatchObject({ route: { ci: "ignore" }, ci: { approveWhen: "approved" } });
    const defaults = parse({ route: route({ ci: "wait" }), ci: ci({ approveWhen: "policy" }) }).maintain;
    expect(defaults.route).not.toHaveProperty("ci");
    expect(defaults.ci).not.toHaveProperty("approveWhen");
    // Without the review stages, approving on approval stands alone.
    expect(parse({ route: undefined, ci: without(ci({}), "triage") }).maintain.ci).toMatchObject({ approveWhen: "approved" });
  });

  it.each<[string, Section, RegExp]>([
    ["a value it does not know", { route: route({ ci: "skip" }) }, /route\.ci must be "wait".*or "ignore"/],
    ["an approveWhen it does not know", { ci: ci({ approveWhen: "review-passed" }) }, /ci\.approveWhen must be "policy".*or "approved"/],
    ["CI only after the approval while Route waits for it", { route: route({ ci: "wait" }) }, /ci\.approveWhen "approved" needs .*route\.ci "ignore".*would never be reviewed/],
    ["the same while only Advance waits", { route: { advance: { enabled: true } }, ci: without(ci({}), "triage") }, /needs .*route\.ci "ignore"/],
    ["the same while only Re-review waits", { route: { reReview: { enabled: true } }, ci: without(ci({}), "triage") }, /needs .*route\.ci "ignore"/],
    ["CI before any review and only after the approval", { ci: ci({ approveBeforeReview: true }) }, /approveBeforeReview true contradict each other/],
    ["CI ignored while the trust policy may hold a head before its review", { ci: ci({ approveWhen: "policy" }) }, /route\.ci "ignore" needs .*ci\.approveWhen "approved"/],
    ["CI ignored while every red one is triaged first", { ci: ci({ triage: { enabled: true } }) }, /route\.ci "ignore" needs .*ci\.triage\.scope "approved"/],
  ])("refuses %s", (_name, more, message) => {
    expect(() => parse(more)).toThrow(message);
  });

  it("refuses approving on approval in the author loop", () => {
    expect(() => parseMaintainProfile(profileSet({ ci: { autoApprove: true, approveWhen: "approved" } }))).toThrow(/needs holds "label"/);
  });

  it("changes the graph's statements only for a profile that sets them, never its nodes or edges", () => {
    const on = definitionFor(parse());
    const off = definitionFor(parse({ route: route({ ci: "wait" }), ci: ci({ approveWhen: "policy" }) }));
    expect(on.edges).toEqual(off.edges);
    expect(on.stages).toEqual(off.stages);
    const text = (d: typeof on) => d.requirements.map((r) => r.statement).join("\n");
    expect(text(on)).toContain("§21");
    expect(text(off)).not.toContain("§21");
  });
});

// ---------------------------------------------------------------------------

const sha = (c: string): string => c.repeat(40);
const NOW = "2026-12-30T10:00:00.000Z";
const key = `github:acme/widget#1@${sha("1").slice(0, 12)}`;
const ANY = `${key}-route-any-live`;
const suite = (status: string, conclusion: string | null) => ({ status, conclusion, updatedAt: "2026-12-30T01:00:00Z" });
/** The CI states a head can be in, as the listing gives them. */
const CI: Record<string, Section> = {
  "never run": { ciState: null, checkSuites: [] },
  pending: { ciState: "pending", checkSuites: [suite("in_progress", null)] },
  "waiting for a workflow approval": { ciState: null, checkSuites: [suite("completed", "action_required")] },
  cancelled: { ciState: "failure", checkSuites: [suite("completed", "cancelled")] },
  red: { ciState: "failure", checkSuites: [suite("completed", "failure")] },
  green: { ciState: "success", checkSuites: [suite("completed", "success")] },
};
const WAITING = CI["waiting for a workflow approval"]!;
const listed = (fields: Section = {}): Section => ({ number: 1, title: "PR 1", author: "contributor", draft: false, labels: ["bug"], milestone: { number: 1, title: "0.9.0" }, headRef: "fix/1", headSha: sha("1"), headRepository: "fork/widget", crossRepository: true, baseRef: "main", baseSha: sha("b"), mergeable: "mergeable", mergeState: "blocked", files: ["server/a.go"], fileTotal: 1, fileRenames: 0, mergeQueueEnabled: true, queueEntry: null, reviews: [], ...fields });
/** Its merge queue history: never queued. */
const HISTORY = { number: 1, state: "open", draft: false, headSha: sha("1"), baseRef: "main", mergeQueueEnabled: true, queueEntry: null, headSince: "2026-12-06T00:00:00Z", headSetAt: "2026-12-06T00:00:00Z", events: [], complete: true };
const github = (items: unknown[]) => ({ ok: true, output: { github: { items, page: { complete: true } } } });
/** One tick: the listing, and, when the hook asks for them, the reviews and commits of pull request #1. */
function tick(pull: Section, reads: { reviews?: unknown[]; commits?: unknown[] } = {}, more: Section = {}): { keys: string[]; skipped: string[]; asked: string[] } {
  const profile = profileSet(sectionOf(more));
  const call = (round: number, results: unknown[]) => loopCandidates({ protocol: 1, profile, now: NOW, round, results } as LoopCandidatesInput) as { reads?: { id: string }[]; candidates?: { key: string }[]; skipped?: { reason: string }[] };
  let reply = call(1, [{ id: "pulls", ...github([pull]) }]);
  const asked = (reply.reads ?? []).map((r) => r.id);
  if (asked.length > 0) reply = call(2, [{ id: "pulls-again", ...github([pull]) }, ...asked.filter((id) => id !== "pulls-again").map((id) => ({ id, ...github(id === "rr-reviews-1" ? reads.reviews ?? [] : id === "rr-commits-1" ? reads.commits ?? [] : id === "queue-history" ? [HISTORY] : []) }))]);
  return { keys: (reply.candidates ?? []).map((c) => c.key), skipped: (reply.skipped ?? []).map((s) => s.reason), asked };
}
const by = (user: string, state: string, commit = sha("1")) => ({ user, association: "MEMBER", state, commit });
const posted = (first: string, head: string, graph: "intake-" | "" = "intake-") => ({ id: 1, user: "maintainer", state: "COMMENTED", body: `${first}\n<!-- graphloom-${graph}review: ${head} 1 -->\n\n- Q1 (open)\n<!-- graphloom-finding: Q1 -->`, bodyTruncated: false, commitId: head, submittedAt: "2026-12-28T08:00:00Z" });
const commit = (s: string, at = "2026-12-29T08:00:00Z", parents = [sha("0")]) => ({ sha: s, parents, message: "m", author: "contributor", authoredDate: at, committedDate: at });
const REVIEWED = sha("e");

describe("the loop: a pull request that is not approved", () => {
  it.each(Object.entries(CI))("is routed at once with CI %s, under a subject that names no CI state", (_name, state) => {
    expect(tick(listed(state)).keys).toEqual([ANY]);
    expect(tick(listed({ ...state, mergeState: "behind" })).keys).toEqual([ANY]);
    expect(tick(listed({ ...state, labels: [], milestone: null })).keys).toEqual([ANY]);
    expect(tick(listed(state), {}, { route: route({ dryRun: true }) }).keys).toEqual([`${key}-route-any`]);
  });

  it.each(Object.entries(CI))("held by routing for red CI, now %s, is listed again whether GraphLoom reviewed it before or not", (_name, state) => {
    const held = { ...state, labels: ["bug", "gl:awaiting-author"] };
    expect(tick(listed(held)).keys).toEqual([ANY]);
    // A clean review sets no such label: of this head, and of an older one (its reviews are read first).
    expect(tick(listed({ ...held, reviews: [by("maintainer", "commented")] })).keys).toEqual([ANY]);
    expect(tick(listed({ ...held, reviews: [by("maintainer", "commented", REVIEWED)] }), { reviews: [posted("Intake review: no open items", REVIEWED)], commits: [commit(REVIEWED), commit(sha("1"))] }).keys).toEqual([ANY]);
  });

  it.each(Object.entries(CI))("reviewed, with CI %s: Advance and Re-review do not wait for CI, and an unanswered review is not routed", (_name, state) => {
    const at = (head: string) => listed({ ...state, reviews: [by("maintainer", "commented", head)] });
    expect(tick(at(sha("1")), { reviews: [posted("Intake review: no open items", sha("1"))], commits: [commit(sha("1"))] }).keys).toEqual([`${key}-advance-intake-${sha("1").slice(0, 12)}-any-live`]);
    const open = [posted("Changes requested: 1 open", REVIEWED)];
    expect(tick(at(REVIEWED), { reviews: open, commits: [commit(REVIEWED, "2026-12-27T08:00:00Z"), commit(sha("1"))] }).keys).toEqual([`${key}-rereview-${REVIEWED.slice(0, 12)}-any-live`]);
    const merge = commit(sha("1"), "2026-12-29T08:00:00Z", [REVIEWED, sha("b")]);
    expect(tick(at(REVIEWED), { reviews: open, commits: [commit(REVIEWED), merge] })).toMatchObject({ keys: [], skipped: [expect.stringContaining("no commit by the author since")] });
  });

  it("its waiting runs start no run once it is in a review stage: skipped, saying what they wait for", () => {
    for (const label of ["gl:intake-review", "gl:code-review", "gl:review-passed"]) {
      expect(tick(listed({ ...WAITING, labels: ["bug", label] })), label).toMatchObject({ keys: [], skipped: ["runs await approval, and are approved once maintainer approved the pull request (ci.approveWhen: approved)"] });
    }
    // Somebody else's approval, and the maintainer's request for changes, are not the approval.
    for (const review of [by("carol", "approved"), by("maintainer", "changes_requested")]) expect(tick(listed({ ...WAITING, labels: ["bug", "gl:review-passed"], reviews: [review] })).keys).toEqual([]);
  });

  it("the maintainer's own stays out of the review stages, and documents-only ones keep their subjects", () => {
    expect(tick(listed({ ...WAITING, author: "maintainer" })).keys).toEqual([]);
    const docs = { files: ["docs/x.md"], ...WAITING };
    for (const more of [{}, { route: route({ ci: "wait" }), ci: ci({ approveWhen: "policy", approveBeforeReview: true }) }]) {
      expect(tick(listed(docs), {}, more).keys).toEqual([`${key}-route-docs-live`]);
    }
  });
});

describe("the loop: an approved pull request", () => {
  const approved = { labels: ["bug", "gl:review-passed"], reviews: [by("maintainer", "approved")] };

  it("whose runs wait is listed for their approval under a subject of its own, which an earlier run of the head does not stand for", () => {
    expect(tick(listed({ ...WAITING, ...approved })).keys).toEqual([`${key}-ci-approval`]);
    expect(tick(listed({ ...WAITING, ...approved, labels: ["bug"], milestone: null })).keys).toEqual([`${key}-ci-approval`]);
    // The maintainer's own, approved by another committer; an approved documents-only one.
    expect(tick(listed({ ...WAITING, author: "maintainer", reviews: [by("carol", "approved")] })).keys).toEqual([`${key}-ci-approval`]);
    expect(tick(listed({ ...WAITING, ...approved, files: ["docs/x.md"] })).keys).toEqual([`${key}-ci-approval`]);
    // Behind its base: the update first, whose run goes on to the new head's runs.
    expect(tick(listed({ ...WAITING, ...approved, mergeState: "behind" })).keys).toEqual([`${key}-${sha("b").slice(0, 12)}`]);
  });

  it("on an older head only (GitHub kept the approval): the runs first, then its review", () => {
    const kept = { reviews: [by("maintainer", "approved", REVIEWED)] };
    expect(tick(listed({ ...WAITING, ...kept })).keys).toEqual([`${key}-ci-approval`]);
    expect(tick(listed({ ...CI.pending, ...kept })).keys).toEqual([ANY]);
  });

  it("needs every check passed to be queued, and a red one is triaged, never routed", () => {
    const clean = { ...approved, mergeState: "clean" };
    for (const [name, state] of Object.entries(CI)) {
      const { keys } = tick(listed({ ...state, ...clean }));
      if (name === "green") expect(keys).toEqual([`${key}-queue`]);
      else for (const k of keys) expect(k, name).toMatch(/-ci-approval$|-triage-approved-/);
    }
    expect(tick(listed({ ...CI.red, ...approved })).keys).toEqual([expect.stringMatching(/-triage-approved-[0-9a-z]+-live$/)]);
    expect(tick(listed({ ...CI.pending, ...approved }))).toMatchObject({ keys: [], skipped: [expect.stringContaining("approved by maintainer, not merge-ready")] });
  });
});

// ---------------------------------------------------------------------------

let seq = 0;
function job(executorId: string, stageId: string, output: Section | undefined, failure?: string): EvidenceRecord[] {
  const operationId = `op-${++seq}`;
  const producer = { operationId, stageId, purpose: "diagnostic", readOnly: true, kind: "command", executorId: `graphloom.github/${executorId}` };
  return failure !== undefined
    ? [{ ref: `ev-${seq}`, kind: "other", payload: { producer, executorFailure: { operationId, stageId, attempt: 1, status: "failed", summary: failure } } }]
    : [{ ref: `ev-${seq}`, kind: "other", payload: { github: output, producer } }];
}
const page = (items: unknown[], complete = true): Section => ({ items, page: { complete } });
const pull = (fields: Partial<PullSnapshot> = {}): PullSnapshot => ({ number: 7, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD, headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget", author: "contributor", labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "blocked", closes: [], ...fields });
const fresh = (stage: string, labels = ["bug"], more: Section = {}) => job("get-pull", stage, { item: { state: "open", draft: false, merged: false, head: { sha: HEAD }, labels, ...more } });
const reviewsIn = (stage: string, ...items: unknown[]) => job("list-pull-reviews", stage, page(items));
const review = (user: string, state: string, commitId = HEAD) => ({ id: 9, user, state, body: "", commitId, authorAssociation: "MEMBER" });
const comments = (...bodies: string[]) => job("list-issue-comments", "route", page(bodies.map((body) => ({ body }))));
const CLEAN = "Intake review: no open items";
const OPEN = "Changes requested: 1 open";

describe("Route with CI ignored", () => {
  const p = parse();
  const ROUTE = "route";
  const AWAITING = ["bug", "gl:awaiting-author"];
  const step = (ev: EvidenceRecord[], docs = false, profile = p) => routing(ev, pull(), profile, docs);
  const waits = (ev: EvidenceRecord[], text: string) => expect(step(ev)).toMatchObject({ kind: "done", outcome: "route-waiting", reason: expect.stringContaining(text) });

  it("reads the pull request and its reviews, never its checks, and asks for the review with a reason that says so", () => {
    expect(step(fresh(ROUTE))).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-reviews", effect: "read" } });
    const ready = [...fresh(ROUTE, ["bug"], { mergeableState: "behind" }), ...reviewsIn(ROUTE)];
    expect(step(ready)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label", input: { from: "", to: "gl:intake-review", expectedHead: HEAD } } });
    const done = step([...ready, ...job("transition-stage-label", ROUTE, { outcome: "updated" })]) as { reason: string };
    expect(done).toMatchObject({ kind: "done", outcome: "routed", reason: expect.stringContaining("CI was not read (route.ci: ignore) and it is a fix") });
    expect(done.reason).not.toMatch(/CI is (green|red)/);
    expect(step(ready, false, parse({ route: route({ dryRun: true }) }))).toMatchObject({ kind: "done", outcome: "route-dry-run" });
    // Documents-only: as ever, with nothing read.
    expect(step(fresh(ROUTE), true)).toMatchObject({ outcome: "route-waiting", reason: expect.stringContaining("documents only") });
  });

  it("does not ask for a review of a head that is approved, that GraphLoom reviewed, or whose reviews cannot be read whole", () => {
    waits([...fresh(ROUTE), ...reviewsIn(ROUTE, review("maintainer", "APPROVED"))], "is approved, so it needs no review stage");
    for (const first of [CLEAN, OPEN]) waits([...fresh(ROUTE), ...reviewsIn(ROUTE, posted(first, HEAD))], "GraphLoom reviewed aaaaaaaaaaaa already");
    waits([...fresh(ROUTE), ...job("list-pull-reviews", ROUTE, undefined, "502")], "the reviews could not be read (502)");
    waits([...fresh(ROUTE), ...job("list-pull-reviews", ROUTE, page([], false))], "not all read");
    // An older head's approval or review leaves this one Route's.
    expect(step([...fresh(ROUTE), ...reviewsIn(ROUTE, review("maintainer", "APPROVED", OLD), posted(CLEAN, OLD))])).toMatchObject({ kind: "job", job: { input: { to: "gl:intake-review" } } });
  });

  it("its own red-CI hold is routed on, whatever head it was for", () => {
    for (const at of [HEAD, OLD]) {
      const held = [...fresh(ROUTE, AWAITING), ...comments("hi", routeHoldMarker(at, "ci-red"))];
      for (const before of [[], [posted(CLEAN, OLD)]]) expect(step([...held, ...reviewsIn(ROUTE, ...before)])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label", input: { from: "gl:awaiting-author", to: "gl:intake-review" } } });
    }
  });

  it("a hold on a head whose review was clean is removed, not reviewed again: a review graph starts once per head, and Advance goes on", () => {
    const held = [...fresh(ROUTE, AWAITING), ...comments(routeHoldMarker(HEAD, "ci-red")), ...reviewsIn(ROUTE, posted(CLEAN, HEAD))];
    expect(step(held)).toMatchObject({ kind: "job", job: { input: { from: "gl:awaiting-author", to: "", idempotencyKey: `route-${h12}-cleared` } } });
    expect(step([...held, ...job("transition-stage-label", ROUTE, { outcome: "updated" })])).toMatchObject({ kind: "done", outcome: "routed", reason: expect.stringContaining("to no stage label") });
  });

  it("one that waits on a review's open items is never routed on, an old hold or not; nor one the merge queue returned since", () => {
    waits([...fresh(ROUTE, AWAITING), ...comments("no hold")], "waits for its author on a review's open items");
    for (const at of [HEAD, OLD]) waits([...fresh(ROUTE, AWAITING), ...comments(routeHoldMarker(OLD, "ci-red")), ...reviewsIn(ROUTE, posted(OPEN, at))], "waits for its author on the open items of GraphLoom's review");
    waits([...fresh(ROUTE, AWAITING), ...comments(routeHoldMarker(HEAD, "ci-red"), queueMarker(h12, null))], "the merge queue returned it to its author");
    waits([...fresh(ROUTE, AWAITING), ...job("list-issue-comments", ROUTE, page([{ body: routeHoldMarker(HEAD, "ci-red") }], false))], "the comments were not all read");
  });
});

describe("Re-review and Advance with CI ignored", () => {
  const p = parse();
  const at = "rereview";
  it("read no checks: the author's answer goes straight to the judge's reads, a clean review to the next stage", () => {
    const answered = [...fresh(at), ...reviewsIn(at, posted(OPEN, OLD)), ...job("list-pull-commits", at, page([commit(OLD, "2026-12-27T08:00:00Z"), commit(HEAD)]))];
    expect(rereviewing(answered, pull(), p)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-review-comments" } });
    const cleanHead = [...fresh(at), ...reviewsIn(at, posted("Review passed", HEAD, ""))];
    expect(rereviewing(cleanHead, pull(), p)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/transition-stage-label", input: { to: "gl:review-passed" } } });
    expect(rereviewing([...cleanHead, ...job("transition-stage-label", at, { outcome: "updated" })], pull(), p)).toMatchObject({ outcome: "advanced", reason: expect.stringContaining("CI was not read (route.ci: ignore)") });
  });
});

describe("approving CI on the approval", () => {
  const p = parse();
  const none = { inForce: false, read: true, text: "maintainer has not approved it" };
  const inForce = { inForce: true, read: true, text: "in force" };
  it("needs the approval in force on every path, and reads it again after a branch write", () => {
    for (const path of ["plain", "update", "push"] as const) expect(approvalGate([], pull(), p, path, none), path).toMatchObject({ kind: "closed", text: "maintainer has not approved it", refs: [] });
    expect(approvalGate([], pull(), p, "plain", inForce)).toEqual({ kind: "open" });
    expect(approvalGate([], pull(), p, "update", inForce)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-reviews" } });
    expect(approvalGate(job("list-pull-reviews", "approve", page([review("maintainer", "DISMISSED")])), pull(), p, "update", inForce)).toMatchObject({ kind: "closed" });
  });

  it("Describe reads the reviews for it, on a behind head that carries gl:review-passed too, whose update was never gated", () => {
    const read = [...job("list-queue-history", "describe", page([{ number: 7, state: "open", headSha: HEAD, baseRef: "main", queueEntry: null, additions: [], removals: [] }])), ...job("list-labels", "describe", page([{ name: "bug" }])), ...job("list-pull-files", "describe", page([{ path: "server/a.go" }]))];
    for (const fields of [{}, { mergeableState: "behind", labels: ["bug", "gl:review-passed"] }]) {
      expect(describing(read, pull(fields), p)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-reviews" } });
      expect(describing([...read, ...reviewsIn("describe")], pull(fields), p)).toMatchObject({ kind: "done", route: fields.mergeableState === undefined ? "approve" : "update", approval: { inForce: false }, headApproved: false });
    }
    expect(describing([...read, ...reviewsIn("describe", review("carol", "APPROVED"))], pull({ author: "maintainer" }), p)).toMatchObject({ approval: { inForce: true }, headApproved: true });
  });
});
