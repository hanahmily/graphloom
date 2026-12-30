// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** An approval is a person's latest decision, whatever they commented since (docs/design-pr-maintain.md §13.6): in the loop's listing and in the run. */
import type { EvidenceRecord, LoopCandidatesInput } from "@graphloom/sdk";
import { describe, expect, it } from "vitest";
import { approvalGate, loopCandidates, merging, parseMaintainProfile } from "../src/index.js";
import type { PullSnapshot } from "../src/evidence.js";
import { profileSet } from "./fixture.js";

type State = "approved" | "changes_requested" | "dismissed" | "commented";
type Section = Record<string, unknown>;
const sha = (c: string): string => c.repeat(40);
const HEAD = sha("1");
const key = `github:acme/widget#1@${HEAD.slice(0, 12)}`;
const person = (user: string, state: State, commit = HEAD) => ({ user, state, commit, association: "MEMBER" });
/**
 * What the listing says of one person's reviews, oldest first, as GitHub answers (read on public repositories, 2026-12-30): `latestReviews`
 * is the last one of any kind; `latestOpinionatedReviews` the last that is no comment, and none when that one is dismissed.
 */
function listedReviews(user: string, history: State[], older = false): Section {
  const last = history.at(-1);
  const decision = history.filter((s) => s !== "commented").at(-1);
  return { reviews: last === undefined ? [] : [person(user, last)], ...(older ? {} : { opinionatedReviews: decision === undefined || decision === "dismissed" ? [] : [person(user, decision)] }) };
}
const profile = (more: Section = {}, merge: Section = {}) => profileSet({
  holds: "label", loop: { author: "maintainer", includeAuthor: true }, routing: { feature: ["enhancement"], fix: ["bug"] },
  ci: { autoApprove: true, approveWhen: "approved", trustedWorkflows: [".github/workflows/ci.yml"] },
  merge: { enabled: true, selfApproval: "committer", reapproveAfterUpdate: true, ...merge }, ...more,
});
const listed = (fields: Section): Section => ({ number: 1, title: "PR 1", author: "contributor", draft: false, labels: ["bug"], milestone: { number: 1, title: "0.9.0" }, headRef: "fix/1", headSha: HEAD, headRepository: "fork/widget", crossRepository: true, baseRef: "main", baseSha: sha("b"), mergeable: "mergeable", mergeState: "blocked", files: ["server/a.go"], fileTotal: 1, fileRenames: 0, ciState: null, checkSuites: [], mergeQueueEnabled: true, queueEntry: null, reviews: [], ...fields });
const github = (items: unknown[]) => ({ ok: true, output: { github: { items, page: { complete: true } } } });
const NOW = "2026-12-30T10:00:00.000Z";
const round = (pull: Section, p: unknown = profile()) => loopCandidates({ protocol: 1, profile: p, now: NOW, round: 1, results: [{ id: "pulls", ...github([pull]) }] } as LoopCandidatesInput) as { reads?: { id: string; input: Section }[]; candidates?: { key: string }[]; skipped?: { reason: string }[] };
const keys = (pull: Section, p?: unknown) => (round(pull, p).candidates ?? []).map((c) => c.key);

const WAITING = { checkSuites: [{ status: "completed", conclusion: "action_required" }] };
const GREEN = { mergeState: "clean", ciState: "success", checkSuites: [{ status: "completed", conclusion: "success" }] };
const BEHIND = { mergeState: "behind" };
const UPDATE = `${key}-${sha("b").slice(0, 12)}`;

/** Each history of the approver: whether it leaves an approval, and whether the listing shows a dismissal (§14.6). */
const HISTORIES: Array<[string, State[], boolean, boolean]> = [
  ["approved", ["approved"], true, false],
  ["approved, then commented", ["approved", "commented"], true, false],
  ["commented, approved, then commented twice", ["commented", "approved", "commented", "commented"], true, false],
  ["approved, then changes requested", ["approved", "changes_requested"], false, false],
  ["approved, changes requested, then commented", ["approved", "changes_requested", "commented"], false, false],
  ["approved and dismissed", ["dismissed"], false, true],
  ["approved, a second approval dismissed", ["approved", "dismissed"], false, true],
  ["approved, dismissed, then commented", ["dismissed", "commented"], false, false],
  ["commented only", ["commented"], false, false],
  ["nothing", [], false, false],
];

describe("the loop reads the approval from each person's latest decision", () => {
  it.each(HISTORIES)("%s", (_name, history, approved, dismissed) => {
    const says = listedReviews("maintainer", history);
    // Its waiting runs are approved, it is brought up to date, and it is merged when green, each only with the approval.
    expect(keys(listed({ ...WAITING, ...says }))).toEqual(dismissed ? [`${key}-reapprove`] : approved ? [`${key}-ci-approval`] : []);
    expect(keys(listed({ ...BEHIND, ...says }))).toEqual(approved ? [UPDATE] : dismissed ? [`${key}-reapprove`] : []);
    expect(keys(listed({ ...GREEN, ...says }))).toEqual(approved ? [`${key}-merge-live`] : dismissed ? [`${key}-reapprove`] : []);
    // The merge queue's history is read for one that could be queued.
    expect((round(listed({ ...GREEN, ...says }), profile({}, { via: "queue", reapproveAfterUpdate: false })).reads ?? []).map((r) => r.id)).toEqual(approved ? expect.arrayContaining(["queue-history"]) : []);
  });

  it("merges nothing on an older head's approval, or on red or pending checks, for a comment that came after it", () => {
    const says = listedReviews("maintainer", ["approved", "commented"]);
    expect(keys(listed({ ...GREEN, ...says, opinionatedReviews: [person("maintainer", "approved", sha("e"))] }))).toEqual([]);
    for (const conclusion of ["failure", null]) expect(keys(listed({ ...GREEN, ...says, checkSuites: [{ status: conclusion === null ? "in_progress" : "completed", conclusion }] }))).toEqual([]);
  });

  it("the maintainer's own (merge.selfApproval): another committer's approval survives their comment, and anyone's request for changes still counts under theirs", () => {
    const own = (reviews: Section) => keys(listed({ ...GREEN, author: "maintainer", ...reviews }));
    const carol = listedReviews("carol", ["approved", "commented"]);
    expect(own(carol)).toEqual([`${key}-merge-live`]);
    const dave = listedReviews("dave", ["changes_requested", "commented"]);
    expect(own({ reviews: [...(carol.reviews as unknown[]), ...(dave.reviews as unknown[])], opinionatedReviews: [...(carol.opinionatedReviews as unknown[]), ...(dave.opinionatedReviews as unknown[])] })).toEqual([]);
  });

  it("a dismissal wins over a decision the listing names beside it", () => {
    expect(keys(listed({ ...GREEN, reviews: [person("maintainer", "dismissed")], opinionatedReviews: [person("maintainer", "approved")] }))).toEqual([`${key}-reapprove`]);
  });

  it("behaves as before on a listing without the field, from an older executor or a GitHub that gives none", () => {
    for (const [, history] of HISTORIES) {
      const last = history.at(-1);
      const want = last === "approved" ? [`${key}-merge-live`] : last === "dismissed" ? [`${key}-reapprove`] : [];
      const older = listedReviews("maintainer", history, true);
      expect(keys(listed({ ...GREEN, ...older }))).toEqual(want);
      expect(keys(listed({ ...GREEN, ...older, opinionatedReviews: null }))).toEqual(want);
    }
  });

  it("GraphLoom's comment review is still found for Re-review and Advance, and one approved since is not", () => {
    const p = profile({ ci: undefined, route: { enabled: true, advance: { enabled: true }, reReview: { enabled: true } } });
    const reads = (history: State[]) => (round(listed({ ...GREEN, mergeState: "blocked", ...listedReviews("maintainer", history) }), p).reads ?? []).map((r) => r.id);
    expect(reads(["commented"])).toEqual(expect.arrayContaining(["rr-reviews-1"]));
    expect(reads(["changes_requested", "commented"])).toEqual(expect.arrayContaining(["rr-reviews-1"]));
    expect(reads(["approved", "commented"])).not.toContain("rr-reviews-1");
  });
});

describe("the run reads every review (list-pull-reviews), and a comment decides nothing there either", () => {
  const p = parseMaintainProfile(profile());
  const pull: PullSnapshot = { number: 1, title: "fix: x", body: "", state: "open", merged: false, draft: false, url: "", headRef: "fix", headSha: HEAD, headRepository: "fork/widget", baseRef: "main", baseRepository: "acme/widget", author: "contributor", labels: ["bug"], milestone: null, maintainerCanModify: true, mergeable: true, mergeableState: "clean", closes: [] };
  let seq = 0;
  const job = (executor: string, stageId: string, output: Section): EvidenceRecord => ({ ref: `ev-${++seq}`, kind: "other", payload: { github: output, producer: { operationId: `op-${seq}`, stageId, purpose: "diagnostic", readOnly: true, kind: "command", executorId: `graphloom.github/${executor}` } } });
  const reviews = (stageId: string, history: State[]) => job("list-pull-reviews", stageId, { items: history.map((state, i) => ({ id: i + 1, user: "maintainer", state: state.toUpperCase(), body: "", commitId: HEAD, authorAssociation: "MEMBER" })), page: { complete: true } });

  it.each(HISTORIES)("%s", (_name, history, approved) => {
    const before = { inForce: true, read: true, text: "in force" };
    expect(approvalGate([reviews("approve", history)], pull, p, "update", before)).toMatchObject({ kind: approved ? "open" : "closed" });
    const fresh = job("get-pull", "merge", { item: { state: "open", draft: false, merged: false, head: { sha: HEAD }, labels: ["bug"], mergeableState: "clean" } });
    const step = merging([job("list-labels", "merge", { items: [{ name: "bug" }, { name: "gl:review-passed" }], page: { complete: true } }), fresh, reviews("merge", history)], pull, p);
    if (approved) expect(step).toMatchObject({ kind: "job", job: { executorId: "graphloom.github/list-check-suites" } });
    else expect(step).toMatchObject({ kind: "done", outcome: "merge-waiting", reason: expect.stringContaining("has not approved") });
  });
});
