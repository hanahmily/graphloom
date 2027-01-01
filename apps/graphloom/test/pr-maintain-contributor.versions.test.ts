// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The workflow version a waiting run uses, end to end (docs/design-pr-maintain.md §22): a base change that landed after the run was created is
 * checked by landing time, `ci.freshRun` merges the base in, restores the approval and approves the new head's run, and a leftover waiting
 * run keeps nothing from merging.
 */
import { describe, expect, it } from "vitest";
import { fakeBranchHead, type FakeGitHub } from "@graphloom/executor-github/testing";
import { HEAD, CI_WORKFLOW, type Case, run, writes, pr, comments, approvedHead, clean } from "./pr-maintain-contributor.js";

const OLD = fakeBranchHead("main");
const NOW = "9".repeat(40);
const workflow = (runner: string, on = "pull_request") => `name: CI\non: ${on}\njobs:\n  test:\n    runs-on: ${runner}\n    steps:\n      - run: make test\n`;
const waiting = { id: 71, name: "CI", headSha: HEAD, path: CI_WORKFLOW, createdAt: "2026-12-31T02:30:00Z" };
const LIVE: Case = {
  jobs: 64,
  ci: { autoApprove: true, approveWhen: "approved", trustedWorkflows: [CI_WORKFLOW] },
  route: { enabled: true, ci: "ignore" },
  merge: { enabled: true, dryRun: true },
  workflowRuns: [waiting],
  pull: { labels: ["bug"], milestone: 2, behindBy: 1 },
  reviews: approvedHead,
};
/** The base's `.github` changed from the self-hosted version to the hosted one after the run was created; its commit is older than the run. */
const changed = (after: (g: FakeGitHub) => void = () => undefined) => (g: FakeGitHub): void => {
  g.history.refUpdates.push({ before: "0".repeat(40), after: OLD, timestamp: "2026-12-30T00:00:00Z" }, { before: OLD, after: NOW, timestamp: "2026-12-31T03:37:36Z", type: "merge_queue_merge" });
  g.history.commits.set(NOW, { parents: [OLD], committedDate: "2026-12-31T01:42:32Z" });
  g.files.push({ path: CI_WORKFLOW, ref: OLD, content: workflow("self-hosted") }, { path: CI_WORKFLOW, ref: NOW, content: workflow("ubuntu-latest") });
  g.compareFiles.set("*", [{ filename: "server/widget.go", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n package widget\n+// fixed" }]);
  after(g);
};
const FRESH: Case = {
  ...LIVE,
  approveToken: true,
  ci: { ...LIVE.ci, freshRun: true },
  merge: { ...LIVE.merge, reapproveBaseMerge: true },
  pull: { ...LIVE.pull, dismissStaleApprovals: true, updateRuns: [{ id: 81, name: "CI", path: CI_WORKFLOW, createdAt: "2027-01-01T06:00:00Z" }] },
};
const ok = (out: Awaited<ReturnType<typeof run>>, label: string) => {
  expect(out.report, `${out.report.stopReason}: ${out.report.blocker}`).toMatchObject({ status: "succeeded" });
  expect(out.report.outcome, out.report.blocker).toMatchObject({ label });
};
/** The writes other than Route's and Describe's labels. */
const paths = (g: FakeGitHub) => writes(g).map((r) => r.path.replace("/repos/acme/widget/", "")).filter((p) => !p.startsWith("issues/7/labels"));

describe("the workflow version a waiting run uses (docs/design-pr-maintain.md §22)", () => {
  it("holds a run an older version of the base may be running, though the commit that replaced it is older than the run", async () => {
    const out = await run("prc-version-held", { ...LIVE, setup: changed() });
    ok(out, "held");
    expect(paths(out.github)).toEqual(["issues/7/comments"]);
    expect(comments(out.github)[0]!.body).toMatch(/it runs on a self-hosted runner \(at [0-9a-f]{12}, main from 2026-12-30T00:00:00Z, which a waiting run may use\)/);
  }, 120_000);

  it("with ci.freshRun merges the base in, restores the maintainer's approval and approves the new head's run", async () => {
    const out = await run("prc-version-fresh", { ...FRESH, setup: changed() });
    ok(out, "approved");
    const g = out.github;
    expect(paths(g)).toEqual(["pulls/7/update-branch", "pulls/7/reviews", "actions/runs/81/approve"]);
    expect(pr(g).headSha).not.toBe(HEAD);
    const reviews = g.reviews.get(7)!;
    expect(reviews.map((r) => [r.state, r.commitId])).toEqual([["DISMISSED", HEAD], ["APPROVED", pr(g).headSha]]);
    expect(reviews[1]!.body).toContain("merge.reapproveBaseMerge");
    expect(comments(g)).toEqual([]);
  }, 180_000);

  it("without the approve grant, or with a diff GitHub's test merge changes, holds without touching the branch", async () => {
    for (const [id, c] of [["grant", { ...FRESH, approveToken: false, setup: changed() }], ["diff", { ...FRESH, setup: changed((g) => { g.compareFiles.set(HEAD, [{ filename: "server/widget.go", additions: 2, deletions: 0, patch: "@@ -1 +1,3 @@\n package widget\n+// fixed\n+// twice" }]); }) }]] as Array<[string, Case]>) {
      const out = await run(`prc-version-no-${id}`, c);
      ok(out, "held");
      expect(paths(out.github)).toEqual(["issues/7/comments"]);
      expect(comments(out.github)[0]!.body).toMatch(id === "grant" ? /github\.approveTokenEnv/ : /would not be exactly the same after the merge/);
      expect(out.github.reviews.get(7)![0]!.state).toBe("APPROVED");
    }
  }, 240_000);

  it("holds the new head, its approval dismissed and its CI not approved, when the author pushed on top of the merge", async () => {
    const out = await run("prc-version-pushed", { ...FRESH, setup: changed((g) => {
      // Somebody's commit on the merge: the head holds the old one and the base, and is not the merge alone.
      g.onRequest = (r) => { const head = pr(g).headSha!; if (r.path === "/graphql" && head !== HEAD) g.history.commits.set(head, { parents: [HEAD] }); };
    }) });
    ok(out, "held");
    expect(paths(out.github)).toEqual(["pulls/7/update-branch", "issues/7/comments"]);
    expect(comments(out.github)[0]!.body).toContain(`<!-- graphloom-pr-maintain-hold: ${pr(out.github).headSha!.slice(0, 12)} approval-version -->`);
  }, 180_000);

  it("a waiting run whose workflow the base no longer runs for pull requests keeps an approved, green pull request from nothing", async () => {
    const publish = ".github/workflows/publish.yml";
    const scene = (on: string): Case => ({
      ...LIVE,
      workflowRuns: [{ ...waiting, path: publish, name: "Publish", checkSuiteId: 7001 }],
      baseFiles: [{ path: publish, content: workflow("ubuntu-latest", on) }],
      pull: { ...clean, milestone: 2, checkSuites: [...clean.checkSuites!, { status: "completed", conclusion: "action_required", checkRuns: 0, workflow: { path: publish } }] },
    });
    const left = await run("prc-version-leftover", scene("push"));
    ok(left, "merge-dry-run");
    expect(paths(left.github)).toEqual([]);
    // One that still has its trigger is no leftover: the head is unstable, so it goes to Approve, whose trust policy judges the run.
    const held = await run("prc-version-not-leftover", scene("[push, pull_request]"));
    ok(held, "held");
    expect(held.github.merges).toEqual([]);
  }, 240_000);
});
