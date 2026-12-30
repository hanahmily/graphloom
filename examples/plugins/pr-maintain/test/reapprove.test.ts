// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { dismissalsOf, filesOf, parseMaintainProfile, reapproving, REAPPROVAL_MARKER_PREFIX, reviewsOf, sameChange, standingApproval, type ChangedFile } from "../src/index.js";
import { parsePullText } from "../src/request.js";
import type { PullSnapshot } from "../src/evidence.js";
import { fixProfile, profileSet } from "./fixture.js";

const HEAD = "b".repeat(40);
const ANCHOR = "a".repeat(40);
const MID = "c".repeat(40);
const profileFor = (merge: Record<string, unknown> = { reapproveAfterUpdate: true }, fix = fixProfile({ changelog: { path: "CHANGES.md", rule: "first-release-section-entry" } })) =>
  parseMaintainProfile(profileSet({ holds: "label", loop: { author: "maintainer" }, merge }, fix));
const on = profileFor();

function pull(fields: Partial<PullSnapshot> = {}): PullSnapshot {
  return {
    number: 7, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD,
    headRepository: "acme/widget", baseRef: "main", baseRepository: "acme/widget", author: "contributor", labels: [], milestone: null,
    maintainerCanModify: true, mergeable: true, mergeableState: "clean", closes: [], ...fields,
  };
}

let seq = 0;
function job(executorId: string, github: Record<string, unknown> | undefined, failure?: string, stageId = "reapprove"): EvidenceRecord[] {
  const operationId = `op-${++seq}`;
  const producer = { operationId, stageId, purpose: "diagnostic", readOnly: true, kind: "command", executorId };
  const out: EvidenceRecord[] = [];
  if (github !== undefined) out.push({ ref: `ev-${seq}-a`, kind: "other", payload: { github, producer } });
  if (failure !== undefined) out.push({ ref: `ev-${seq}-f`, kind: "other", payload: { producer, executorFailure: { operationId, stageId, attempt: 1, status: "failed", summary: failure } } });
  return out;
}

const fresh = (item: Record<string, unknown> = {}) => job("graphloom.github/get-pull", { item: { state: "open", draft: false, merged: false, head: { sha: HEAD }, ...item } });
type R = { id: number; user: string; state: string; commitId: string; body?: string; url?: string };
const reviews = (...items: R[]) => job("graphloom.github/list-pull-reviews", { items: items.map((r) => ({ body: "", ...r })), page: { complete: true } });
const dismissals = (...items: Array<Record<string, unknown>>) => job("graphloom.github/list-review-dismissals", { items, page: { complete: true } });

// The person approved at ANCHOR (review 1); the push to HEAD dismissed it by commit HEAD.
const human = { id: 1, user: "maintainer", state: "DISMISSED", commitId: ANCHOR, url: "https://example.test/pull/7#review-1" };
const pushDismissal = { reviewId: 1, state: "approved", dismissalCommitId: HEAD, message: null, actor: "github-actions" };
const standing = [...fresh(), ...reviews(human), ...dismissals(pushDismissal)];

const file = (path: string, patchId: string | null, extra: Partial<ChangedFile> = {}): Record<string, unknown> => ({ path, status: "modified", previousPath: null, blobSha: `blob-${path}`, patchId, patchOmitted: false, ...extra });
const log = (added: string[], removed: string[] = []) => file("CHANGES.md", "log-id", { added, removed });
const compare = (sha: string, ...items: Array<Record<string, unknown>>) => job("graphloom.github/compare-commits", { query: { head: sha }, items, page: { complete: true } });
const same = [...compare(ANCHOR, file("a.go", "p1"), log(["- entry (#7)"])), ...compare(HEAD, file("a.go", "p1"), log(["- entry (#7)"]))];

describe("the standing approval and its anchor", () => {
  const maintainer = "maintainer";
  const state = (rs: R[], ds: Array<Record<string, unknown>>) => standingApproval(reviewsOf(rs.map((r) => ({ body: "", ...r }))), dismissalsOf(ds), maintainer);

  it("a push dismissal of the maintainer's approval stands, anchored on that approval's commit", () => {
    expect(state([human], [pushDismissal])).toMatchObject({ ok: true, anchor: { id: 1, commit: ANCHOR } });
  });

  it("a manual dismissal (a message, no commit) is never undone", () => {
    const r = state([human], [{ reviewId: 1, state: "approved", dismissalCommitId: null, message: "not ready", actor: "maintainer" }]);
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("dismissed by hand") });
    expect((r as { reason: string }).reason).toContain("not ready");
  });

  it("any reviewer's latest decision being CHANGES_REQUESTED stops it, the maintainer's or another's", () => {
    expect(state([human, { id: 2, user: "maintainer", state: "CHANGES_REQUESTED", commitId: HEAD }], [pushDismissal])).toMatchObject({ ok: false, reason: expect.stringContaining("maintainer has a request for changes") });
    expect(state([human, { id: 3, user: "reviewer", state: "CHANGES_REQUESTED", commitId: HEAD }], [pushDismissal])).toMatchObject({ ok: false, reason: expect.stringContaining("reviewer has a request for changes") });
    // Their later approval replaces it.
    expect(state([human, { id: 3, user: "reviewer", state: "CHANGES_REQUESTED", commitId: HEAD }, { id: 4, user: "reviewer", state: "APPROVED", commitId: HEAD }], [pushDismissal]).ok).toBe(true);
  });

  it("an approval still in force, a dismissed request for changes and a pull request nobody decided are not a dismissed approval", () => {
    expect(state([{ ...human, state: "APPROVED" }], [])).toMatchObject({ ok: false, fromReviews: true, reason: expect.stringContaining("APPROVED") });
    expect(state([], [])).toMatchObject({ ok: false, reason: expect.stringContaining("no decision") });
    expect(state([human], [{ reviewId: 1, state: "changes_requested", dismissalCommitId: HEAD }])).toMatchObject({ ok: false, reason: expect.stringContaining("not an approval") });
    expect(state([human], [])).toMatchObject({ ok: false, fromReviews: false, reason: expect.stringContaining("holds no dismissal") });
  });

  it("a second update compares against the person's approval, not the automatic one", () => {
    const automatic = { id: 2, user: "maintainer", state: "DISMISSED", commitId: MID, body: `Automatic re-approval.\n\n${REAPPROVAL_MARKER_PREFIX}${ANCHOR} -->` };
    const r = state([human, automatic], [pushDismissal, { reviewId: 2, state: "approved", dismissalCommitId: HEAD }]);
    expect(r).toMatchObject({ ok: true, dismissed: { id: 2 }, anchor: { id: 1, commit: ANCHOR } });
    // The person approves again later: that approval is the newest anchor.
    const later = { id: 5, user: "maintainer", state: "DISMISSED", commitId: "d".repeat(40) };
    expect(state([human, automatic, later], [pushDismissal, { reviewId: 2, state: "approved", dismissalCommitId: HEAD }, { reviewId: 5, state: "approved", dismissalCommitId: HEAD }])).toMatchObject({ ok: true, anchor: { id: 5 } });
  });

  it("with only automatic approvals there is nothing a person approved to compare with", () => {
    const automatic = { id: 2, user: "maintainer", state: "DISMISSED", commitId: MID, body: `x\n${REAPPROVAL_MARKER_PREFIX}${ANCHOR} -->` };
    expect(state([automatic], [{ reviewId: 2, state: "approved", dismissalCommitId: HEAD }])).toMatchObject({ ok: false, reason: expect.stringContaining("nothing a person approved") });
  });
});

describe("the change of two heads against the base", () => {
  const f = (items: Array<Record<string, unknown>>) => filesOf(items);
  const paths = ["CHANGES.md"];

  it("equal code and the same changelog lines (in any order, the rest of the file may differ): the same change", () => {
    expect(sameChange(f([file("a.go", "p1"), file("b.go", "p2"), log(["- one", "- two"])]), f([file("b.go", "p2"), file("a.go", "p1"), log(["- two", "- one"])]), paths)).toEqual({ same: true });
  });

  it("differing code, an added or a dropped file, a changed status: different", () => {
    expect(sameChange(f([file("a.go", "p1")]), f([file("a.go", "p9")]), paths)).toMatchObject({ same: false, reason: expect.stringContaining("code differs in a.go") });
    expect(sameChange(f([file("a.go", "p1")]), f([file("a.go", "p1"), file("c.go", "p3")]), paths)).toMatchObject({ same: false, reason: expect.stringContaining("c.go") });
    expect(sameChange(f([file("a.go", "p1")]), f([file("a.go", "p1", { status: "renamed" })]), paths)).toMatchObject({ same: false });
  });

  it("a differing changelog entry, or one that exists on one side only: different", () => {
    expect(sameChange(f([log(["- entry (#7)"])]), f([log(["- entry (#7) changed"])]), paths)).toMatchObject({ same: false, reason: expect.stringContaining("changelog entry differs in CHANGES.md") });
    expect(sameChange(f([log(["- entry"], [])]), f([log(["- entry"], ["- something removed"])]), paths)).toMatchObject({ same: false, reason: expect.stringContaining("removed") });
    expect(sameChange(f([file("a.go", "p1")]), f([file("a.go", "p1"), log(["- new"])]), paths)).toMatchObject({ same: false, reason: expect.stringContaining("only one") });
  });

  it("a file renamed from or to the changelog is compared as a file, never skipped as the changelog", () => {
    expect(sameChange(f([file("a.go", "p1")]), f([file("a.go", "p1"), file("docs/CHANGES.md", "x", { status: "renamed", previousPath: "CHANGES.md" })]), paths)).toMatchObject({ same: false, reason: expect.stringContaining("docs/CHANGES.md") });
    expect(sameChange(f([file("a.go", "p1")]), f([file("a.go", "p1"), file("CHANGES.md", "x", { status: "renamed", previousPath: "old.md", added: ["- x"], removed: [] })]), paths).same).toBe(false);
  });

  it("a file GitHub gave no patch for is told by its blob; one with neither, or a changelog patch not given, cannot be told", () => {
    expect(sameChange(f([file("big.bin", null)]), f([file("big.bin", null)]), paths)).toEqual({ same: true });
    expect(sameChange(f([file("big.bin", null, { blobSha: "x" })]), f([file("big.bin", null, { blobSha: "y" })]), paths).same).toBe(false);
    expect(sameChange(f([file("big.bin", null, { blobSha: null })]), f([file("big.bin", null, { blobSha: null })]), paths)).toMatchObject({ same: false, reason: expect.stringContaining("cannot be told apart") });
    expect(sameChange(f([file("CHANGES.md", null, { added: null, removed: null })]), f([log(["- x"])]), paths)).toMatchObject({ same: false, reason: expect.stringContaining("cannot be read") });
  });
});

describe("the node, step by step", () => {
  const run = (evidence: EvidenceRecord[], granted = true, profile = on, p = pull()) => reapproving(evidence, p, profile, undefined, granted);

  it("reads the pull request, the reviews, the dismissals, the anchored commit and the head, in that order", () => {
    expect(run([])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/get-pull", stageId: "reapprove", effect: "read" } });
    expect(run(fresh())).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-pull-reviews" } });
    expect(run([...fresh(), ...reviews(human)])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-review-dismissals" } });
    expect(run(standing)).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/compare-commits", input: { base: "main", head: ANCHOR, linesOf: ["CHANGES.md"] } } });
    expect(run([...standing, ...compare(ANCHOR, file("a.go", "p1"))])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/compare-commits", input: { head: HEAD } } });
  });

  it("equal code and changelog entry: one approve-pull job bound to the compared head, naming the anchor, with the comparison in its body", () => {
    const s = run([...standing, ...same]);
    expect(s).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/approve-pull", effect: "write", input: { number: 7, expectedHead: HEAD, anchor: ANCHOR, idempotencyKey: `reapprove-${HEAD.slice(0, 12)}` } } });
    const body = String((s as unknown as { job: { input: { body: string } } }).job.input.body);
    expect(body).toContain("patch-id equal");
    expect(body).toContain("changelog entry equal");
    expect(body).toContain(ANCHOR.slice(0, 12));
    expect(body).toContain("https://example.test/pull/7#review-1");
  });

  it("the grant missing, with everything else holding: not-enabled (the operator's authority), nothing dispatched", () => {
    expect(run([...standing, ...same], false)).toMatchObject({ kind: "not-enabled", reason: expect.stringContaining("github.approveTokenEnv") });
  });

  it("the setting off is no re-approval at all", () => {
    expect(run(standing, true, profileFor({ enabled: true }))).toMatchObject({ kind: "done", outcome: "not-reapproved", reason: expect.stringContaining("not set") });
  });

  it("code differing from the approved commit ends not-reapproved with the reason, writing nothing", () => {
    const s = run([...standing, ...compare(ANCHOR, file("a.go", "p1")), ...compare(HEAD, file("a.go", "p2"))]);
    expect(s).toMatchObject({ kind: "done", outcome: "not-reapproved", reason: expect.stringContaining(`not re-approved: code differs in a.go, from the approved ${ANCHOR.slice(0, 12)}`) });
  });

  it("a differing changelog entry ends not-reapproved", () => {
    const s = run([...standing, ...compare(ANCHOR, log(["- entry (#7)"])), ...compare(HEAD, log(["- entry (#7), reworded"]))]);
    expect(s).toMatchObject({ kind: "done", outcome: "not-reapproved", reason: expect.stringContaining("changelog entry differs") });
  });

  it("an anchored commit GitHub no longer serves is no approval, with why", () => {
    const s = run([...standing, ...job("graphloom.github/compare-commits", undefined, "GitHub GET /compare returned 404: Not Found")]);
    expect(s).toMatchObject({ kind: "done", outcome: "not-reapproved", reason: expect.stringContaining(`approved commit ${ANCHOR.slice(0, 12)} cannot be read`) });
  });

  it("a manual dismissal, a changes-requested review and a truncated review list end not-reapproved before any compare", () => {
    const manual = [...fresh(), ...reviews(human), ...dismissals({ ...pushDismissal, dismissalCommitId: null, message: "no" })];
    expect(run(manual)).toMatchObject({ kind: "done", outcome: "not-reapproved", reason: expect.stringContaining("dismissed by hand") });
    expect(run([...fresh(), ...reviews(human, { id: 3, user: "reviewer", state: "CHANGES_REQUESTED", commitId: HEAD })])).toMatchObject({ kind: "done", reason: expect.stringContaining("request for changes") });
    expect(run([...fresh(), ...job("graphloom.github/list-pull-reviews", { items: [], page: { complete: false } })])).toMatchObject({ kind: "done", reason: expect.stringContaining("not all read") });
    // Still approved (the dismissal is not visible yet): no timeline read either.
    expect(run([...fresh(), ...reviews({ ...human, state: "APPROVED" })])).toMatchObject({ kind: "done", outcome: "not-reapproved", reason: expect.stringContaining("not a dismissed approval") });
  });

  it("a head that moved, a closed or merged pull request: superseded, nothing approved", () => {
    expect(run(fresh({ head: { sha: "e".repeat(40) } }))).toMatchObject({ kind: "done", outcome: "superseded" });
    expect(run(fresh({ state: "closed" }))).toMatchObject({ kind: "done", outcome: "superseded" });
    expect(run(fresh({ merged: true, state: "closed" }))).toMatchObject({ kind: "done", outcome: "superseded" });
  });

  describe("the executor's answer", () => {
    const base = [...standing, ...same];
    const answer = (github: Record<string, unknown> | undefined, failure?: string) => job("graphloom.github/approve-pull", github, failure);
    it("approved and reconciled are re-approved", () => {
      expect(run([...base, ...answer({ outcome: "approved" })])).toMatchObject({ kind: "done", outcome: "reapproved", reason: expect.stringContaining("re-approved pull request #7") });
      expect(run([...base, ...answer({ outcome: "reconciled" })])).toMatchObject({ kind: "done", outcome: "reapproved", reason: expect.stringContaining("already approved") });
    });
    it("stale (the head moved) is superseded", () => {
      expect(run([...base, ...answer({ outcome: "stale" })])).toMatchObject({ kind: "done", outcome: "superseded" });
    });
    it("a refusal by GitHub names the protection rule that may be behind it and is the operator's", () => {
      const s = run([...base, ...answer({ outcome: "refused", status: 422, error: "Can not approve your own pull request" })]);
      expect(s).toMatchObject({ kind: "refused", reason: expect.stringContaining("most recent reviewable push") });
      expect((s as { reason: string }).reason).toContain("Can not approve your own pull request");
    });
    it("a pull request closed meanwhile is not a refusal of the rule", () => {
      expect(run([...base, ...answer({ outcome: "refused" })])).toMatchObject({ kind: "done", outcome: "superseded" });
    });
    it("an unknown outcome is tried again once, then fails for the operator", () => {
      expect(run([...base, ...answer({ outcome: "ambiguous", error: "502" })])).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/approve-pull", summary: expect.stringContaining("again") } });
      expect(run([...base, ...answer({ outcome: "ambiguous" }), ...answer(undefined, "timeout")])).toMatchObject({ kind: "failed" });
    });
  });
});

describe("the re-approval task argument", () => {
  it("parses the suffix as a re-approval check, and a re-review one apart", () => {
    const h = "a".repeat(40);
    expect(parsePullText(`acme/widget#7 at ${h} (re-approval check)`)).toMatchObject({ number: 7, head: h, reApproval: true });
    expect(parsePullText(`acme/widget#7 at ${h} (re-review check)`)).toMatchObject({ reReview: true });
    expect(parsePullText(`acme/widget#7 at ${h} (re-approval check)`)?.reReview).toBeUndefined();
  });
});

describe("Re-approval: a failure a resume tried again does not decide (#585)", () => {
  it("a comparison that crashed before the resume: the approval made after it counts", () => {
    const crashed = job("graphloom.github/compare-commits", undefined, "the runner died");
    const approved = job("graphloom.github/approve-pull", { outcome: "approved" });
    expect(reapproving([...standing, ...crashed, ...same, ...approved], pull(), on)).toMatchObject({ kind: "done", outcome: "reapproved" });
    expect(reapproving([...standing, ...same.slice(0, 1), ...crashed, ...same.slice(1), ...approved], pull(), on)).toMatchObject({ kind: "done", outcome: "reapproved" });
    // The latest one failing still ends it.
    expect(reapproving([...standing, ...same.slice(0, 1), ...crashed], pull(), on)).toMatchObject({ kind: "done", outcome: "not-reapproved" });
  });
});
