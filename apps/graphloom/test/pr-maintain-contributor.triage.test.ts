// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's CI triage end to end (docs/design-pr-maintain.md §18).
 */
import { describe, expect, it } from "vitest";
import { createController, loadRunState } from "@graphloom/controller";
import type { FakeGitHub, FakePull, FakeWorkflowRun } from "@graphloom/executor-github/testing";
import { HEAD, type Case, run, LOST, REVIEWS_PATH, losesApproval, APPROVERS, lostReviews, writes, pr, comments } from "./pr-maintain-contributor.js";

describe("pr-maintain's CI triage: rerun an unrelated failure once (docs/design-pr-maintain.md §18)", () => {
  const ROUTE = { enabled: true };
  const TRIAGE = { triage: { enabled: true } };
  const TS = "2026-12-29T01:02:03.1234567Z";
  const NPM_LOG = ["##[group]Run npm install -g markdown-link-check", "npm ERR! code ETIMEDOUT", "npm ERR! network request to https://registry.npmjs.org/get-uri/-/get-uri-8.0.4.tgz failed, reason: connect ETIMEDOUT 104.16.0.1:443", "##[error]Process completed with exit code 1."].map((l) => `${TS} ${l}`).join("\n");
  const ASSERT_LOG = ["--- FAIL: TestQueuePush (0.01s)", "    queue_test.go:42: expected 3, got 2", "FAIL\tgithub.com/acme/widget/pkg/queue\t0.123s"].map((l) => `${TS} ${l}`).join("\n");
  const red = { status: "completed", conclusion: "failure", updatedAt: "2026-12-29T01:05:00Z" };
  const redPull = (): Partial<FakePull> => ({ labels: ["bug"], milestone: 1, checkSuites: [{ ...red }] });
  const failedRun = (conclusion: string | null = "failure"): FakeWorkflowRun => ({ id: 501, name: "CheckDeadLinks", path: ".github/workflows/dead-links.yml", headSha: HEAD, branch: "fix", conclusion, createdAt: "2026-12-29T01:00:00Z", updatedAt: "2026-12-29T01:05:00Z" });
  const seed = (log: string, step = "Install link checker") => (g: FakeGitHub): void => {
    g.jobs.push({ id: 7001, runId: 501, name: "check-links", conclusion: "failure", steps: [{ number: 1, name: "Set up job", conclusion: "success" }, { number: 2, name: step, conclusion: "failure" }] });
    g.jobLogs.set(7001, log);
  };
  const stageOf = (g: FakeGitHub): string[] => (pr(g).labels ?? []).filter((l) => l.startsWith("gl:"));
  const reruns = (g: FakeGitHub) => g.requests.filter((r) => r.method === "POST" && r.path.endsWith("/rerun-failed-jobs"));
  const markers = (g: FakeGitHub) => comments(g).filter((c) => c.body.includes("graphloom-ci-rerun"));
  // Fresh objects every time: the fake GitHub keeps the seed's run and pull objects and a test moves them along.
  const base = (): Case => ({ route: ROUTE, ci: { ...TRIAGE }, pull: redPull(), workflowRuns: [failedRun()], setup: seed(NPM_LOG), files: ["lib/a.go"] });

  it("a failed install step that could not fetch a dependency: the failed jobs are rerun once, one marker comment, no stage label; the next tick, green, routes it", async () => {
    const first = await run("prc-triage-rerun", base());
    expect(first.report, `${first.report.stopReason}: ${first.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(first.report.outcome).toMatchObject({ label: "ci-rerun" });
    expect(reruns(first.github)).toHaveLength(1);
    expect(reruns(first.github)[0]!.path).toBe("/repos/acme/widget/actions/runs/501/rerun-failed-jobs");
    expect(first.github.workflowRuns[0]).toMatchObject({ runAttempt: 2 });
    expect(markers(first.github)).toHaveLength(1);
    expect(markers(first.github)[0]!.body).toMatch(new RegExp(`graphloom-ci-rerun: ${HEAD.slice(0, 12)} [0-9a-f]{12}`));
    expect(stageOf(first.github)).toEqual([]);
    expect(comments(first.github).filter((c) => c.body.includes("graphloom-triage-hold"))).toHaveLength(0);
    // The rerun went green: the next tick reads the new attempt and routes the pull request as any green one.
    Object.assign(first.github.workflowRuns[0]!, { status: "completed", conclusion: "success" });
    pr(first.github).checkSuites = [{ status: "completed", conclusion: "success" }];
    pr(first.github).commitStatuses = [{ context: "ci/legacy", state: "success" }];
    const second = await run("prc-triage-green", base(), first.github);
    expect(second.report.outcome).toMatchObject({ label: "routed" });
    expect(stageOf(first.github)).toEqual(["gl:code-review"]);
    expect(reruns(first.github)).toHaveLength(1);
  }, 240_000);

  it.each([["still at the judged attempt", "rerun"], ["rerun after all", "reconciled"]])("a rerun of unknown outcome stops the run; resumed, the run is %s, the second attempt settles and Triage's receipt is accepted (#585)", async (_, outcome) => {
    const { report, github, runner } = await run(`prc-triage-unknown-${outcome}`, { ...base(), refuse: [["POST", "/repos/acme/widget/actions/runs/501/rerun-failed-jobs", 502]] });
    expect(report.status).toBe("stopped");
    expect(github.workflowRuns[0]!.runAttempt ?? 1).toBe(1);
    if (outcome === "reconciled") Object.assign(github.workflowRuns[0]!, { runAttempt: 2, status: "queued", conclusion: null });
    const resumed = await createController().resume({ runRef: report.stateDir, runner });
    expect(resumed, `${resumed.stopReason}: ${resumed.blocker}`).toMatchObject({ status: "succeeded" });
    expect(resumed.outcome).toMatchObject({ label: "ci-rerun" });
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toContain("triage");
    expect(state.evidence.flatMap((e) => (e.payload as { github?: { operation?: string; outcome?: string } } | undefined)?.github ?? []).filter((g) => g.operation === "rerun-failed-jobs").map((g) => g.outcome)).toEqual(["ambiguous", outcome]);
    expect(reruns(github)).toHaveLength(outcome === "rerun" ? 2 : 1);
    expect(markers(github)).toHaveLength(1);
  }, 240_000);

  it("the rerun fails with the same fingerprint: it is real, the red path of §15 (gl:awaiting-author and one hold comment), and no second rerun", async () => {
    const first = await run("prc-triage-again-1", base());
    expect(first.report.outcome).toMatchObject({ label: "ci-rerun" });
    // Attempt 2 failed the same way: the same log, the suite changed (its update time moved).
    Object.assign(first.github.workflowRuns[0]!, { status: "completed", conclusion: "failure" });
    pr(first.github).checkSuites = [{ ...red, updatedAt: "2026-12-29T01:20:00Z" }];
    const second = await run("prc-triage-again-2", base(), first.github);
    expect(second.report, `${second.report.stopReason}: ${second.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(second.report.outcome).toMatchObject({ label: "routed" });
    expect(second.report.blocker).toContain("failed the same way");
    expect(stageOf(first.github)).toEqual(["gl:awaiting-author"]);
    expect(comments(first.github).filter((c) => c.body.includes("graphloom-triage-hold"))).toHaveLength(1);
    expect(reruns(first.github)).toHaveLength(1);
    expect(markers(first.github)).toHaveLength(1);
  }, 240_000);

  it("route.includeAuthor false: the maintainer's own red pull request is still triaged, and an unrelated failure is rerun (§15.8)", async () => {
    const own = (): Case => ({ ...base(), maintain: { loop: { author: "maintainer", includeAuthor: true } }, route: { enabled: true, includeAuthor: false }, pull: { ...redPull(), author: "Maintainer" } });
    const live = await run("prc-own-triage", own());
    expect(live.report, `${live.report.stopReason}: ${live.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(live.report.outcome).toMatchObject({ label: "ci-rerun" });
    expect(reruns(live.github)).toHaveLength(1);
    expect(markers(live.github)).toHaveLength(1);
    expect(stageOf(live.github)).toEqual([]);
    const dry = await run("prc-own-triage-dry", { ...own(), ci: { triage: { enabled: true, dryRun: true } } });
    expect(dry.report.outcome).toMatchObject({ label: "ci-triage-dry-run" });
    expect(reruns(dry.github)).toHaveLength(0);
    // Its own failure: on to Route, which writes nothing.
    const related = await run("prc-own-related", { ...own(), files: ["pkg/queue/queue.go"], setup: seed(ASSERT_LOG, "Run tests"), workflowRuns: [{ ...failedRun(), name: "CI", path: ".github/workflows/ci.yml" }] });
    expect(related.report, `${related.report.stopReason}: ${related.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(related.report.outcome).toMatchObject({ label: "route-waiting" });
    expect(related.report.blocker).toContain("looks related");
    expect(related.report.blocker).toContain("route.includeAuthor");
    expect(stageOf(related.github)).toEqual([]);
    expect(comments(related.github)).toEqual([]);
    expect(reruns(related.github)).toHaveLength(0);
  }, 360_000);

  it("ci.triage off: the red path as before, nothing is rerun and no job or log is read", async () => {
    const { report, github } = await run("prc-triage-off", (() => { const { ci: _ci, ...rest } = base(); return rest; })());
    expect(report.outcome).toMatchObject({ label: "routed" });
    expect(stageOf(github)).toEqual(["gl:awaiting-author"]);
    expect(reruns(github)).toHaveLength(0);
    expect(github.requests.some((r) => r.path.includes("/jobs") || r.path.includes("/logs"))).toBe(false);
    const disabled = await run("prc-triage-disabled", { ...base(), ci: { triage: { enabled: false } } });
    expect(disabled.report.outcome).toMatchObject({ label: "routed" });
    expect(reruns(disabled.github)).toHaveLength(0);
  }, 240_000);

  it("a failure in the pull request's own work (a test in a package it touches) is related: the red path, nothing rerun", async () => {
    const { report, github } = await run("prc-triage-related", { ...base(), files: ["pkg/queue/queue.go"], setup: seed(ASSERT_LOG, "Run tests"), workflowRuns: [{ ...failedRun(), name: "CI", path: ".github/workflows/ci.yml" }] });
    expect(report.outcome).toMatchObject({ label: "routed" });
    expect(report.blocker).toContain("looks related");
    expect(stageOf(github)).toEqual(["gl:awaiting-author"]);
    expect(reruns(github)).toHaveLength(0);
  }, 240_000);

  it("ci.triage.dryRun classifies and writes nothing: ci-triage-dry-run with the verdict", async () => {
    const { report, github } = await run("prc-triage-dry", { ...base(), ci: { triage: { enabled: true, dryRun: true } } });
    expect(report.outcome).toMatchObject({ label: "ci-triage-dry-run" });
    expect(report.blocker).toContain("would rerun");
    expect(reruns(github)).toHaveLength(0);
    expect(markers(github)).toHaveLength(0);
    expect(stageOf(github)).toEqual([]);
  }, 240_000);

  it("a runner that grants no write for the rerun stops the run for the operator's authority, naming github.writeTokenEnv", async () => {
    const { report, github } = await run("prc-triage-nowrite", { ...base(), githubWrites: false });
    expect(report.status).not.toBe("succeeded");
    expect(`${report.stopReason} ${report.blocker}`).toMatch(/github\.writeTokenEnv|rerun/);
    expect(reruns(github)).toHaveLength(0);
  }, 240_000);

  it("GitHub's refusal of the rerun (the token lacks Actions: write) stops with needs: authority, nothing rerun", async () => {
    const { report, github } = await run("prc-triage-refused", { ...base(), setup: (g) => { seed(NPM_LOG)(g); g.workflowRuns[0]!.approve = "forbidden"; } });
    expect(report.status).not.toBe("succeeded");
    expect(`${report.stopReason} ${report.blocker}`).toMatch(/refused|Actions: write/);
    expect(markers(github)).toHaveLength(0);
  }, 240_000);

  describe('ci.triage.scope "approved": only an approved pull request\'s failure is rerun (§18.7)', () => {
    type Who = keyof typeof APPROVERS;
    const WHO = Object.keys(APPROVERS) as Who[];
    const FIRST = WHO[0]!;
    const only = (who: Who, more: Case = {}): Case => ({
      ...base(),
      ci: { triage: { enabled: true, scope: "approved" } },
      route: { enabled: true, includeAuthor: false },
      maintain: { loop: { author: "maintainer", includeAuthor: APPROVERS[who].includeAuthor }, merge: { enabled: false, selfApproval: "committer" } },
      pull: { ...redPull(), author: APPROVERS[who].author },
      reviews: lostReviews(who, HEAD),
      ...more,
    });
    const related = (): Case => ({ files: ["pkg/queue/queue.go"], setup: seed(ASSERT_LOG, "Run tests"), workflowRuns: [{ ...failedRun(), name: "CI", path: ".github/workflows/ci.yml" }] });
    /** Nothing was written on the pull request: no rerun, no comment, no label. */
    const untouched = (out: Awaited<ReturnType<typeof run>>, why: string): void => {
      expect(out.report, `${out.report.stopReason}: ${out.report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(out.report.outcome).toMatchObject({ label: "route-waiting" });
      expect(out.report.blocker).toContain(why);
      expect(writes(out.github)).toEqual([]);
    };

    it.each(WHO.flatMap((who) => [[who, []], [who, ["gl:review-passed"]]] as Array<[Who, string[]]>))("%s, labels %j: an unrelated red check is rerun once; the same failure again writes nothing; green, Merge takes it", async (who, stage) => {
      const labels = ["bug", ...stage];
      const first = await run("prc-only-1", only(who, { pull: { ...redPull(), author: APPROVERS[who].author, labels } }));
      expect(first.report, `${first.report.stopReason}: ${first.report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(first.report.outcome).toMatchObject({ label: "ci-rerun" });
      expect(reruns(first.github)).toHaveLength(1);
      expect(markers(first.github)).toHaveLength(1);
      expect(stageOf(first.github)).toEqual(stage);
      // The reviews were read again after the failure was judged, before the rerun.
      const paths = first.github.requests.map((r) => r.path.split("?")[0]!);
      expect(paths.lastIndexOf(REVIEWS_PATH)).toBeGreaterThan(Math.max(...paths.map((x, i) => (x.includes("/logs") ? i : -1))));
      expect(paths.lastIndexOf(REVIEWS_PATH)).toBeLessThan(paths.findIndex((x) => x.endsWith("/rerun-failed-jobs")));

      Object.assign(first.github.workflowRuns[0]!, { status: "completed", conclusion: "failure" });
      pr(first.github).checkSuites = [{ ...red, updatedAt: "2026-12-29T01:20:00Z" }];
      const before = writes(first.github).length;
      const again = await run("prc-only-2", only(who), first.github);
      expect(again.report.outcome).toMatchObject({ label: "route-waiting" });
      expect(again.report.blocker).toContain("failed the same way");
      expect(writes(first.github)).toHaveLength(before);

      Object.assign(first.github.workflowRuns[0]!, { status: "completed", conclusion: "success" });
      Object.assign(pr(first.github), { checkSuites: [{ status: "completed", conclusion: "success" }], commitStatuses: [{ context: "ci/legacy", state: "success" }], mergeable: "MERGEABLE", mergeState: "CLEAN" });
      const green = await run("prc-only-3", only(who), first.github);
      expect(green.report.outcome, green.report.blocker).toMatchObject({ label: "merge-ready" });
    }, 360_000);

    it.each(LOST)("an approval %s right before the rerun: nothing is rerun, labelled or commented", async (lost) => {
      let judged = false;
      const out = await run("prc-only-lost", only(FIRST, { setup: (g) => { seed(NPM_LOG)(g); losesApproval(g, lost, () => judged || (judged = g.requests.some((r) => r.path.includes("/logs")))); } }));
      untouched(out, "right before the rerun");
    }, 240_000);

    it("not approved, the same failure: not rerun, and its author is not asked to fix it", async () => {
      untouched(await run("prc-only-unapproved", only(FIRST, { reviews: [] })), "not approved");
      // Another committer's approval of a contributor's pull request is not the maintainer's.
      untouched(await run("prc-only-committer", only(FIRST, { reviews: lostReviews(WHO[1]!, HEAD) })), "not approved");
    }, 240_000);

    it("a related failure: nothing is written on an approved one, with and without gl:review-passed; one that is not approved takes the red path", async () => {
      for (const labels of [["bug"], ["bug", "gl:review-passed"]]) untouched(await run("prc-only-related", only(FIRST, { ...related(), pull: { ...redPull(), labels } })), "looks related");
      const { report, github } = await run("prc-only-related-unapproved", only(FIRST, { ...related(), reviews: [] }));
      expect(report.outcome).toMatchObject({ label: "routed" });
      expect(stageOf(github)).toEqual(["gl:awaiting-author"]);
      expect(reruns(github)).toHaveLength(0);
    }, 360_000);

    it("the daily cap holds: past it an approved one is not rerun, and nothing is written", async () => {
      // The fake serves every comment as of 2026-09-03T00:00:00Z: another head's rerun, an hour before this failure.
      const marker = { id: 900, body: `<!-- graphloom-ci-rerun: ${"c".repeat(12)} ${"1".repeat(12)} -->` };
      const out = await run("prc-only-cap", only(FIRST, { ci: { triage: { enabled: true, scope: "approved", maxRerunsPerDay: 1 } }, workflowRuns: [{ ...failedRun(), createdAt: "2026-09-03T00:55:00Z", updatedAt: "2026-09-03T01:00:00Z" }], setup: (g) => { seed(NPM_LOG)(g); g.comments.set(7, [marker]); } }));
      untouched(out, "daily cap is reached");
    }, 240_000);

    it("an approved documents-only pull request is triaged like any other, and one whose approval was gone reaches Route, which leaves documents alone", async () => {
      const docs = (more: Case = {}): Case => only(FIRST, { files: ["docs/a.md"], ...more });
      const withDocs = (c: Case): Case => ({ ...c, maintain: { ...c.maintain, documents: ["docs/**"] } });
      const live = await run("prc-only-docs", withDocs(docs()));
      expect(live.report.outcome, live.report.blocker).toMatchObject({ label: "ci-rerun" });
      // Approved when Describe read the reviews, dismissed when Triage did: the log is unreadable, so the failure counts as related.
      let described = 0;
      const gone = await run("prc-only-docs-gone", withDocs(docs({ setup: (g) => { seed("exit 1")(g); losesApproval(g, "dismissed", () => (described = g.requests.filter((r) => r.path.startsWith(REVIEWS_PATH)).length) >= 2); } })));
      expect(described).toBeGreaterThan(0);
      expect(gone.report, `${gone.report.stopReason}: ${gone.report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(gone.report.outcome).toMatchObject({ label: "route-waiting" });
      expect(gone.report.blocker).toContain("changes documents only");
      expect(reruns(gone.github)).toHaveLength(0);
      expect(stageOf(gone.github)).toEqual([]);
    }, 360_000);
  });
});
