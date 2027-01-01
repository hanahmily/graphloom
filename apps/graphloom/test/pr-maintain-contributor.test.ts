// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's contributor loop end to end (docs/design-pr-maintain.md §13): Describe, Update, Approve, Merge, Route, Re-review and Hold.
 * The merge queue, the changelog merge, re-approval, CI triage and the sweep of run shapes are the files beside it.
 */
import { describe, expect, it } from "vitest";
import { createController, loadRunState } from "@graphloom/controller";
import type { FakeCommit, FakeGitHub, FakePull, FakeReview, FakeReviewComment } from "@graphloom/executor-github/testing";
import { HEAD, CI_WORKFLOW, run, losesApproval, LOST_TEXT, APPROVERS, lostCases, lostProfile, lostReviews, writes, pr, comments, approvedHead, clean } from "./pr-maintain-contributor.js";

describe("pr-maintain's contributor loop (holds: label)", () => {
  it("describes a contributor's pull request from the issue it closes: its kind label, an area label and its milestone; nothing awaits approval", async () => {
    const { report, github } = await run("prc-describe");
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "nothing-to-approve", nothingToDeliver: true });
    expect(pr(github).labels).toEqual(["bug", "area/server"]);
    expect(pr(github).milestone).toBe(1);
    expect(report.blocker).toContain("bug: the kind of issue #3, which it closes (routing)");
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "approve"]);
    // No local command ran and no agent: the contributor's code is never executed here.
    expect(state.evidence.some((e) => e.kind === "command" && (e.payload as { environment?: unknown }).environment === undefined)).toBe(false);
    // Nor was an environment checked or prepared, and no toolchain pinned: the definition declares none.
    expect(state.definition.environment).toBeUndefined();
    expect(state.definition.toolchains).toBeUndefined();
    expect(state.toolchains).toBeUndefined();
    expect(state.evidence.some((e) => (e.payload as { environment?: unknown } | undefined)?.environment !== undefined)).toBe(false);
    // Writes went out on the write token, never the push token.
    expect(writes(github).every((r) => r.authorization === "Bearer write-token")).toBe(true);
  }, 120_000);

  it("records Describe's write GitHub refused (403, 422) and goes on: the run ends with its normal outcome, so the loop is not held", async () => {
    const { report, github } = await run("prc-refused", { refuse: [["POST", "/repos/acme/widget/issues/7/labels", 403], ["PATCH", "/repos/acme/widget/issues/7", 422]] });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("nothing-to-approve");
    expect(report.blocker).toContain("the labels bug, area/server could not be added");
    expect(report.blocker).toContain("the milestone 0.8.0 could not be set");
    expect(pr(github).labels ?? []).toEqual([]);
    expect(pr(github).milestone ?? null).toBeNull();
    const state = await loadRunState(report.stateDir);
    // No recovery episode: each failure came back to the graph as its job's result, once, and was not tried again.
    expect(state.recoveryEpisodeId).toBeUndefined();
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "approve"]);
    const returned = state.evidence.flatMap((e) => (e.payload as { executorFailure?: { returned?: boolean } } | undefined)?.executorFailure ?? []);
    expect(returned).toEqual([expect.objectContaining({ returned: true, effects: "none" }), expect.objectContaining({ returned: true, effects: "none" })]);
    expect(writes(github).map((r) => r.method)).toEqual(["POST", "PATCH"]);
  }, 120_000);

  it("keeps an accepted Describe's recorded failure across a resume: a later stop in Hold resumes into Hold, not into Describe again", async () => {
    // Describe's labels are refused (returned, recorded); Hold's comment is refused too, which stops the run (no supervisor).
    const { report, github, runner } = await run("prc-resume", { pull: { mergeable: "CONFLICTING", mergeState: "DIRTY" }, refuse: [["POST", "/repos/acme/widget/issues/7/labels", 403], ["POST", "/repos/acme/widget/issues/7/comments", 403]] });
    expect(report.status).toBe("stopped");
    expect((await loadRunState(report.stateDir)).receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe"]);
    const resumed = await createController().resume({ runRef: report.stateDir, runner });
    expect(resumed, `${resumed.stopReason}: ${resumed.blocker}`).toMatchObject({ status: "succeeded" });
    expect(resumed.outcome?.label).toBe("held");
    expect(resumed.blocker).toContain("could not be added");
    // Describe's refused write was not tried again; Hold's comment was, and no label was ever written.
    expect(pr(github).labels ?? []).toEqual([]);
    expect(comments(github)).toHaveLength(1);
  }, 180_000);

  it("never returns a label write whose outcome is unknown (a 5xx the re-read does not settle): it takes the failure path, a stop without a supervisor", async () => {
    const { report, github } = await run("prc-unknown", { refuse: [["POST", "/repos/acme/widget/issues/7/labels", 502]] });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toMatch(/^job failed: label outcome unknown/);
    expect(pr(github).labels ?? []).toEqual([]);
  }, 120_000);

  it("never overwrites a person: a kind label and a milestone already set are kept, and nothing is written", async () => {
    const { report, github } = await run("prc-human", { pull: { labels: ["enhancement"], milestone: 2 }, files: ["cmd/main.go"] });
    expect(report.outcome?.label).toBe("nothing-to-approve");
    expect(pr(github).labels).toEqual(["enhancement"]);
    expect(pr(github).milestone).toBe(2);
    expect(writes(github)).toEqual([]);
  }, 120_000);

  it("ends a documents-only pull request at Describe, labelled documentation, even when it conflicts", async () => {
    const { report, github } = await run("prc-docs", { files: ["docs/design/widget.md"], pull: { body: "A design.", mergeable: "CONFLICTING", mergeState: "DIRTY" } });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("documents-only");
    expect(pr(github).labels).toEqual(["documentation"]);
    // milestone.default, since it closes no issue.
    expect(pr(github).milestone).toBe(2);
    expect(pr(github).labels).not.toContain("gl:needs-maintainer");
  }, 120_000);

  it("holds a conflicting pull request with one comment and no label; the run succeeds, so the loop is not held; a second run comments no more", async () => {
    const { report, github } = await run("prc-conflict", { pull: { mergeable: "CONFLICTING", mergeState: "DIRTY" } });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("held");
    expect(github.labels).not.toContain("gl:needs-maintainer");
    expect(pr(github).labels).toEqual(expect.arrayContaining(["bug", "area/server"]));
    expect(pr(github).labels).not.toContain("gl:needs-maintainer");
    expect(comments(github)).toHaveLength(1);
    expect(comments(github)[0]!.body).toContain("conflicts with its base branch main");
    expect(comments(github)[0]!.body).toContain(`graphloom-pr-maintain-hold: ${HEAD.slice(0, 12)} conflict`);
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "hold"]);
    const again = await run("prc-conflict-2", {}, github);
    expect(again.report.outcome?.label).toBe("held");
    expect(comments(github)).toHaveLength(1);
  }, 180_000);

  it("has GitHub update a behind pull request about to merge (gl:review-passed) by merge: 202, then the new head", async () => {
    // No workflow run of the new head appears within the (here short) wait: the run ends `updated`, as before, and nothing is approved.
    const { report, github } = await run("prc-update", { githubTimeoutMs: 1_000, pull: { labels: ["bug", "gl:review-passed"], milestone: 1, mergeState: "BEHIND", updateDelayReads: 1 } });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("updated");
    expect(writes(github).some((r) => r.path.endsWith("/approve"))).toBe(false);
    expect(pr(github).headSha).not.toBe(HEAD);
    const put = github.requests.filter((r) => r.method === "PUT");
    expect(put.map((r) => r.path)).toEqual(["/repos/acme/widget/pulls/7/update-branch"]);
    // The push package's token, never the write token.
    expect(put[0]!.authorization).toBe("Bearer push-token");
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "update", "approve"]);
  }, 120_000);

  describe("an update goes on to Approve in the same run (docs/design-pr-maintain.md §13.7)", () => {
    const due = { labels: ["bug", "gl:review-passed"], milestone: 1, mergeState: "BEHIND", updateDelayReads: 1 };
    const trusted = {
      ci: { autoApprove: true, trustedWorkflows: [CI_WORKFLOW] },
      baseFiles: [{ path: CI_WORKFLOW, ref: "main", content: "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: go test ./...\n" }],
    };
    const ci = (id: number, more: Record<string, unknown> = {}) => ({ id, name: "CI", path: CI_WORKFLOW, ...more });
    const approvalsOf = (g: FakeGitHub) => writes(g).filter((r) => r.path.endsWith("/approve")).map((r) => r.path);

    it("approves the runs the new head starts, which appear after one poll, bound to the new head, with the write token", async () => {
      const { report, github } = await run("prc-update-approve", { ...trusted, pull: { ...due, updateRuns: [ci(601), ci(602)], updateRunsDelayReads: 1 }, workflowRuns: [{ id: 501, name: "CI", path: CI_WORKFLOW, headSha: HEAD }] });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "approved", nothingToDeliver: true });
      expect(pr(github).headSha).not.toBe(HEAD);
      expect(approvalsOf(github)).toEqual(["/repos/acme/widget/actions/runs/601/approve", "/repos/acme/widget/actions/runs/602/approve"]);
      // The old head's run is left alone; the update used the push token, the approvals the write token.
      expect(github.workflowRuns.find((r) => r.id === 501)!.status).toBeUndefined();
      expect(github.requests.filter((r) => r.method === "PUT").map((r) => r.authorization)).toEqual(["Bearer push-token"]);
      expect(writes(github).filter((r) => r.path.endsWith("/approve")).map((r) => r.authorization)).toEqual(["Bearer write-token", "Bearer write-token"]);
      expect(github.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "update", "approve"]);
      expect(comments(github)).toEqual([]);
    }, 120_000);

    it("runs that start on their own (not waiting) are not approved: the run ends nothing-to-approve", async () => {
      const { report, github } = await run("prc-update-running", { ...trusted, pull: { ...due, updateRuns: [ci(601, { status: "in_progress", conclusion: null })] } });
      expect(report.outcome?.label).toBe("nothing-to-approve");
      expect(approvalsOf(github)).toEqual([]);
    }, 120_000);

    it("a pull request that moved again after the update ends superseded, approving nothing", async () => {
      const { report, github } = await run("prc-update-moved-again", { ...trusted, pull: { ...due, updateRuns: [ci(601)], updateRunsThenPush: true } });
      expect(report.outcome?.label).toBe("superseded");
      expect(approvalsOf(github)).toEqual([]);
      expect(comments(github)).toEqual([]);
    }, 120_000);

    it("holds, naming the condition, when the trust policy refuses the new head's runs, and approves nothing", async () => {
      const { report, github } = await run("prc-update-untrusted", { ...trusted, pull: { ...due, updateRuns: [ci(601), ci(602, { event: "pull_request_target" })] } });
      expect(report.outcome?.label).toBe("held");
      expect(comments(github)[0]!.body).toContain("triggered by pull_request_target");
      expect(comments(github)[0]!.body).toContain(pr(github).headSha!.slice(0, 12));
      expect(approvalsOf(github)).toEqual([]);
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "update", "approve", "hold"]);
    }, 120_000);

    it("holds when the profile does not enable approving: the new head's waiting runs are the maintainer's", async () => {
      const { report, github } = await run("prc-update-autoapprove-off", { baseFiles: [{ path: CI_WORKFLOW, content: "on: pull_request\n" }], pull: { ...due, updateRuns: [ci(601)] } });
      expect(report.outcome?.label).toBe("held");
      expect(comments(github)[0]!.body).toContain("ci.autoApprove is off");
      expect(approvalsOf(github)).toEqual([]);
    }, 120_000);
  });

  it("holds when GitHub's update reports a conflict, ends superseded when the head moved just before it, and never retries either", async () => {
    const due = { labels: ["bug", "gl:review-passed"], milestone: 1, mergeState: "BEHIND" };
    const conflict = await run("prc-update-conflict", { pull: { ...due, updateBranch: "conflict" } });
    expect(conflict.report.outcome?.label).toBe("held");
    expect(comments(conflict.github)[0]!.body).toContain("GitHub's branch update reports a conflict");
    expect(conflict.github.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    const moved = await run("prc-update-moved", { pull: { ...due, updateBranch: "mismatch" } });
    expect(moved.report.outcome?.label).toBe("superseded");
    expect(moved.github.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    expect(comments(moved.github)).toEqual([]);
  }, 180_000);

  it("holds without writing the branch when updating is not enabled (no push grant), or the fork does not allow maintainers' edits", async () => {
    const due = { labels: ["bug", "gl:review-passed"], milestone: 1, mergeState: "BEHIND" };
    const noGrant = await run("prc-no-grant", { pull: due, push: false });
    expect(noGrant.report, `${noGrant.report.stopReason}: ${noGrant.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(noGrant.report.outcome?.label).toBe("held");
    expect(noGrant.report.blocker).toContain("updating branches is not enabled");
    expect(noGrant.github.requests.some((r) => r.method === "PUT")).toBe(false);
    const locked = await run("prc-no-edits", { pull: { ...due, maintainerCanModify: false } });
    expect(locked.report.outcome?.label).toBe("held");
    expect(comments(locked.github)[0]!.body).toContain("does not allow edits from maintainers");
    expect(locked.github.requests.some((r) => r.method === "PUT")).toBe(false);
  }, 180_000);

  it("holds a pull request whose runs await approval while ci.autoApprove is off, for the maintainer to approve in GitHub", async () => {
    const { report, github } = await run("prc-approval", { baseFiles: [{ path: CI_WORKFLOW, content: "on: pull_request\n" }], pull: { checkSuites: [{ status: "completed", conclusion: "action_required" }] }, workflowRuns: [{ id: 501, name: "CI", path: CI_WORKFLOW, headSha: HEAD }] });
    expect(report.outcome?.label).toBe("held");
    expect(comments(github)[0]!.body).toContain("wait for a maintainer's approval");
    expect(comments(github)[0]!.body).toContain("ci.autoApprove is off");
    expect(writes(github).some((r) => r.path.endsWith("/approve"))).toBe(false);
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "approve", "hold"]);
  }, 120_000);

  it("approves a contributor's waiting pull_request runs under the trust policy: trusted workflow on GitHub-hosted runners at the base, no protected change, bound to the head", async () => {
    const { report, github } = await run("prc-approve", {
      ci: { autoApprove: true, trustedWorkflows: [CI_WORKFLOW] },
      workflowRuns: [{ id: 501, name: "CI", path: CI_WORKFLOW, headSha: HEAD }, { id: 502, name: "CI", path: CI_WORKFLOW, headSha: "c".repeat(40) }],
      baseFiles: [{ path: CI_WORKFLOW, ref: "main", content: "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: go test ./...\n" }],
    });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "approved", nothingToDeliver: true });
    // The run of another head (502) is left alone: still waiting.
    expect(github.workflowRuns.map((r) => [r.id, r.status ?? "completed", r.conclusion === undefined ? "action_required" : r.conclusion])).toEqual([[501, "queued", null], [502, "completed", "action_required"]]);
    expect(writes(github).filter((r) => r.path.endsWith("/approve")).map((r) => r.path)).toEqual(["/repos/acme/widget/actions/runs/501/approve"]);
    expect(comments(github)).toEqual([]);
  }, 120_000);

  it("never approves a pull_request_target run: it holds, naming the condition, and writes no approval", async () => {
    const { report, github } = await run("prc-approve-target", {
      ci: { autoApprove: true, trustedWorkflows: [CI_WORKFLOW] },
      workflowRuns: [{ id: 501, name: "CI", path: CI_WORKFLOW, headSha: HEAD }, { id: 503, name: "Label", event: "pull_request_target", path: CI_WORKFLOW, headSha: HEAD }],
      baseFiles: [{ path: CI_WORKFLOW, ref: "main", content: "jobs:\n  test:\n    runs-on: ubuntu-latest\n" }],
    });
    expect(report.outcome?.label).toBe("held");
    expect(comments(github)[0]!.body).toContain("triggered by pull_request_target");
    expect(writes(github).some((r) => r.path.endsWith("/approve"))).toBe(false);
  }, 120_000);

  it("holds a fork's conflicting pull request that changes the changelog when its author does not allow maintainers' edits, before fetching anything", async () => {
    const { report, github } = await run("prc-fork-changelog", { pull: { mergeable: "CONFLICTING", mergeState: "DIRTY", maintainerCanModify: false }, files: ["server/widget.go", "CHANGES.md"] });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("held");
    expect(comments(github)[0]!.body).toContain("does not allow edits from maintainers");
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "hold"]);
  }, 120_000);

  it("classifies a pull request that closes no issue: the scripted classifier's high-confidence kind label is added, read only and confined", async () => {
    const { report, github, agentJobs } = await run("prc-classify", {
      classify: { harness: "claude-code", model: "haiku" },
      pull: { body: "Copies the value before projecting it.", title: "Do not mutate the shared value" },
      classifier: { label: "bug", confidence: "high", reason: "it corrects a mutation" },
    });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(agentJobs).toHaveLength(1);
    expect(agentJobs[0]).toMatchObject({ kind: "agent", readOnly: true, resultSchema: "pr-classification-v1", confinement: { kind: "bwrap", mask: [], binds: [] }, input: { harness: "claude-code", harnessOptions: { model: "haiku" } } });
    expect(pr(github).labels).toContain("bug");
  }, 120_000);

  it("labels a feat(query): pull request enhancement from its title: the classifier is never called", async () => {
    const { report, github, agentJobs } = await run("prc-title-kind", {
      classify: { harness: "claude-code", model: "haiku" },
      pull: { body: "Streams groups.", title: "feat(query): stream multi-group merge incrementally" },
      issues: [],
      classifier: { label: "bug", confidence: "high", reason: "must not be asked" },
    });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(agentJobs).toHaveLength(0);
    expect(pr(github).labels).toContain("enhancement");
    expect(pr(github).labels ?? []).not.toContain("bug");
    expect(report.blocker).toContain("enhancement: the title's conventional-commit type feat");
  }, 120_000);

  const MERGE = { enabled: true, summarizer: { harness: "claude-code", model: "haiku" } };

  it("merges an approved clean pull request with green checks: the summarizer's message plus the graph's trailers, squash, at the judged head", async () => {
    const { report, github, agentJobs } = await run("prc-merge", {
      merge: MERGE, mergeToken: true, reviews: approvedHead, pull: clean, labels: ["bug", "enhancement", "documentation", "area/server", "gl:review-passed"],
      classifier: { subject: "fix(widget): copy the shared value", body: "Query mutated the shared value.\nIt now builds a copy." },
    });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "merged" });
    expect(agentJobs[0]).toMatchObject({ kind: "agent", readOnly: true, resultSchema: "pr-commit-message-v1", confinement: { kind: "bwrap", mask: [], binds: [] } });
    expect(github.merges).toEqual([{ number: 7, method: "squash", sha: HEAD, title: "fix(widget): copy the shared value (#7)", message: "Query mutated the shared value.\nIt now builds a copy.\n\nFixes #3" }]);
    expect(pr(github).labels).toContain("gl:review-passed");
  }, 120_000);

  it("never merges when the maintainer approved an older head, a check suite is pending, or the runner has no merge token", async () => {
    const stale = await run("prc-merge-stale", { merge: MERGE, mergeToken: true, reviews: [{ ...approvedHead[0]!, commitId: "b".repeat(40) }], pull: clean, classifier: "fail" });
    expect(stale.github.merges).toEqual([]);
    const pending = await run("prc-merge-pending", { merge: MERGE, mergeToken: true, reviews: approvedHead, pull: { ...clean, checkSuites: [{ status: "in_progress", conclusion: null }] }, classifier: "fail" });
    expect(pending.github.merges).toEqual([]);
    const ungranted = await run("prc-merge-ungranted", { merge: { enabled: true }, reviews: approvedHead, pull: clean });
    expect(ungranted.report.outcome).toMatchObject({ label: "merge-ready" });
    expect(ungranted.github.merges).toEqual([]);
  }, 240_000);

  it("merge.dryRun composes the message and merges nothing", async () => {
    const { report, github } = await run("prc-merge-dry", { merge: { ...MERGE, dryRun: true }, mergeToken: true, reviews: approvedHead, pull: clean, classifier: { subject: "fix(widget): copy it", body: "" } });
    expect(report.outcome).toMatchObject({ label: "merge-dry-run" });
    expect(github.merges).toEqual([]);
  }, 120_000);

  const ROUTE = { enabled: true };
  const greenCi: Partial<FakePull> = { labels: ["bug"], checkSuites: [{ status: "completed", conclusion: "success" }], commitStatuses: [{ context: "ci/legacy", state: "success" }] };
  const stageOf = (g: FakeGitHub): string[] => (pr(g).labels ?? []).filter((l) => l.startsWith("gl:"));

  it("routes a fix with green CI to gl:code-review, with one guarded label write and nothing else written for routing", async () => {
    const { report, github } = await run("prc-route-fix", { route: ROUTE, pull: greenCi });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "routed" });
    expect(stageOf(github)).toEqual(["gl:code-review"]);
    expect(pr(github).labels).toContain("bug");
    expect(writes(github).filter((r) => r.method === "PUT" && r.path.endsWith("/issues/7/labels"))).toHaveLength(1);
  }, 120_000);

  it("routes a feature to gl:intake-review, even with a fix label too", async () => {
    const { report, github } = await run("prc-route-feature", { route: ROUTE, pull: { ...greenCi, labels: ["bug", "enhancement"] } });
    expect(report.outcome).toMatchObject({ label: "routed" });
    expect(stageOf(github)).toEqual(["gl:intake-review"]);
  }, 120_000);

  it("red CI moves it to gl:awaiting-author with one comment naming the marker; a second run adds no comment", async () => {
    const first = await run("prc-route-red", { route: ROUTE, pull: { ...greenCi, checkSuites: [{ status: "completed", conclusion: "failure" }] } });
    expect(first.report.outcome).toMatchObject({ label: "routed" });
    expect(stageOf(first.github)).toEqual(["gl:awaiting-author"]);
    const hold = comments(first.github).filter((c) => c.body.includes("graphloom-triage-hold"));
    expect(hold).toHaveLength(1);
    expect(hold[0]!.body).toContain(`graphloom-triage-hold: ${HEAD} ci-red`);
    const second = await run("prc-route-red-again", { route: ROUTE, pull: {} }, first.github);
    expect(second.report.outcome).toMatchObject({ label: "route-waiting" });
    expect(comments(first.github).filter((c) => c.body.includes("graphloom-triage-hold"))).toHaveLength(1);
  }, 240_000);

  it("a behind head with no update due is routed when CI is green; red, it is left alone, with no label and no comment (#579)", async () => {
    const approvedScope = { route: ROUTE, maintain: { update: { scope: "approved" } } };
    const green = await run("prc-route-behind", { ...approvedScope, pull: { ...greenCi, mergeState: "BEHIND" } });
    expect(green.report, `${green.report.stopReason}: ${green.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(green.report.outcome).toMatchObject({ label: "routed" });
    expect(stageOf(green.github)).toEqual(["gl:code-review"]);
    // The branch is not updated: the review pins the head it was asked for.
    expect(pr(green.github).headSha).toBe(HEAD);
    const red = await run("prc-route-behind-red", { ...approvedScope, pull: { ...greenCi, mergeState: "BEHIND", checkSuites: [{ status: "completed", conclusion: "failure" }] } });
    expect(red.report.outcome).toMatchObject({ label: "route-waiting" });
    expect(red.report.blocker).toContain("the failure may come from the old base");
    expect(stageOf(red.github)).toEqual([]);
    expect(comments(red.github)).toEqual([]);
  }, 240_000);

  it("documents-only is not routed and gets no label, without reading CI", async () => {
    const { report, github } = await run("prc-route-docs", { route: ROUTE, files: ["docs/design/x.md"], pull: { labels: [] } });
    expect(report.outcome).toMatchObject({ label: "route-waiting" });
    expect(stageOf(github)).toEqual([]);
    expect(github.requests.some((r) => r.path.includes("/check-suites"))).toBe(false);
  }, 120_000);

  it("waits with CI pending and writes no stage label; disabled or dry, it writes none either", async () => {
    const pending = await run("prc-route-pending", { route: ROUTE, pull: { ...greenCi, checkSuites: [{ status: "in_progress", conclusion: null }] } });
    expect(pending.report.outcome).toMatchObject({ label: "route-waiting" });
    expect(stageOf(pending.github)).toEqual([]);
    const off = await run("prc-route-off", { pull: greenCi });
    expect(stageOf(off.github)).toEqual([]);
    expect(off.report.outcome).toMatchObject({ label: "nothing-to-approve" });
    const dry = await run("prc-route-dry", { route: { enabled: true, dryRun: true }, pull: greenCi });
    expect(dry.report.outcome).toMatchObject({ label: "route-dry-run" });
    expect(stageOf(dry.github)).toEqual([]);
  }, 300_000);

  it("route.includeAuthor false: a run on the maintainer's own pull request ends with no stage label and no comment, green, red with nothing to rerun, or a re-review check (§15.8)", async () => {
    const own = { maintain: { loop: { author: "maintainer", includeAuthor: true } }, route: { enabled: true, includeAuthor: false, reReview: { enabled: true } } };
    const mine = { ...greenCi, author: "Maintainer" };
    // Listed for its missing milestone: Describe sets it, and the run ends in Route.
    const green = await run("prc-own-green", { ...own, pull: mine });
    expect(green.report, `${green.report.stopReason}: ${green.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(green.report.outcome).toMatchObject({ label: "route-waiting" });
    expect(green.report.blocker).toContain("route.includeAuthor");
    expect(pr(green.github).milestone).toBe(1);
    const red = await run("prc-own-red", { ...own, ci: { triage: { enabled: true } }, pull: { ...mine, checkSuites: [{ status: "completed", conclusion: "failure" }] } });
    expect(red.report, `${red.report.stopReason}: ${red.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(red.report.outcome).toMatchObject({ label: "route-waiting" });
    const asked = await run("prc-own-rereview", { ...own, reReviewCheck: true, pull: mine });
    expect(asked.report.outcome).toMatchObject({ label: "re-review-waiting" });
    for (const { github } of [green, red, asked]) {
      expect(stageOf(github)).toEqual([]);
      expect(comments(github)).toEqual([]);
    }
  }, 360_000);

  it("route.intakeFirst routes a fix to gl:intake-review too (docs/design-pr-maintain.md §17.1)", async () => {
    const { report, github } = await run("prc-route-intake-first", { route: { enabled: true, intakeFirst: true }, pull: greenCi });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "routed" });
    expect(stageOf(github)).toEqual(["gl:intake-review"]);
  }, 120_000);

  describe("the review pipeline: a clean review advances the pull request, the cap holds it (docs/design-pr-maintain.md §17)", () => {
    const clean = (graph: "intake" | "code"): FakeReview[] => [{ id: 1, user: "maintainer", state: "COMMENTED", commitId: HEAD, comments: [], body: `${graph === "intake" ? "Intake review: no open items" : "Review passed"}\n<!-- graphloom-${graph === "intake" ? "intake-" : ""}review: ${HEAD} 42 -->\n` }];
    const own: FakeCommit[] = [{ sha: HEAD, parents: ["0".repeat(40)], message: "fix: the widget", author: "contributor", committedDate: "2026-09-01T00:00:00Z" }];
    const adv = (extra: Record<string, unknown> = {}) => ({ advance: { enabled: true, ...extra } });
    const base = { reReviewCheck: true, pull: greenCi, commits: own };

    it("a clean intake review of the head adds gl:code-review, one guarded label write", async () => {
      const { report, github } = await run("prc-advance-intake", { ...base, reviews: clean("intake"), route: adv() });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "advanced" });
      expect(stageOf(github)).toEqual(["gl:code-review"]);
      expect(writes(github).filter((r) => r.method === "PUT" && r.path.endsWith("/issues/7/labels"))).toHaveLength(1);
    }, 120_000);

    it("a behind head advances too under update.scope approved (#579)", async () => {
      const { report, github } = await run("prc-advance-behind", { ...base, pull: { ...greenCi, mergeState: "BEHIND" }, maintain: { update: { scope: "approved" } }, reviews: clean("intake"), route: { enabled: true, ...adv() } });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "advanced" });
      expect(stageOf(github)).toEqual(["gl:code-review"]);
      expect(pr(github).headSha).toBe(HEAD);
    }, 120_000);

    it("a clean code review adds gl:review-passed and nothing approves", async () => {
      const { report, github } = await run("prc-advance-code", { ...base, reviews: clean("code"), route: adv() });
      expect(report.outcome).toMatchObject({ label: "advanced" });
      expect(stageOf(github)).toEqual(["gl:review-passed"]);
      expect(writes(github).filter((r) => /\/reviews$/.test(r.path))).toEqual([]);
    }, 120_000);

    it("a dry run writes nothing, and with advance off a clean review moves nothing", async () => {
      const dry = await run("prc-advance-dry", { ...base, reviews: clean("intake"), route: adv({ dryRun: true }) });
      expect(dry.report.outcome).toMatchObject({ label: "advance-dry-run" });
      expect(stageOf(dry.github)).toEqual([]);
      const off = await run("prc-advance-off", { ...base, reviews: clean("intake"), route: { reReview: { enabled: true } } });
      expect(off.report.outcome).toMatchObject({ label: "re-review-waiting" });
      expect(stageOf(off.github)).toEqual([]);
    }, 240_000);

    it("at the round cap the pull request is held with gl:awaiting-author and one comment, written once", async () => {
      const REVIEWED = "b".repeat(40);
      const open = (id: number): FakeReview => ({ id, user: "maintainer", state: "COMMENTED", commitId: REVIEWED, comments: [], body: `Changes requested: 1 open\n<!-- graphloom-intake-review: ${REVIEWED} ${id} -->\n\nWhat is the cache for?\n\n<!-- graphloom-finding: Q2 -->` });
      const commits: FakeCommit[] = [{ sha: REVIEWED, parents: ["0".repeat(40)], message: "feat: x", author: "contributor", committedDate: "2026-09-01T00:00:00Z" }, { sha: HEAD, parents: [REVIEWED], message: "fix: more", author: "contributor", committedDate: "2026-09-06T00:00:00Z" }];
      const first = await run("prc-cap", { reReviewCheck: true, pull: greenCi, reviews: [open(1), open(2), open(3)], commits, route: { reReview: { enabled: true } } });
      expect(first.report, `${first.report.stopReason}: ${first.report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(first.report.outcome).toMatchObject({ label: "round-cap" });
      expect(stageOf(first.github)).toEqual(["gl:awaiting-author"]);
      expect(writes(first.github).filter((r) => r.method === "POST" && r.path.endsWith("/issues/7/comments"))).toHaveLength(1);
      const again = await run("prc-cap-again", { reReviewCheck: true, pull: {}, reviews: [open(1), open(2), open(3)], commits, route: { reReview: { enabled: true } } }, first.github);
      expect(again.report.outcome).toMatchObject({ label: "round-cap" });
      expect(writes(again.github).filter((r) => r.method === "POST" && r.path.endsWith("/issues/7/comments"))).toHaveLength(1);
    }, 240_000);
  });

  describe("route.reReview asks for a re-review once the author answered the review's open items (docs/design-pr-maintain.md §16)", () => {
    const REVIEWED = "b".repeat(40);
    const reReview = (extra: Record<string, unknown> = {}) => ({ reReview: { enabled: true, ...extra } });
    // GraphLoom's code review of the older head, as the maintainer's account: F1 inline (the fake gives every review comment review id 1), F2 in the body.
    const posted: FakeReview[] = [{ id: 1, user: "maintainer", state: "COMMENTED", commitId: REVIEWED, comments: [], body: `Changes requested: 2 open\n<!-- graphloom-review: ${REVIEWED} 42 -->\n\nThe copy is shared between callers.\n\n<!-- graphloom-finding: F2 -->` }];
    const threads: FakeReviewComment[] = [
      { id: 501, path: "server/widget.go", line: 12, user: "maintainer", body: "**P1** Query mutates the shared value.\n\n<!-- graphloom-finding: F1 -->" },
      { id: 502, path: "server/widget.go", line: 12, user: "contributor", inReplyTo: 501, body: "Fixed: Query copies now." },
    ];
    const commits: FakeCommit[] = [
      { sha: REVIEWED, parents: ["0".repeat(40)], message: "fix: the widget", author: "contributor", committedDate: "2026-09-01T00:00:00Z" },
      { sha: HEAD, parents: [REVIEWED], message: "fix: copy the value", author: "contributor", committedDate: "2026-09-06T00:00:00Z" },
    ];
    const answer = (f2: string) => ({ items: [{ id: "F1", status: "addressed", evidence: "widget.go:12 copies" }, { id: "F2", status: f2, evidence: "the sharing is explained" }], summary: "s" });
    const base = { reReviewCheck: true, pull: greenCi, reviews: posted, reviewComments: threads, commits };

    it("every item addressed or answered: one guarded label write adds gl:code-review; the judge read only", async () => {
      const { report, github, agentJobs } = await run("prc-rereview", { ...base, route: reReview(), classifier: answer("answered") });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "re-review-requested" });
      expect(stageOf(github)).toEqual(["gl:code-review"]);
      expect(writes(github).filter((r) => r.method === "PUT" && r.path.endsWith("/issues/7/labels"))).toHaveLength(1);
      expect(agentJobs).toHaveLength(1);
      expect(agentJobs[0]).toMatchObject({ kind: "agent", readOnly: true, resultSchema: "pr-rereview-v1", confinement: { kind: "bwrap" } });
      expect(String((agentJobs[0] as { prompt?: unknown; assignment?: unknown }).prompt ?? JSON.stringify(agentJobs[0]))).toContain("Fixed: Query copies now.");
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "rereview"]);
    }, 120_000);

    it("a behind head is re-reviewed too under update.scope approved (#579)", async () => {
      const { report, github } = await run("prc-rereview-behind", { ...base, pull: { ...greenCi, mergeState: "BEHIND" }, maintain: { update: { scope: "approved" } }, route: { enabled: true, ...reReview() }, classifier: answer("answered") });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "re-review-requested" });
      expect(stageOf(github)).toEqual(["gl:code-review"]);
      expect(pr(github).headSha).toBe(HEAD);
    }, 120_000);

    it("an item not addressed writes nothing and says which; a dry run writes nothing; a run that is not a re-review check is unchanged", async () => {
      const partial = await run("prc-rereview-partial", { ...base, route: reReview(), classifier: answer("not-addressed") });
      expect(partial.report, `${partial.report.stopReason}: ${partial.report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(partial.report.outcome).toMatchObject({ label: "re-review-waiting" });
      expect(partial.report.blocker).toContain("1 of 2 open items of the code review (pr-review) of bbbbbbbbbbbb not addressed");
      expect(stageOf(partial.github)).toEqual([]);
      const dry = await run("prc-rereview-dry", { ...base, route: reReview({ dryRun: true }), classifier: answer("addressed") });
      expect(dry.report.outcome).toMatchObject({ label: "re-review-dry-run" });
      expect(stageOf(dry.github)).toEqual([]);
      expect(writes(dry.github).filter((r) => r.path.endsWith("/issues/7/labels") && r.method === "PUT")).toEqual([]);
      const plain = await run("prc-rereview-plain", { ...base, reReviewCheck: false, route: reReview() });
      expect(plain.report.outcome).toMatchObject({ label: "nothing-to-approve" });
      expect(stageOf(plain.github)).toEqual([]);
    }, 300_000);

    it("a head with only a merge of the base since the review is not a response: no judge, nothing written", async () => {
      const merged: FakeCommit[] = [commits[0]!, { sha: HEAD, parents: [REVIEWED, "c".repeat(40)], message: "Merge branch 'main' into fix", author: "contributor", committedDate: "2026-09-06T00:00:00Z" }];
      const { report, github, agentJobs } = await run("prc-rereview-merge", { ...base, commits: merged, route: reReview(), classifier: answer("addressed") });
      expect(report.outcome).toMatchObject({ label: "re-review-waiting" });
      expect(report.blocker).toContain("merges of the base and rebases do not count");
      expect(agentJobs).toEqual([]);
      expect(stageOf(github)).toEqual([]);
    }, 120_000);

    describe("onReply: the author answered without a commit (§16.6)", () => {
      // The review is of this very head, its one item is in its body, and the author answered in the conversation.
      const ofHead = (id: string): FakeReview[] => [{ id: 1, user: "maintainer", state: "COMMENTED", commitId: HEAD, submittedAt: "2026-09-07T00:00:00Z", comments: [], body: `Changes requested: 1 open\n<!-- graphloom-intake-review: ${HEAD} 42 -->\n\nIs the old behavior intended?\n\n<!-- graphloom-finding: ${id} -->` }];
      const said = (author: string) => (github: FakeGitHub): void => void github.comments.set(7, [{ id: 701, author, body: "Yes: the old behavior stays, for the callers of v1.", createdAt: "2026-09-08T00:00:00Z" }]);
      const replied = { ...base, reviews: ofHead("B2"), reviewComments: [], setup: said("contributor"), classifier: { items: [{ id: "B2", status: "answered", evidence: "the author says it stays" }], summary: "s" } };

      it("a conversation comment asks for the review that raised the item; off, or by someone else, it does not", async () => {
        const { report, github, agentJobs } = await run("prc-reply", { ...replied, route: reReview({ onReply: true }) });
        expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
        expect(report.outcome).toMatchObject({ label: "re-review-requested" });
        expect(stageOf(github)).toEqual(["gl:intake-review"]);
        expect(JSON.stringify(agentJobs[0])).toContain("the old behavior stays");
        for (const [id, c] of [["prc-reply-off", { ...replied, route: reReview() }], ["prc-reply-other", { ...replied, setup: said("maintainer"), route: reReview({ onReply: true }) }]] as const) {
          const waits = await run(id, c);
          expect(waits.report.outcome).toMatchObject({ label: "re-review-waiting" });
          expect(waits.report.blocker).toContain("no commit by the author since");
          expect(waits.agentJobs).toEqual([]);
          expect(stageOf(waits.github)).toEqual([]);
        }
      }, 300_000);

      it("the necessity question stays with the maintainer, and the reason says the author replied", async () => {
        const { report, github, agentJobs } = await run("prc-reply-n1", { ...replied, reviews: ofHead("N1"), route: reReview({ onReply: true }) });
        expect(report.outcome).toMatchObject({ label: "re-review-waiting" });
        expect(report.blocker).toContain("necessity question N1 is open and the author has replied since (1 reply");
        expect(agentJobs).toEqual([]);
        expect(stageOf(github)).toEqual([]);
      }, 120_000);
    });
  });

  it("a failed classifier adds nothing, and the run still succeeds", async () => {
    const { report, github, agentJobs } = await run("prc-classify-fails", {
      classify: { harness: "claude-code" },
      pull: { body: "x", title: "x" },
      classifier: "fail",
    });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(agentJobs).toHaveLength(1);
    expect(pr(github).labels ?? []).not.toContain("bug");
  }, 120_000);

  describe("update.scope: all keeps every pull request current, approving CI only with the maintainer's approval (docs/design-pr-maintain.md §13.4)", () => {
    const behind = { labels: ["bug"], milestone: 1, mergeState: "BEHIND", updateDelayReads: 1 };
    const trusted = {
      ci: { autoApprove: true, trustedWorkflows: [CI_WORKFLOW] },
      baseFiles: [{ path: CI_WORKFLOW, ref: "main", content: "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: go test ./...\n" }],
      maintain: { update: { scope: "all" } },
    };
    const ci = (id: number, more: Record<string, unknown> = {}) => ({ id, name: "CI", path: CI_WORKFLOW, ...more });
    const approvalsOf = (g: FakeGitHub) => writes(g).filter((r) => r.path.endsWith("/approve")).map((r) => r.path);
    // The maintainer approved an older head: GitHub keeps the approval, so it is in force.
    const approved = (state: FakeReview["state"] = "APPROVED"): FakeReview[] => [{ id: 1, user: "maintainer", body: "", state, commitId: "d".repeat(40), comments: [] }];

    it("a behind pull request the maintainer approved is updated and its new head's CI approved, in one run", async () => {
      const { report, github } = await run("prc-all-approved", { ...trusted, reviews: approved(), pull: { ...behind, updateRuns: [ci(601)], updateRunsDelayReads: 1 } });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "approved", nothingToDeliver: true });
      expect(pr(github).headSha).not.toBe(HEAD);
      expect(approvalsOf(github)).toEqual(["/repos/acme/widget/actions/runs/601/approve"]);
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "update", "approve"]);
    }, 120_000);

    it("a behind pull request the maintainer has not approved is updated and nothing more: no approval write, and the outcome says so", async () => {
      const { report, github } = await run("prc-all-unapproved", { ...trusted, pull: { ...behind, updateRuns: [ci(601)] } });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome?.label).toBe("updated");
      expect(report.blocker).toContain("CI not approved: no maintainer approval (maintainer has not approved it)");
      expect(pr(github).headSha).not.toBe(HEAD);
      expect(approvalsOf(github)).toEqual([]);
      expect(github.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "update"]);
    }, 120_000);

    it("a later request for changes ends the approval: updated, CI not approved; the default scope would not have updated it at all", async () => {
      const dropped = await run("prc-all-changes", { ...trusted, reviews: approved("CHANGES_REQUESTED"), pull: { ...behind, updateRuns: [ci(601)] } });
      expect(dropped.report.outcome?.label).toBe("updated");
      expect(approvalsOf(dropped.github)).toEqual([]);
      const approvedScope = await run("prc-approved-scope", { ...trusted, maintain: { update: { scope: "approved" } }, pull: { ...behind, updateRuns: [ci(601)] } });
      expect(approvedScope.report.outcome?.label).not.toBe("updated");
      expect(approvedScope.github.requests.some((r) => r.method === "PUT")).toBe(false);
    }, 180_000);

    it("a clean pull request whose runs await approval is not approved without the maintainer's approval, and is with it", async () => {
      const waiting = { labels: ["bug"], milestone: 1, mergeState: "CLEAN", checkSuites: [{ status: "completed", conclusion: "action_required" }] };
      const runs = [{ id: 501, name: "CI", path: CI_WORKFLOW, headSha: HEAD }];
      const without = await run("prc-all-clean-unapproved", { ...trusted, pull: waiting, workflowRuns: runs });
      expect(without.report.outcome?.label).toBe("nothing-to-approve");
      expect(without.report.blocker).toContain("CI not approved: no maintainer approval");
      expect(approvalsOf(without.github)).toEqual([]);
      const withReview = await run("prc-all-clean-approved", { ...trusted, reviews: approved(), pull: waiting, workflowRuns: runs });
      expect(withReview.report.outcome?.label).toBe("approved");
      expect(approvalsOf(withReview.github)).toEqual(["/repos/acme/widget/actions/runs/501/approve"]);
    }, 180_000);

    it.each(lostCases)("%s, reapproveAfterUpdate %s: the update loses the approval (%s), and the run ends updated with CI not approved (#578)", async (who, reapproveAfterUpdate, lost) => {
      const { report, github } = await run(`prc-lost-update-${lostCases.findIndex((c) => c[0] === who && c[1] === reapproveAfterUpdate && c[2] === lost)}`, {
        ...trusted, maintain: lostProfile(who, reapproveAfterUpdate), reviews: lostReviews(who, HEAD), approveToken: true,
        pull: { ...behind, author: APPROVERS[who].author, updateRuns: [ci(601)] },
        setup: (g) => losesApproval(g, lost, () => pr(g).headSha !== HEAD),
      });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "updated", nothingToDeliver: true });
      expect(report.blocker).toContain(`CI not approved: no maintainer approval (`);
      expect(report.blocker).toContain(LOST_TEXT[lost]);
      if (lost === "dismissed") expect(report.blocker).toContain(`${APPROVERS[who].by.user}'s latest decision is dismissed after the branch write`);
      expect(pr(github).headSha).not.toBe(HEAD);
      expect(approvalsOf(github)).toEqual([]);
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "update", "approve"]);
    }, 120_000);

    it("the trust policy still holds an approved pull request's new head whose runs are not pull_request", async () => {
      const { report, github } = await run("prc-all-untrusted", { ...trusted, reviews: approved(), pull: { ...behind, updateRuns: [ci(601), ci(602, { event: "pull_request_target" })] } });
      expect(report.outcome?.label).toBe("held");
      expect(comments(github)[0]!.body).toContain("triggered by pull_request_target");
      expect(approvalsOf(github)).toEqual([]);
    }, 120_000);
  });

  it("leaves the maintainer's own pull request alone: not-listed at Inspect", async () => {
    const { report, github } = await run("prc-maintainer", { pull: { author: "maintainer", mergeable: "CONFLICTING", mergeState: "DIRTY" } });
    expect(report.outcome?.label).toBe("not-listed");
    expect(writes(github)).toEqual([]);
  }, 120_000);
});
