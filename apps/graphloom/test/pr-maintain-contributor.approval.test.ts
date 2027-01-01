// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * CI out of the review stages and run only once the pull request is approved, end to end (docs/design-pr-maintain.md §21): `route.ci: "ignore"`
 * and `ci.approveWhen: "approved"` with the review pipeline, CI triage and the merge queue's dry run, one pull request walked from open to queued.
 */
import { describe, expect, it } from "vitest";
import type { FakeGitHub, FakeReview } from "@graphloom/executor-github/testing";
import { HEAD, CI_WORKFLOW, type Case, run, writes, pr, comments, approvedHead } from "./pr-maintain-contributor.js";

const awaiting = (path = CI_WORKFLOW) => ({ id: 71, name: "CI", headSha: HEAD, status: "completed", conclusion: "action_required", event: "pull_request", path });
const LIVE: Case = {
  maintain: { update: { scope: "approved" } },
  ci: { autoApprove: true, approveWhen: "approved", trustedWorkflows: [CI_WORKFLOW], triage: { enabled: true, scope: "approved" } },
  route: { enabled: true, ci: "ignore", intakeFirst: true, unknownKind: "lean", includeAuthor: false, reReview: { enabled: true }, advance: { enabled: true } },
  merge: { enabled: true, dryRun: true, via: "queue", selfApproval: "committer" },
  mergeToken: true,
  labels: ["bug", "enhancement", "documentation", "area/server"],
  baseFiles: [{ path: CI_WORKFLOW, content: "name: CI\non: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make test\n" }],
};
const RED = [{ status: "completed", conclusion: "failure" }];
const GREEN = [{ status: "completed", conclusion: "success" }];
const stageOf = (g: FakeGitHub) => (pr(g).labels ?? []).filter((l) => l.startsWith("gl:"));
const review = (graph: "intake-" | "", id: number, first: string): FakeReview => ({ id, user: "maintainer", state: "COMMENTED", commitId: HEAD, comments: [], body: `${first}\n<!-- graphloom-${graph}review: ${HEAD} ${id} -->\n` });
const approvals = (g: FakeGitHub) => writes(g).filter((r) => /\/actions\/runs\/\d+\/approve$/.test(r.path));
/** Requests that read a head's checks: its check suites and runs, and its commit statuses. */
const checkReads = (g: FakeGitHub, since = 0) => g.requests.slice(since).filter((r) => /\/commits\/[^/]+\/(check-suites|check-runs|status)/.test(r.path));
const ok = (out: Awaited<ReturnType<typeof run>>, label: string) => {
  expect(out.report, `${out.report.stopReason}: ${out.report.blocker}`).toMatchObject({ status: "succeeded" });
  expect(out.report.outcome, out.report.blocker).toMatchObject({ label });
};

describe("CI only after the approval (docs/design-pr-maintain.md §21)", () => {
  it("walks one pull request through its reviews with red CI and a run awaiting approval, approves the run once the maintainer approved it, and queues it only when green", async () => {
    // Open: red CI, one run awaiting approval, not approved.
    const opened = await run("prc-after-open", { ...LIVE, workflowRuns: [awaiting()], pull: { checkSuites: RED } });
    ok(opened, "routed");
    const g = opened.github;
    expect(opened.report.blocker ?? "").not.toMatch(/CI is (green|red)/);
    expect(stageOf(g)).toEqual(["gl:intake-review"]);

    // The intake review was clean and removed its trigger: the next stage, then the code review's.
    const passStage = async (id: string, graph: "intake-" | "", first: string, next: string): Promise<void> => {
      pr(g).labels = (pr(g).labels ?? []).filter((l) => !l.startsWith("gl:"));
      g.reviews.set(7, [...(g.reviews.get(7) ?? []), review(graph, (g.reviews.get(7)?.length ?? 0) + 40, first)]);
      ok(await run(id, { ...LIVE, reReviewCheck: true }, g), "advanced");
      expect(stageOf(g)).toEqual([next]);
    };
    await passStage("prc-after-intake", "intake-", "Intake review: no open items", "gl:code-review");
    await passStage("prc-after-code", "", "Review passed", "gl:review-passed");
    // Up to here: no check read, no run approved, no comment.
    expect(checkReads(g)).toEqual([]);
    expect(approvals(g)).toEqual([]);
    expect(comments(g)).toEqual([]);

    // gl:review-passed is not the approval.
    await run("prc-after-unapproved", LIVE, g);
    expect(approvals(g)).toEqual([]);
    expect(comments(g)).toEqual([]);

    // The maintainer approves: the waiting run is approved, once, and nothing is queued on it.
    g.reviews.set(7, [...(g.reviews.get(7) ?? []), { ...approvedHead[0]!, id: 90 }]);
    ok(await run("prc-after-approved", LIVE, g), "approved");
    expect(approvals(g).map((r) => r.path)).toEqual(["/repos/acme/widget/actions/runs/71/approve"]);
    expect(g.enqueues).toEqual([]);

    // CI went green, and GitHub calls it clean: the queue's dry run.
    for (const r of g.workflowRuns) Object.assign(r, { status: "completed", conclusion: "success" });
    Object.assign(pr(g), { checkSuites: GREEN, mergeState: "CLEAN", behindBy: 0 });
    g.mergeQueues.set("main", []);
    ok(await run("prc-after-green", LIVE, g), "queue-dry-run");
    expect([...g.enqueues, ...g.merges]).toEqual([]);
    expect(comments(g)).toEqual([]);
  }, 600_000);

  it("approved with red CI is not queued, not sent back to its author and not commented on: it waits for a person, as before (§18.7)", async () => {
    const out = await run("prc-after-red", { ...LIVE, reviews: approvedHead, pull: { checkSuites: RED, mergeState: "BLOCKED", behindBy: 0, labels: ["bug", "gl:review-passed"], milestone: 2 }, setup: (g) => { g.mergeQueues.set("main", []); } });
    expect(out.report, `${out.report.stopReason}: ${out.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(["route-waiting", "triage-waiting"]).toContain(out.report.outcome?.label);
    expect(stageOf(out.github)).toEqual(["gl:review-passed"]);
    expect(comments(out.github)).toEqual([]);
    expect([...out.github.enqueues, ...out.github.merges]).toEqual([]);
  }, 120_000);

  it("the trust policy still holds an approved pull request's runs, with its comment", async () => {
    const out = await run("prc-after-untrusted", { ...LIVE, baseFiles: [...LIVE.baseFiles!, { path: ".github/workflows/other.yml", content: "on: pull_request\n" }], reviews: approvedHead, workflowRuns: [awaiting(".github/workflows/other.yml")] });
    ok(out, "held");
    expect(approvals(out.github)).toEqual([]);
    expect(comments(out.github)).toHaveLength(1);
  }, 120_000);

  it("a pull request routing held for red CI is routed on; one that waits on a review's open items is not", async () => {
    const hold = { body: `CI is red.\n\n<!-- graphloom-triage-hold: ${HEAD} ci-red -->` };
    const held = { checkSuites: [{ status: "completed", conclusion: "cancelled" }], labels: ["bug", "gl:awaiting-author"] };
    const seed = (g: FakeGitHub) => { g.comments.set(7, [{ id: 5, user: "graphloom-bot", ...hold }] as never); };
    const own = await run("prc-after-own-hold", { ...LIVE, pull: held, setup: seed });
    ok(own, "routed");
    expect(stageOf(own.github)).toEqual(["gl:intake-review"]);
    const open: FakeReview = { ...review("intake-", 41, "Changes requested: 1 open"), commitId: "b".repeat(40) };
    const asked = await run("prc-after-open-items", { ...LIVE, pull: held, setup: seed, reviews: [open] });
    ok(asked, "route-waiting");
    expect(stageOf(asked.github)).toEqual(["gl:awaiting-author"]);
    for (const { github } of [own, asked]) expect(comments(github)).toHaveLength(1);
  }, 240_000);
});
