// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Which workflow files a waiting run uses (docs/design-pr-maintain.md §22): every version it may use is checked, a fresh run replaces one
 * that is pinned to an older version which fails, and a leftover run is neither approved nor held on.
 */
import { describe, expect, it } from "vitest";
import { approving, candidates, exactlySame, inForceAt, versionsOf, type BranchVersion } from "../src/index.js";
import { approvals, BASE, CI, drive, FORK_POINT, HEAD, HOSTED, ids, LINT, NEW, OTHER, profileWith, pull, TEST_MERGE, world, WORKFLOWS, type Driven, type Section, type World } from "./approve-world.js";

const sha = (n: number): string => n.toString(16).padStart(40, "f");
const [V1, V2, V3] = [sha(1), sha(2), sha(3)];
const SELF_HOSTED = HOSTED.replace("ubuntu-24.04", "self-hosted");
/** The run of the world: created on 2026-12-01 at midnight. */
const before = "2026-11-20T00:00:00Z";
const after = "2026-12-01T02:00:00Z";
const bad = { ...WORKFLOWS, [CI]: SELF_HOSTED };

const approved = (r: Driven, runs = [11]): void => {
  expect(r.state).toMatchObject({ kind: "done", outcome: "approved" });
  expect(approvals(r.jobs).map((j) => j.input.runId)).toEqual(runs);
};
const held = (r: Driven, id: string, why: RegExp): void => {
  expect(approvals(r.jobs)).toEqual([]);
  expect(r.state).toMatchObject({ kind: "hold", hold: { id } });
  expect((r.state as { reason: string }).reason).toMatch(why);
};

describe("a run that names no merge commit: every version of the base since it was created", () => {
  it("a .github change that landed after the run was created is checked with the version before it, whatever the commit's own date", () => {
    // The base's current version landed two hours after the run; the one before it was in force when the run was created.
    const history = [{ commit: V1, landedAt: before, workflows: WORKFLOWS }];
    const fine = drive(world({ landedAt: after, history }));
    approved(fine);
    expect(fine.jobs.filter((j) => j.executorId.endsWith("get-commit")).map((j) => j.input.branch ?? j.input.commit)).toEqual(["main", V1]);
    held(drive(world({ landedAt: after, history: [{ ...history[0]!, workflows: bad }] })), "approval-version", /approval condition 3 fails: .*ci\.yml job build: it runs on a self-hosted runner \(at ffffffffffff, main from 2026-11-20T00:00:00Z, which a waiting run may use\)/);
  });

  it("a version that landed within the margin before the run counts too, one older than that does not", () => {
    const at = (landedAt: string) => drive(world({ landedAt, history: [{ commit: V1, landedAt: before, workflows: bad }] }));
    held(at("2026-11-30T23:58:00Z"), "approval-version", /self-hosted/);
    approved(at("2026-11-30T23:54:00Z"));
  });

  it("checks each distinct version once, and holds when one of several fails", () => {
    const history = (third: World["workflows"]) => [
      { commit: V1, landedAt: "2026-12-01T01:30:00Z", workflows: WORKFLOWS, github: "g1" },
      // The same .github as V1: nothing new to read.
      { commit: V2, landedAt: "2026-12-01T01:00:00Z", workflows: WORKFLOWS, github: "g1" },
      { commit: V3, landedAt: before, workflows: third, github: "g3" },
    ];
    const fine = drive(world({ landedAt: after, history: history(WORKFLOWS) }));
    approved(fine);
    expect(fine.jobs.filter((j) => j.executorId.endsWith("get-commit"))).toHaveLength(3);
    held(drive(world({ landedAt: after, history: history(bad) })), "approval-version", /self-hosted runner/);
  });

  it("a version whose workflow is not there, or runs a changed file, fails; one that cannot be read holds as unread", () => {
    held(drive(world({ landedAt: after, history: [{ commit: V1, landedAt: before, workflows: {} }] })), "approval-version", /ci\.yml is not a workflow file at/);
    const scripted = { ...WORKFLOWS, [CI]: HOSTED.replace("make test", "go run ./server/widget.go") };
    held(drive(world({ landedAt: after, history: [{ commit: V1, landedAt: before, workflows: scripted }] })), "approval-version", /it changes server\/widget\.go, which a trusted workflow's run: script names, in an older version/);
    held(drive(world({ landedAt: after, history: [{ commit: V1, landedAt: before }], commits: { [V1]: { parents: [], found: false } } })), "approval-unread", /no such commit/);
    held(drive(world({ landedAt: after, history: [{ commit: V1, landedAt: before, workflows: { ...WORKFLOWS, [CI]: null } }] })), "approval-unread", /could not be read/);
  });

  it("holds when the list of versions is cut, unread or longer than the bound, and for a run without a creation time", () => {
    held(drive(world({ historyComplete: false })), "approval-unread", /the list is not complete: there are more updates than were read/);
    held(drive(world({ failRead: "list-branch-versions" })), "approval-unread", /502/);
    const many = Array.from({ length: 7 }, (_, i) => ({ commit: sha(i + 1), landedAt: `2026-12-01T01:0${9 - i}:00Z`, workflows: WORKFLOWS }));
    held(drive(world({ landedAt: after, history: [...many, { commit: sha(99), landedAt: before, workflows: WORKFLOWS, github: "g-now" }] })), "approval-version", /has had 7 other versions of \.github\/ since .*, more than the 6 that are checked/);
    held(drive(world({ runs: [{ id: 11, createdAt: null }] })), "approval-version", /has no creation time and names no merge commit/);
    held(drive(world({ landedAt: after, history: [{ commit: V1, landedAt: "2026-12-01T01:00:00Z", workflows: WORKFLOWS, type: "force_push" }, { commit: V2, landedAt: before, workflows: WORKFLOWS }] })), "approval-unread", /force-pushed/);
  });

  it("leaves out versions older than the one the head itself holds, so a head just brought up to date is not held by the margin", () => {
    const history = [{ commit: V1, landedAt: before, workflows: bad }];
    approved(drive(world({ landedAt: "2026-11-30T23:58:00Z", history, mergeBase: BASE })));
    // The head holds only the older one: both stay.
    held(drive(world({ landedAt: "2026-11-30T23:58:00Z", history, mergeBase: V1 })), "approval-version", /self-hosted/);
  });

  it("holds when the head starts from a commit the base did not have yet when the run was created", () => {
    held(drive(world({ foreign: [FORK_POINT] })), "approval-version", /holds commits of main that are not shown to have landed when workflow run 11/);
    held(drive(world({ failRead: "compare-commits" })), "approval-unread", /starts from could not be read/);
  });

  it("the current version still has to pass, and is judged first", () => {
    const r = drive(world({ workflows: bad, landedAt: after, history: [{ commit: V1, landedAt: before, workflows: WORKFLOWS }] }));
    held(r, "approval-runner", /self-hosted runner \(on main\)/);
    expect(ids(r.jobs)).toEqual(["list-workflow-runs", "get-commit"]);
  });
});

describe("a run that names its merge commit: that version, exactly", () => {
  const M = "c".repeat(40);
  const run = (over: Partial<World> = {}, merge: string | string[] = M) => drive(world({ runs: [{ id: 11, merge }], landedAt: after, ...over }));
  const commit = (over: Section = {}) => ({ [M]: { parents: [V1, HEAD], workflows: WORKFLOWS, ...over } });

  it("reads the workflows at it, and no version of the base by landing time", () => {
    const r = run({ commits: commit() });
    approved(r);
    expect(ids(r.jobs)).toEqual(["list-workflow-runs", "get-commit", "get-commit", "compare-commits", "list-pull-files", "get-pull", "approve-workflow-run"]);
    expect(r.jobs[2]!.input).toMatchObject({ commit: M, directory: ".github/workflows" });
    expect(r.jobs[3]!.input).toMatchObject({ base: V1, head: "main" });
    // Merged into the base's current head: nothing to compare.
    expect(ids(run({ commits: commit({ parents: [BASE, HEAD] }) }).jobs)).not.toContain("compare-commits");
  });

  it("holds when its files fail though the base's pass, and the other way round", () => {
    held(run({ commits: commit({ workflows: bad }) }), "approval-version", /self-hosted runner \(at cccccccccccc, the merge commit workflow run 11 \(CI, .*\) uses\)/);
    held(run({ commits: commit(), workflows: bad }), "approval-runner", /on main/);
  });

  it("holds on wrong parents: another head, one parent, a base that is not the base branch's", () => {
    held(run({ commits: commit({ parents: [V1, OTHER] }) }), "approval-version", /is not the merge of aaaaaaaaaaaa into main \(its parents: ffffffffffff, bbbbbbbbbbbb\)/);
    held(run({ commits: commit({ parents: [HEAD] }) }), "approval-version", /is not the merge of/);
    held(run({ commits: commit(), foreign: [V1] }), "approval-version", /is not shown to be a commit of main \(diverged\)/);
  });

  it("holds when it cannot be read or is not one commit", () => {
    held(run({ commits: commit({ found: false }) }), "approval-unread", /no such commit/);
    held(run({ commits: commit({ complete: false }) }), "approval-unread", /not all of them/);
    held(run({ commits: commit() }, [M, V2]), "approval-version", /names 2 merge commits/);
  });

  it("a commit of another ref or repository is not taken for the merge: the landing times tell", () => {
    const r = drive(world({ runs: [{ id: 11, merge: M, ref: "refs/heads/main" }, { id: 12, merge: M, ref: "refs/pull/8/merge" }] }));
    approved(r, [11, 12]);
    expect(ids(r.jobs)).toContain("list-branch-versions");
  });

  it("judges each run by its own version", () => {
    const r = drive(world({ runs: [{ id: 11, merge: M }, { id: 12, path: LINT, name: "Lint" }], commits: { [M]: { parents: [BASE, HEAD], workflows: { ...WORKFLOWS, [LINT]: "on: pull_request\njobs:\n  lint:\n    runs-on: self-hosted\n" } } } }));
    approved(r, [11, 12]);
  });
});

describe("leftover waiting runs (§22.3)", () => {
  const PUBLISH = ".github/workflows/publish.yml";
  const two = (publish: string | null | undefined, over: Partial<World> = {}) => drive(world({ runs: [{ id: 11 }, { id: 12, path: PUBLISH, name: "Publish" }], workflows: { ...WORKFLOWS, [PUBLISH]: publish }, ...over }));

  it("one whose workflow lost its trigger, or is gone, is neither approved nor held on", () => {
    for (const publish of ["on:\n  push:\njobs: {}\n", undefined]) {
      const r = two(publish);
      approved(r);
      expect((r.state as { reason: string }).reason).toContain("1 waiting run(s) ignored, whose workflow main no longer runs for pull requests (.github/workflows/publish.yml)");
    }
    const alone = drive(world({ runs: [{ id: 12, path: PUBLISH }] }));
    expect(alone.state).toMatchObject({ kind: "done", outcome: "nothing-to-approve" });
    expect(ids(alone.jobs)).toEqual(["list-workflow-runs", "get-commit", "list-check-suites"]);
  });

  it("one with check runs of an earlier attempt, or whose suite is not read, counts as any other", () => {
    for (const r of [drive(world({ runs: [{ id: 12, path: PUBLISH, name: "Publish", said: 2 }] })), drive(world({ runs: [{ id: 12, path: PUBLISH, name: "Publish" }], failRead: "list-check-suites" }))]) held(r, "approval-workflow", /workflow run 12/);
  });

  it("one whose trigger is there, or cannot be read, holds as any run of a workflow that is not trusted", () => {
    for (const publish of ["on: [push, pull_request]\n", "on: pull_request_target\n", "on: &x push\n", null]) held(two(publish), "approval-workflow", /workflow run 12 \(Publish, .*\) is not one of the profile's ci\.trustedWorkflows/);
    held(two("on: push\n", { failRead: "get-commit" }), "approval-workflow", /workflow run 12/);
  });
});

describe("a fresh run (§22.2)", () => {
  const ci = { autoApprove: true, trustedWorkflows: [CI, LINT], approveWhen: "approved", freshRun: true };
  const merge = { enabled: true, reapproveBaseMerge: true };
  const profile = (c: Section = ci, more: Section = { merge }) => profileWith(c, [], more);
  const mine = { id: 1, user: "maintainer", state: "APPROVED", commitId: HEAD };
  const M = "c".repeat(40);
  /** The waiting run is pinned to an older version that fails; the base's current one passes, and GitHub's merge of it makes a new head whose run is fine. */
  const scene = (over: Partial<World> = {}): World => world({
    runs: [{ id: 11, merge: M }],
    runsAfter: [{ id: 21, merge: sha(50) }],
    landedAt: after,
    commits: { [M]: { parents: [V1, HEAD], workflows: bad }, [TEST_MERGE]: { parents: [BASE, HEAD] }, [NEW]: { parents: [HEAD, BASE] }, [sha(50)]: { parents: [BASE, NEW], workflows: WORKFLOWS } },
    reviews: [mine],
    reviewsAfter: [{ ...mine, state: "DISMISSED" }],
    dismissals: [{ reviewId: 1, state: "approved", dismissalCommitId: NEW }],
    ...over,
  });
  const go = (over: Partial<World> = {}, p = profile(), grants = { update: true, approve: true }, at = pull()) => drive(scene(over), p, true, at, false, grants);
  const wrote = (r: Driven) => ids(r.jobs).filter((id) => ["update-pull-branch", "approve-pull", "approve-workflow-run"].includes(id));
  /** Held on the head the run started from, with nothing written. */
  const heldBefore = (r: Driven, why: RegExp) => {
    held(r, "approval-version", why);
    expect(wrote(r)).toEqual([]);
    expect((r.state as { hold: { reason: string }; pull?: unknown }).hold.reason).toMatch(/self-hosted runner/);
    expect(r.state).not.toHaveProperty("pull");
  };
  /** Held on the new head: merged, then neither restored nor approved. */
  const heldAfter = (r: Driven, why: RegExp) => {
    held(r, "approval-version", why);
    expect(wrote(r)).toEqual(["update-pull-branch"]);
    expect(r.state).toMatchObject({ pull: { headSha: NEW } });
  };

  it("merges the base in, restores the maintainer's approval the push dismissed, and approves the new head's run", () => {
    const r = go();
    expect(r.state).toMatchObject({ kind: "done", outcome: "approved", fresh: true, reason: expect.stringMatching(/for a fresh run GitHub merged main into pull request #7 \(aaaaaaaaaaaa → dddddddddddd\); maintainer's approval of aaaaaaaaaaaa, .*is restored on it.*approved the 1 waiting workflow run\(s\) of dddddddddddd/) });
    expect(wrote(r)).toEqual(["update-pull-branch", "approve-pull", "approve-workflow-run"]);
    const input = (id: string) => r.jobs.find((j) => j.executorId.endsWith(id))!.input;
    expect(input("update-pull-branch")).toEqual({ owner: "acme", repo: "widget", number: 7, expectedHead: HEAD, method: "merge", idempotencyKey: "fresh-aaaaaaaaaaaa" });
    expect(input("approve-pull")).toMatchObject({ expectedHead: NEW, anchor: HEAD, body: expect.stringContaining("(merge.reapproveBaseMerge)") });
    expect(input("approve-workflow-run")).toMatchObject({ runId: 21, expectedHead: NEW });
    expect(r.jobs.every((j) => j.stageId === "approve" && j.onFailure === "return")).toBe(true);
    // The new head's runs are waited for before the reviews are read: GitHub has dismissed the approval by then.
    const order = ids(r.jobs);
    expect(r.jobs[order.lastIndexOf("list-workflow-runs")]!.input).toMatchObject({ headSha: NEW, waitMs: 120_000 });
    expect(order.lastIndexOf("list-workflow-runs")).toBeLessThan(order.lastIndexOf("list-pull-reviews"));
  });

  it("the validator's replay, which sees no grant, reads the same outcome from the same evidence", () => {
    for (const r of [go(), go({ diffs: { [NEW]: [{ path: "server/widget.go", status: "modified", previousPath: null, mode: "100644", previousMode: "100644", exactPatchId: "p2" }] } }), go({}, profile(), { update: false, approve: false })]) expect(approving(r.evidence, pull(), profile())).toMatchObject({ kind: r.state.kind, ...("outcome" in r.state ? { outcome: r.state.outcome } : {}), ...("hold" in r.state ? { hold: { id: r.state.hold.id } } : {}) });
  });

  it("an approval the repository did not dismiss stands, and a head without a run yet ends the run", () => {
    const stands = go({ reviewsAfter: [mine] });
    expect(stands.state).toMatchObject({ kind: "done", outcome: "approved", reason: expect.stringContaining("approval still stands") });
    expect(wrote(stands)).toEqual(["update-pull-branch", "approve-workflow-run"]);
    const none = go({ runsAfter: [] });
    expect(none.state).toMatchObject({ kind: "done", outcome: "no-runs", fresh: true });
    expect(wrote(none)).toEqual(["update-pull-branch", "approve-pull"]);
  });

  it("waits once more when the first wait failed or saw no run, before it reads whether the approval was dismissed", () => {
    for (const wait of ["none", "failed"] as const) {
      const r = go({ waits: [wait] });
      expect(r.state).toMatchObject({ kind: "done", outcome: "approved" });
      const order = ids(r.jobs).slice(ids(r.jobs).indexOf("update-pull-branch"));
      expect(order.filter((id) => id === "list-workflow-runs")).toHaveLength(2);
      expect(order.lastIndexOf("list-workflow-runs")).toBeLessThan(order.indexOf("list-pull-reviews"));
      expect(approving(r.evidence, pull(), profile())).toMatchObject({ kind: "done", outcome: "approved" });
    }
    held(go({ waits: ["failed", "failed"] }), "approval-unread", /its workflow runs could not be read/);
  });

  it("is off unless the profile asks for it, and never follows an update the run itself made", () => {
    heldBefore(go({}, profile({ ...ci, freshRun: false })), /self-hosted runner/);
    const afterUpdate = drive(scene(), profile(), true, pull(), true);
    held(afterUpdate, "approval-version", /self-hosted/);
    expect(wrote(afterUpdate)).toEqual([]);
  });

  it("without merge.reapproveBaseMerge, or without either grant, holds and says what is missing", () => {
    heldBefore(go({}, profile(ci, { merge: { enabled: true } })), /would dismiss the maintainer's approval, and merge\.reapproveBaseMerge, which restores it, is off/);
    heldBefore(go({}, profile(ci, { merge: { enabled: true, reapproveAfterUpdate: true } })), /merge\.reapproveBaseMerge/);
    for (const grants of [{ update: true, approve: false }, { update: false, approve: true }]) heldBefore(go({}, profile(), grants), /github\.pushTokenEnv.*github\.approveTokenEnv.*both are not granted/);
  });

  it("holds when the current version fails too, or the diff would hold anyway: a merge would not help", () => {
    const current = go({ workflows: bad });
    held(current, "approval-runner", /on main/);
    held(go({ files: [".github/workflows/ci.yml"] }), "approval-diff", /under \.github\//);
  });

  it("holds on a conflict, when edits are not allowed, on a draft or while a review is pending", () => {
    heldBefore(go({ pulls: [{ mergeable: false, mergeCommitSha: null }] }), /main conflicts with it/);
    heldBefore(go({}, profile(), undefined, pull({ maintainerCanModify: false })), /does not allow edits from maintainers/);
    heldBefore(go({ pulls: [{ draft: true }] }), /draft/);
    heldBefore(go({}, profile(ci, { merge, update: { skipWhileLabels: ["gl:code-review"] } }), undefined, pull({ labels: ["gl:code-review"] })), /a review is pending/);
    // GitHub computes the test merge in its own time.
    expect(go({ pulls: [{ mergeable: null, mergeCommitSha: null }, {}] }).state).toMatchObject({ outcome: "approved" });
    heldBefore(go({ pulls: [{ mergeable: null, mergeCommitSha: null }] }), /has not said whether the base merges/);
    expect(go({ head: OTHER }).state).toMatchObject({ kind: "done", outcome: "superseded" });
  });

  it("holds unless the maintainer's own approval is on this very head and nobody is against it", () => {
    heldBefore(go({ reviews: [{ ...mine, commitId: OTHER }] }), /theirs is of bbbbbbbbbbbb/);
    heldBefore(go({ reviews: [{ ...mine, user: "carol" }] }), /there is none/);
    heldBefore(go({ reviews: [{ ...mine, state: "DISMISSED" }] }), /there is none/);
    heldBefore(go({ reviews: [mine, { ...mine, id: 2, user: "carol", state: "CHANGES_REQUESTED" }] }), /carol requests changes/);
  });

  it("holds before the merge when GitHub's test merge changes anything else", () => {
    const other = [{ path: "server/widget.go", status: "modified", previousPath: null, mode: "100644", previousMode: "100644", exactPatchId: "p2" }];
    heldBefore(go({ diffs: { [TEST_MERGE]: other } }), /would not be exactly the same after the merge \(it differs in server\/widget\.go\)/);
    heldBefore(go({ commits: { ...scene().commits, [TEST_MERGE]: { parents: [BASE, OTHER] } } }), /could not be read as the merge of aaaaaaaaaaaa/);
  });

  it("with the merge queue, leaves a queued pull request alone, read right before the write", () => {
    const queued = profile(ci, { merge: { ...merge, via: "queue" } });
    heldBefore(go({ queueEntry: { state: "QUEUED", position: 1, enqueuedAt: after, enqueuer: "maintainer" } }, queued), /is in the merge queue/);
    const r = go({}, queued);
    expect(r.state).toMatchObject({ kind: "done", outcome: "approved" });
    expect(ids(r.jobs)[ids(r.jobs).indexOf("update-pull-branch") - 1]).toBe("list-queue-history");
  });

  it("after the merge, a changed diff or any other commit on the head: neither restored nor approved", () => {
    heldAfter(go({ diffs: { [NEW]: [{ path: "server/widget.go", status: "modified", previousPath: null, mode: "100644", previousMode: "100644", exactPatchId: "p2" }] } }), /its own diff is not exactly the same/);
    const commits = (parents: string[]) => ({ commits: { ...scene().commits, [NEW]: { parents } } });
    // The author's own "Update branch", or an attempt whose answer was lost: the same merge, but not shown to be this run's.
    heldAfter(go({ update: [{ outcome: "updated", sent: false }] }), /was found on the branch, not shown to be the merge this run asked for/);
    // Somebody else's merge with the same parents and text, and a file made executable on the way.
    heldAfter(go({ diffs: { [NEW]: [{ path: "server/widget.go", status: "modified", previousPath: null, mode: "100755", previousMode: "100644", exactPatchId: "p1" }] } }), /it differs in server\/widget\.go/);
    heldAfter(go(commits([OTHER, BASE])), /is not the merge of main into aaaaaaaaaaaa alone/);
    heldAfter(go(commits([HEAD])), /is not the merge/);
    heldAfter(go({ ...commits([HEAD, V3]), foreign: [V3] }), /is not shown to be a commit of main/);
  });

  it("restores only what its own merge dismissed: not a dismissal by hand or by another push, nor over a new decision", () => {
    heldAfter(go({ dismissals: [{ reviewId: 1, state: "approved", dismissalCommitId: null, message: "not yet" }] }), /dismissed by hand/);
    heldAfter(go({ dismissals: [{ reviewId: 1, state: "approved", dismissalCommitId: OTHER }] }), /by bbbbbbbbbbbb/);
    heldAfter(go({ dismissals: [] }), /no such dismissal/);
    heldAfter(go({ reviewsAfter: [{ ...mine, state: "DISMISSED" }, { ...mine, id: 3, state: "CHANGES_REQUESTED" }] }), /maintainer requests changes/);
    heldAfter(go({ reviewsAfter: [{ ...mine, state: "DISMISSED" }, { ...mine, id: 3, commitId: NEW }] }), /has decided again/);
  });

  it("the new head's run is judged as any: an older version there holds the new head, without another merge", () => {
    const r = go({ commits: { ...scene().commits, [sha(50)]: { parents: [BASE, NEW], workflows: bad } } });
    expect(r.state).toMatchObject({ kind: "hold", hold: { id: "approval-version" }, pull: { headSha: NEW } });
    expect(wrote(r)).toEqual(["update-pull-branch", "approve-pull"]);
  });

  it("each way the update can end", () => {
    for (const [outcome, why] of [["conflict", /reports a conflict/], ["refused", /refused the merge \(workflow permission\)/], ["reconciled", /already holds main's head/], ["requested", /new head was not seen yet/]] as const) {
      const r = go({ update: [{ outcome, error: "workflow permission" }] });
      held(r, "approval-version", why);
      expect(wrote(r)).toEqual(["update-pull-branch"]);
      expect(r.state).not.toHaveProperty("pull");
    }
    expect(go({ update: [{ outcome: "superseded" }] }).state).toMatchObject({ kind: "done", outcome: "superseded" });
    expect(go({ update: [{ outcome: "ambiguous", failure: "502" }] }).state).toMatchObject({ kind: "done", outcome: "approved" });
    expect(go({ update: [{ outcome: "ambiguous", failure: "502" }, { outcome: "ambiguous", failure: "503" }] }).state).toMatchObject({ kind: "failed", reason: expect.stringContaining("stayed unknown 2 times") });
  });

  it("each way the restored approval can end", () => {
    const refused = go({ approvePull: [{ outcome: "refused", error: "last pusher" }] });
    held(refused, "approval-version", /GitHub refused restoring the approval \(last pusher\)/);
    expect(go({ approvePull: [{ outcome: "stale" }] }).state).toMatchObject({ kind: "done", outcome: "superseded", fresh: true });
    expect(go({ approvePull: [{ outcome: "ambiguous", failure: "502" }, { outcome: "reconciled" }] }).state).toMatchObject({ kind: "done", outcome: "approved" });
    expect(go({ approvePull: [{ outcome: "ambiguous", failure: "502" }, { outcome: "ambiguous", failure: "502" }] }).state).toMatchObject({ kind: "failed" });
  });
});

describe("the pure parts", () => {
  const item = (commit: string, landedAt: string | null, github: string | null, type = "push"): BranchVersion => ({ commit, landedAt: landedAt === null ? undefined : Date.parse(landedAt), github, type });
  it("inForceAt and candidates", () => {
    const items = [item("d", "2026-12-04T00:00:00Z", "g2"), item("c", "2026-12-03T00:00:00Z", "g1"), item("b", "2026-12-02T00:00:00Z", "g1"), item("a", null, null)];
    const at = (t: string) => Date.parse(t);
    expect(inForceAt(items, at("2026-12-03T12:00:00Z"))).toBe(1);
    expect(inForceAt(items, at("2026-12-01T00:00:00Z"))).toBe(3);
    const runs = [{ path: "x", created: at("2026-12-03T12:00:00Z") }, { path: "y", created: at("2026-12-01T00:00:00Z") }];
    expect(candidates(items, runs, "g2")).toEqual([{ commit: "c", landedAt: at("2026-12-03T00:00:00Z"), paths: ["x", "y"] }, { commit: "a", landedAt: undefined, paths: ["y"] }]);
    expect(candidates(items, runs, "g2", 2).map((c) => c.commit)).toEqual(["c"]);
    expect(candidates(items, runs, undefined, 0).map((c) => c.commit)).toEqual(["d"]);
  });
  it("versionsOf takes only a whole list", () => {
    const row = { commit: "a", landedAt: "2026-12-01T00:00:00Z", type: "push", pathSha: "g" };
    const whole = { page: { complete: true } };
    expect(versionsOf({ items: [row], ...whole }).ok).toBe(true);
    for (const github of [undefined, { items: [row] }, { items: [], ...whole }, { items: [{ ...row, pathSha: undefined }], ...whole }, { items: [{ ...row, landedAt: null }, row], ...whole }]) expect(versionsOf(github).ok).toBe(false);
  });
  it("exactlySame tells whitespace, status, renames and files without a patch apart", () => {
    const f = { path: "a", status: "modified", previousPath: null, mode: "100644", previousMode: "100644", exactPatchId: "1" };
    const binary = { path: "b", status: "modified", previousPath: null, mode: "100644", previousMode: "100644", exactPatchId: null, blobSha: "x", additions: 0, deletions: 0 };
    expect(exactlySame([f, binary], [binary, f])).toEqual({ same: true });
    for (const other of [{ ...f, exactPatchId: "2" }, { ...f, status: "added" }, { ...f, previousPath: "z" }, { ...f, mode: "100755" }, { ...f, previousMode: "100755" }]) expect(exactlySame([f], [other])).toEqual({ same: false, reason: "it differs in a" });
    expect(exactlySame([binary], [{ ...binary, blobSha: "y" }]).same).toBe(false);
    expect(exactlySame([binary], [{ ...binary, additions: 1 }]).same).toBe(false);
    expect(exactlySame([f], [f, binary]).same).toBe(false);
    for (const unknown of [{ ...f, mode: null }, { ...f, previousMode: null }]) expect(exactlySame([unknown], [unknown]).same).toBe(false);
    expect(exactlySame([{ ...f, status: "removed", mode: null }], [{ ...f, status: "removed", mode: null }]).same).toBe(true);
    expect(exactlySame([{ ...binary, blobSha: null }], [{ ...binary, blobSha: null }])).toEqual({ same: false, reason: "the diff of b cannot be told apart" });
  });
});

it("an answer to another question is not taken for Approve's own: a supervisor's read of another pull request, repository or commit in the same node", () => {
  const files = (items: Section[], number: number, repo = "widget"): Section => ({ query: { owner: "acme", repo, number, perPage: 100 }, items, page: { complete: true } });
  const ours = world({ files: [".github/workflows/ci.yml"] });
  for (const github of [files([{ path: "README.md", previousPath: null }], 8), files([{ path: "README.md", previousPath: null }], 7, "other")]) held(drive({ ...ours, intruder: { executorId: "graphloom.github/list-pull-files", github } }), "approval-diff", /\.github/);
  // A filtered list of the same head's runs is not the list of them.
  const filtered = { query: { owner: "acme", repo: "widget", headSha: HEAD, event: "push", perPage: 100 }, items: [], totalCount: 0, page: { complete: true } };
  approved(drive(world({ intruder: { executorId: "graphloom.github/list-workflow-runs", github: filtered } })));
  const other = { query: { owner: "acme", repo: "widget", branch: "release", directory: ".github/workflows" }, item: { found: true, sha: OTHER, parents: [], parentCount: 0, directory: { path: ".github/workflows", complete: true, files: [] } } };
  approved(drive(world({ intruder: { executorId: "graphloom.github/get-commit", github: other } })));
});
