// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's contributor loop end to end (docs/design-pr-maintain.md §13): the real controller loads the plugin in its
 * child host with `holds: "label"` and runs it on other authors' pull requests, with the real GitHub executors (the
 * sandboxed package on the write token, the push package on the push token) against the fake GitHub. The contributor
 * loop runs no local command and no agent, so there is no Go here. Nothing reaches the network.
 */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { JobSpec } from "@graphloom/sdk";
import { createBuiltinExecutorRunner, type Runner } from "@graphloom/runner";
import { createController, loadRunState, runTopology } from "@graphloom/controller";
import { successors } from "@graphloom/sdk";
import { commandBinding, commandExecutorPackage } from "@graphloom/executor-command";
import { githubApproveBinding, githubApproveExecutorPackage, githubBinding, githubExecutorPackage, githubMergeBinding, githubMergeExecutorPackage, githubPushBinding, githubPushExecutorPackage } from "@graphloom/executor-github";
import { startFakeGitHub, type FakeCommit, type FakeFile, type FakeGitHub, type FakeIssue, type FakePull, type FakeReview, type FakeReviewComment, type FakeWorkflowRun } from "@graphloom/executor-github/testing";
import { createScope, createTaskWorkspace, execFileAsync, repoRoot } from "@graphloom/testkit";

const scope = createScope();
afterEach(() => scope.dispose());
const fileScope = createScope();
beforeAll(async () => {
  await execFileAsync("npm", ["run", "build", "-w", "@graphloom/plugin-pr-maintain"], { cwd: repoRoot });
}, 180_000);
afterAll(() => fileScope.dispose());

const HEAD = "a".repeat(40);
const CI_WORKFLOW = ".github/workflows/ci.yml";

function profile(ci?: Record<string, unknown>, classify?: Record<string, unknown>, merge?: Record<string, unknown>, route?: Record<string, unknown>, extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    graphs: {
      "issue-fix": {
        name: "widget",
        project: "acme/widget",
        issues: { owner: "acme", repo: "widget" },
        // An environment the contributor loop must never touch (docs/design-pr-maintain.md §13.1): a check and a
        // preparation that fail, a pinned file that does not match, and a toolchain the repository cannot name (go.mod
        // has no go line). The author loop would stop on any of them; the contributor loop declares none of them.
        environment: {
          checks: [{ id: "ocr", argv: ["sh", "-c", "echo /nonexistent/ocr"] }, { id: "git", argv: ["git", "--version"] }, { id: "go", argv: ["sh", "-c", "echo go is missing >&2; exit 1"] }],
          prepare: [{ id: "generate", argv: ["sh", "-c", "echo make generate fails >&2; exit 1"] }],
          pinnedFiles: [{ path: "CONTRIBUTING.md", sha256: "0".repeat(64) }],
        },
        toolchains: { go: "from:go.mod" },
        regression: { runner: "go-test" },
        commands: [{ id: "unit", argv: ["sh", "-c", "exit 1"], requirement: "builds" }],
        testPaths: { suffixes: ["_test.go"] },
        protectedPaths: [],
        planning: { reach: "Every caller." },
        implementation: { conventions: "Go." },
        review: { language: "Go", testFiles: "Go test files", rules: [] },
        pullRequest: { checklist: [], footer: [] },
        changelog: { path: "CHANGES.md", rule: "first-release-section-entry" },
      },
      "pr-maintain": {
        holds: "label",
        loop: { author: "maintainer" },
        routing: { feature: ["enhancement"], fix: ["bug", "documentation"] },
        areas: { "server/**": "area/server" },
        documents: ["docs/design/**"],
        milestone: { default: "0.9.0" },
        ...(ci !== undefined ? { ci } : {}),
        ...(classify !== undefined ? { classify } : {}),
        ...(merge !== undefined ? { merge } : {}),
        ...(route !== undefined ? { route } : {}),
        ...(extra ?? {}),
      },
    },
  };
}

interface Case {
  pull?: Partial<FakePull>;
  files?: string[];
  issues?: FakeIssue[];
  push?: boolean;
  labels?: string[];
  /** Requests the fake GitHub refuses once each: method, path, status. */
  refuse?: Array<[string, string, number]>;
  /** The head's workflow runs, and the profile's ci section (§13.7). */
  workflowRuns?: FakeWorkflowRun[];
  ci?: Record<string, unknown>;
  /** The profile's classify section, and the scripted classifier's answer (or "fail"). */
  classify?: Record<string, unknown>;
  classifier?: Record<string, unknown> | "fail";
  /** The profile's merge section (§14), whether the runner is granted the merge token, the maintainer's reviews, and the summarizer's scripted answer. */
  merge?: Record<string, unknown>;
  mergeToken?: boolean;
  /** The profile's route section (§15). */
  route?: Record<string, unknown>;
  /** More of the profile's pr-maintain section, such as `update: { scope: "all" }` (§13.4). */
  maintain?: Record<string, unknown>;
  reviews?: FakeReview[];
  /** A re-review check's request (`… (re-review check)`, §16), the pull request's commits and its review comments. */
  reReviewCheck?: boolean;
  /** A re-approval check's request (`… (re-approval check)`, §14.6), whether the runner is granted the approve token, and a hook that seeds the fake GitHub. */
  reApprovalCheck?: boolean;
  approveToken?: boolean;
  setup?: (github: FakeGitHub) => void;
  commits?: FakeCommit[];
  reviewComments?: FakeReviewComment[];
  /** Files of the base branch (workflow files). */
  baseFiles?: FakeFile[];
  /** Whether the runner grants the GitHub write executors (the write token); true when absent. */
  githubWrites?: boolean;
  /** The GitHub executors' default job timeout (ms): a wait for the updated head's runs lasts three quarters of it. */
  githubTimeoutMs?: number;
}

async function run(id: string, c: Case = {}, existing?: FakeGitHub): Promise<{ report: Awaited<ReturnType<ReturnType<typeof createController>["run"]>>; github: FakeGitHub; runner: Runner; agentJobs: JobSpec[] }> {
  const ws = await createTaskWorkspace(scope, {
    graph: "pr-maintain",
    request: `Keep acme/widget#7 at ${HEAD}${c.reReviewCheck === true ? " (re-review check)" : c.reApprovalCheck === true ? " (re-approval check)" : ""} current.`,
    config: { name: "profile.json", value: profile(c.ci, c.classify, c.merge, c.route, c.maintain) },
    files: { "go.mod": "module example.com/widget\n" },
    budgets: { jobs: 32, agentInvocations: 4 },
  });
  const home = await scope.tempDir("pr-maintain-contributor-home-");
  const saved = process.env.HOME;
  process.env.HOME = home;
  scope.defer(() => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; });
  const github = existing ?? await startFakeGitHub({
    labels: c.labels ?? ["bug", "enhancement", "documentation", "area/server"],
    milestones: [{ number: 1, title: "0.8.0", state: "open" }, { number: 2, title: "0.9.0", state: "open" }],
    issues: c.issues ?? [{ number: 3, title: "It breaks", state: "open", labels: ["bug"], milestone: 1 }],
    workflowRuns: c.workflowRuns ?? [],
    files: c.baseFiles ?? [],
    pulls: [{ number: 7, title: "Fix the widget", state: "open", head: "contributor:fix", base: "main", body: "Fixes #3.", author: "contributor", headRepository: "contributor/widget", headSha: HEAD, mergeable: "MERGEABLE", mergeState: "BLOCKED", maintainerCanModify: true, behindBy: 2, ...c.pull }],
  });
  if (existing === undefined) {
    scope.defer(() => github.close());
    github.pullFiles.set(7, (c.files ?? ["server/widget.go"]).map((filename) => ({ filename, additions: 1, deletions: 0 })));
    for (const [method, path, status] of c.refuse ?? []) github.refuseNext(method, path, status);
    if (c.reviews !== undefined) github.reviews.set(7, c.reviews);
    if (c.commits !== undefined) github.pullCommits.set(7, c.commits);
    if (c.reviewComments !== undefined) github.reviewComments.set(7, c.reviewComments);
    c.setup?.(github);
  }
  const agentJobs: JobSpec[] = [];
  const runner: Runner = createBuiltinExecutorRunner({
    packages: [
      { manifest: commandExecutorPackage, ...commandBinding({ timeoutMs: 60_000 }) },
      { manifest: githubExecutorPackage, ...githubBinding({ baseUrl: github.baseUrl, token: "write-token", allowWrites: c.githubWrites !== false }), timeoutMs: c.githubTimeoutMs ?? 20_000 },
      { manifest: githubPushExecutorPackage, ...githubPushBinding({ ...(c.push === false ? {} : { token: "push-token" }), baseUrl: github.baseUrl }) },
      { manifest: githubMergeExecutorPackage, ...githubMergeBinding({ ...(c.mergeToken === true ? { token: "merge-token" } : {}), baseUrl: github.baseUrl }) },
      { manifest: githubApproveExecutorPackage, ...githubApproveBinding({ ...(c.approveToken === true ? { token: "approve-token" } : {}), baseUrl: github.baseUrl }) },
    ],
    fallback: c.classifier === undefined ? noAgents : classifierAgent(c.classifier, agentJobs),
  });
  const report = await createController().run({ taskPath: ws.taskPath, runner, stateRoot: ws.stateRoot, runId: id });
  return { report, github, runner, agentJobs };
}

/** The contributor loop runs no agent: any job that reaches here fails the test's run. */
const noAgents: Runner = {
  async describeExecutors() {
    return [];
  },
  async runJob(job, ctx) {
    return { status: "failed", summary: `no agent in the contributor loop, got ${job.kind} ${job.executor?.id ?? ""}`, runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation };
  },
};

/** The scripted classifier: declared as the coding agent, it answers every job with `answer`, or fails definitely. */
function classifierAgent(answer: Record<string, unknown> | "fail", jobs: JobSpec[]): Runner {
  return {
    async describeExecutors() {
      return [{ id: "graphloom.coding-agent/run", digest: "scripted", source: "in-process", isolation: "in-process", builtin: false }];
    },
    async runJob(job, ctx) {
      jobs.push(job);
      const base = { runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation };
      if (answer === "fail") return { status: "failed", summary: "the harness refused to start", effects: "none", ...base };
      return { status: "ok", summary: "classified", ...base, evidence: [{ kind: "other", payload: { codingAgent: { harness: "claude-code", status: "completed", output: answer } } }] };
    },
  };
}

/** The ways an approval in force at Describe is gone, or cannot be told, when Approve reads the reviews again after the branch write (#578). */
const LOST = ["dismissed", "unread", "partial"] as const;
type Lost = (typeof LOST)[number];
const REVIEWS_PATH = "/repos/acme/widget/pulls/7/reviews";

/**
 * A repository that dismisses stale approvals on a push, as the fake GitHub shows it: once `moved` says the head is another one,
 * every approval reads DISMISSED. Then `unread` refuses the reviews from then on, and `partial` has more of them than the run reads.
 */
function losesApproval(g: FakeGitHub, lost: Lost, moved: () => boolean): void {
  let done = false;
  const before = g.onRequest;
  g.onRequest = (req) => {
    before?.(req);
    if (!done && moved()) {
      done = true;
      const reviews = (g.reviews.get(7) ?? []).map((r) => (r.state === "APPROVED" ? { ...r, state: "DISMISSED" as const } : r));
      const comment = (id: number): FakeReview => ({ id, user: "passer-by", body: "", state: "COMMENTED", commitId: HEAD, comments: [] });
      g.reviews.set(7, lost === "partial" ? [...reviews, ...Array.from({ length: 301 }, (_, i) => comment(1_000 + i))] : reviews);
      if (lost === "unread") g.refuseNext("GET", REVIEWS_PATH, 403, "Resource not accessible", 20);
    }
  };
}
const LOST_TEXT: Record<Lost, string> = { dismissed: "is dismissed after the branch write", unread: "could not be read again", partial: "not all read again" };
/** Who approved (docs/design-pr-maintain.md §13.4): the maintainer a contributor's pull request, or, live on apache/skywalking-banyandb#1611, another committer the maintainer's own (`merge.selfApproval`). */
const APPROVERS = {
  "a contributor's, approved by the maintainer": { author: "contributor", by: { user: "maintainer", association: "MEMBER" }, includeAuthor: false },
  "the maintainer's own, approved by another committer": { author: "maintainer", by: { user: "carol", association: "MEMBER" }, includeAuthor: true },
} as const;
const lostCases = (Object.keys(APPROVERS) as Array<keyof typeof APPROVERS>).flatMap((who) => [false, true].flatMap((reapproveAfterUpdate) => LOST.filter((lost) => lost === "dismissed" || !APPROVERS[who].includeAuthor).map((lost) => [who, reapproveAfterUpdate, lost] as const)));
const lostProfile = (who: keyof typeof APPROVERS, reapproveAfterUpdate: boolean): Record<string, unknown> => ({
  update: { scope: "all" },
  loop: { author: "maintainer", includeAuthor: APPROVERS[who].includeAuthor },
  merge: { enabled: false, selfApproval: "committer", ...(reapproveAfterUpdate ? { reapproveAfterUpdate } : {}) },
});
const lostReviews = (who: keyof typeof APPROVERS, commitId: string): FakeReview[] => [{ id: 1, ...APPROVERS[who].by, body: "LGTM", state: "APPROVED", commitId, comments: [] }];

const writes = (g: FakeGitHub) => g.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql");
const pr = (g: FakeGitHub) => g.pulls[0]!;
const comments = (g: FakeGitHub) => g.comments.get(7) ?? [];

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
      const { report, github } = await run("prc-update-autoapprove-off", { pull: { ...due, updateRuns: [ci(601)] } });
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
    const { report, github } = await run("prc-approval", { pull: { checkSuites: [{ status: "completed", conclusion: "action_required" }] }, workflowRuns: [{ id: 501, name: "CI", path: CI_WORKFLOW, headSha: HEAD }] });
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
  const approvedHead: FakeReview[] = [{ id: 1, user: "maintainer", body: "", state: "APPROVED", commitId: HEAD, comments: [] }];
  const clean: Partial<FakePull> = { mergeState: "CLEAN", behindBy: 0, labels: ["bug"], checkSuites: [{ status: "completed", conclusion: "success" }] };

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

  describe("merge.via: queue puts the pull request in GitHub's merge queue (docs/design-pr-maintain.md §19)", () => {
    const VIA = { enabled: true, via: "queue" };
    const passed = ["bug", "enhancement", "documentation", "area/server", "gl:review-passed"];
    const withQueue = (more?: (g: FakeGitHub) => void) => (g: FakeGitHub): void => { g.mergeQueues.set("main", []); more?.(g); };
    const base = (more: Case = {}): Case => ({ merge: VIA, mergeToken: true, reviews: approvedHead, pull: clean, labels: passed, setup: withQueue(), ...more });
    const wrote = (g: FakeGitHub) => writes(g).map((r) => `${r.method} ${r.path}`);
    /** Once `when` holds at a request, `act` once. */
    const once = (when: (g: FakeGitHub) => boolean, act: (g: FakeGitHub) => void) => (g: FakeGitHub): void => {
      let done = false;
      const before = g.onRequest;
      g.onRequest = (req) => {
        before?.(req);
        if (!done && when(g)) { done = true; act(g); }
      };
    };
    const reviewReads = (g: FakeGitHub): number => g.requests.filter((r) => r.method === "GET" && r.path.startsWith(REVIEWS_PATH)).length;

    it("an approved, clean, green one is queued at the judged head, labelled gl:review-passed first, and the run ends without waiting; the next run finds it there", async () => {
      const { report, github, agentJobs } = await run("prc-queue", base());
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "queued", nothingToDeliver: true });
      expect(github.enqueues).toEqual([{ number: 7, head: HEAD, enqueuer: "graphloom-bot" }]);
      expect(github.merges).toEqual([]);
      // GitHub writes the queue's commit from the repository's settings: no message is composed.
      expect(agentJobs).toEqual([]);
      expect(pr(github)).toMatchObject({ state: "open", labels: expect.arrayContaining(["gl:review-passed"]) });
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "merge"]);
      const before = writes(github).length;
      const again = await run("prc-queue-2", base(), github);
      expect(again.report.outcome).toMatchObject({ label: "queued" });
      expect(github.enqueues).toHaveLength(1);
      expect(writes(github)).toHaveLength(before);
    }, 240_000);

    it("never queues one the queue took out at this head, one past maxQueued, or one whose base has no queue, and merges none directly", async () => {
      const removed = await run("prc-queue-removed", base({ setup: withQueue((g) => { g.queueAdd(7, "maintainer"); g.queueRemove(7, "failed_checks"); }) }));
      const full = await run("prc-queue-full", base({ merge: { ...VIA, queue: { maxQueued: 1 } }, setup: withQueue((g) => { g.pulls.push({ number: 8, title: "Other", state: "open", head: "maintainer:other", base: "main", body: "", author: "maintainer", headSha: "e".repeat(40) } as FakePull); g.queueAdd(8, "maintainer"); }) }));
      const none = await run("prc-queue-none", base({ setup: () => {} }));
      for (const [out, text] of [[removed, "removed from the merge queue at this head (failed_checks"], [full, "queue full: 1 of 1 (#8)"], [none, "main has no merge queue"]] as const) {
        expect(out.report, `${out.report.stopReason}: ${out.report.blocker}`).toMatchObject({ status: "succeeded" });
        expect(out.report.outcome).toMatchObject({ label: "merge-waiting" });
        expect(out.report.blocker).toContain(text);
        expect([...out.github.enqueues, ...out.github.merges]).toEqual([]);
      }
    }, 300_000);

    it("a dry run and a missing merge token queue nothing and write no label", async () => {
      const dry = await run("prc-queue-dry", base({ merge: { ...VIA, dryRun: true } }));
      expect(dry.report.outcome).toMatchObject({ label: "queue-dry-run" });
      const ungranted = await run("prc-queue-ungranted", base({ mergeToken: false }));
      expect(ungranted.report.outcome).toMatchObject({ label: "merge-ready" });
      for (const out of [dry, ungranted]) {
        expect(out.github.enqueues).toEqual([]);
        expect(pr(out.github).labels).not.toContain("gl:review-passed");
      }
    }, 240_000);

    it("a head pushed, or an approval dismissed, while the run judges queues nothing", async () => {
      // Merge writes the label before its last reads.
      const inMerge = (g: FakeGitHub) => (pr(g).labels ?? []).includes("gl:review-passed");
      const moved = await run("prc-queue-moved", base({ setup: withQueue(once(inMerge, (g) => g.pushHead(7, "e".repeat(40)))) }));
      expect(moved.report, `${moved.report.stopReason}: ${moved.report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(moved.report.outcome).toMatchObject({ label: "superseded" });
      const dismissed = await run("prc-queue-dismissed", base({ setup: withQueue(once(inMerge, (g) => g.reviews.set(7, [{ ...approvedHead[0]!, state: "DISMISSED" }]))) }));
      expect(dismissed.report.outcome, dismissed.report.blocker).toMatchObject({ label: "merge-waiting" });
      expect(reviewReads(dismissed.github)).toBeGreaterThanOrEqual(2);
      for (const out of [moved, dismissed]) expect(out.github.enqueues).toEqual([]);
    }, 240_000);

    it("an enqueue GitHub refuses ends the run with the reason, not as a merge", async () => {
      const { report, github } = await run("prc-queue-forbidden", base({ pull: { ...clean, enqueueResult: "forbidden" } }));
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "merge-waiting" });
      expect(report.blocker).toContain("may lack the permission");
      expect([...github.enqueues, ...github.merges]).toEqual([]);
    }, 120_000);

    it("a queued one is left alone: behind, conflicting, with runs awaiting approval or without its labels, nothing is written", async () => {
      const route = { enabled: true, reReview: { enabled: true } };
      const queued = withQueue((g) => g.queueAdd(7, "maintainer"));
      const maintain = { update: { scope: "all" } };
      for (const [id, pull] of Object.entries({
        behind: { ...clean, mergeState: "BEHIND" },
        conflict: { ...clean, mergeable: "CONFLICTING", mergeState: "DIRTY" },
        ci: { ...clean, labels: [], checkSuites: [{ status: "completed", conclusion: "action_required" }] },
      } as Record<string, Partial<FakePull>>)) {
        const { report, github } = await run(`prc-queued-${id}`, base({ pull, route, maintain, setup: queued }));
        expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
        expect(report.outcome).toMatchObject({ label: "queued" });
        expect(wrote(github)).toEqual([]);
        expect(pr(github).headSha).toBe(HEAD);
      }
      const older = await run("prc-queued-older", base({ setup: withQueue((g) => { g.queueAdd(7, "maintainer"); g.pushHead(7, HEAD); }) }));
      expect(older.report.outcome).toMatchObject({ label: "merge-waiting" });
      expect(older.report.blocker).toContain("older head");
      expect(wrote(older.github)).toEqual([]);
    }, 480_000);

    it("one queued by hand after Describe is not updated: Update reads the queue right before its write", async () => {
      const setup = withQueue(once((g) => (pr(g).labels ?? []).includes("area/server"), (g) => { g.queueAdd(7, "maintainer"); }));
      const { report, github } = await run("prc-queued-late", base({ pull: { ...clean, mergeState: "BEHIND" }, maintain: { update: { scope: "all" } }, setup }));
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "queued" });
      expect(wrote(github).filter((w) => w.startsWith("PUT"))).toEqual([]);
      expect(pr(github).headSha).toBe(HEAD);
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "update"]);
    }, 120_000);

    it("without merge.via nothing reads the queue, on a repository that has one too", async () => {
      const { report, github } = await run("prc-queue-off", base({ merge: { enabled: true, dryRun: true } }));
      expect(report.outcome).toMatchObject({ label: "merge-dry-run" });
      expect(github.requests.filter((r) => /queue/i.test(JSON.stringify(r)))).toEqual([]);
      expect(github.enqueues).toEqual([]);
    }, 120_000);
  });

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

/**
 * A same-repository pull request #7 (`fix` off the root, one commit of `pr`) on a clone whose `origin` is a local bare
 * repository, `main` moved on by `upstream` since, and the fake GitHub naming #7 at its head as conflicting.
 */
async function branchRun(id: string, pr: Record<string, string>, upstream: Record<string, string>, options: { push?: boolean; fork?: boolean; maintain?: Record<string, unknown>; ci?: Record<string, unknown>; pull?: Partial<FakePull>; reviews?: FakeReview[]; githubTimeoutMs?: number; baseFiles?: FakeFile[]; approve?: boolean; merge?: Record<string, unknown>; setup?: (github: FakeGitHub, helpers: { remote: (...args: string[]) => string }) => void } = {}) {
  const ws = await createTaskWorkspace(scope, {
    graph: "pr-maintain",
    request: "Keep acme/widget#7 current.",
    config: { name: "profile.json", value: profile(options.ci, undefined, options.merge, undefined, options.maintain) },
    files: { "go.mod": "module example.com/widget\n", "widget.go": WIDGET, "CHANGES.md": CHANGES },
    budgets: { jobs: 32, agentInvocations: 4 },
  });
  const home = await scope.tempDir("pr-maintain-contributor-home-");
  const saved = process.env.HOME;
  process.env.HOME = home;
  scope.defer(() => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; });
  const gitRoot = path.join(ws.dir, "github");
  const bare = path.join(gitRoot, "acme", "widget.git");
  await mkdir(path.dirname(bare), { recursive: true });
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: ws.repo.path, encoding: "utf8" }).trim();
  const remote = (...args: string[]): string => execFileSync("git", args, { cwd: options.fork === true ? path.join(gitRoot, "contributor", "widget.git") : bare, encoding: "utf8" }).trim();
  /** The base repository's own refs (`main`), which a fork's branch never moves. */
  const base = (...args: string[]): string => execFileSync("git", args, { cwd: bare, encoding: "utf8" }).trim();
  execFileSync("git", ["clone", "-q", "--bare", ws.repo.path, bare]);
  git("remote", "add", "origin", bare);
  git("fetch", "-q", "origin");
  git("checkout", "-q", "-b", "fix");
  await ws.repo.write(pr);
  await ws.repo.commit("fix: the contributor's change");
  const head = git("rev-parse", "HEAD");
  // A fork's pull request: its branch lives in the fork's repository, and the base repository serves its head as refs/pull/7/head.
  const forkBare = path.join(gitRoot, "contributor", "widget.git");
  if (options.fork === true) {
    await mkdir(path.dirname(forkBare), { recursive: true });
    execFileSync("git", ["clone", "-q", "--bare", ws.repo.path, forkBare]);
    git("push", "-q", forkBare, "fix");
    git("push", "-q", "origin", `${head}:refs/pull/7/head`);
  } else git("push", "-q", "origin", "fix");
  git("checkout", "-q", "main");
  git("branch", "-q", "-D", "fix");
  const other = path.join(ws.dir, "other");
  execFileSync("git", ["clone", "-q", bare, other]);
  const og = (...args: string[]): string => execFileSync("git", args, { cwd: other, encoding: "utf8" }).trim();
  og("config", "user.name", "Upstream");
  og("config", "user.email", "upstream@example.com");
  for (const [file, text] of Object.entries(upstream)) await writeFile(path.join(other, file), text);
  og("add", "-A");
  og("commit", "-q", "-m", "upstream: merged meanwhile");
  og("push", "-q", "origin", "main");
  const github = await startFakeGitHub({
    labels: ["bug", "area/server"],
    milestones: [{ number: 1, title: "0.9.0", state: "open" }],
    issues: [],
    files: options.baseFiles ?? [],
    pulls: [{ number: 7, title: "Greet the widget", state: "open", head: "fix", base: "main", body: "Adds Greet.", author: "contributor", headRepository: options.fork === true ? "contributor/widget" : "acme/widget", headSha: head, mergeable: "CONFLICTING", mergeState: "DIRTY", maintainerCanModify: true, labels: ["bug"], milestone: 1, ...(options.pull ?? {}) }],
  });
  scope.defer(() => github.close());
  github.pullFiles.set(7, Object.keys(pr).map((filename) => ({ filename, additions: 1, deletions: 0 })));
  if (options.reviews !== undefined) github.reviews.set(7, options.reviews);
  options.setup?.(github, { remote });
  const runner: Runner = createBuiltinExecutorRunner({
    packages: [
      { manifest: commandExecutorPackage, ...commandBinding({ timeoutMs: 60_000 }) },
      { manifest: githubExecutorPackage, ...githubBinding({ baseUrl: github.baseUrl, token: "write-token", allowWrites: true }), timeoutMs: options.githubTimeoutMs ?? 20_000 },
      { manifest: githubPushExecutorPackage, ...githubPushBinding({ ...(options.push === false ? {} : { token: "push-token" }), baseUrl: github.baseUrl, gitUrl: `file://${gitRoot}` }) },
      { manifest: githubApproveExecutorPackage, ...githubApproveBinding({ ...(options.approve === true ? { token: "approve-token" } : {}), baseUrl: github.baseUrl }) },
    ],
    fallback: noAgents,
  });
  const report = await createController().run({ taskPath: ws.taskPath, runner, stateRoot: ws.stateRoot, runId: id });
  return { report, github, remote, base, head, runner };
}

const WIDGET = "package widget\n\n// Hello greets.\nfunc Hello() string { return \"hello\" }\n";
const CHANGES = "# Changes by Version\n\nRelease Notes.\n\n## 0.9.0\n\n### Bugs\n\n- Existing fix.\n\n## 0.8.0\n\n- Old.\n";
const withEntry = (entry: string): string => CHANGES.replace("- Existing fix.\n", `- Existing fix.\n${entry}\n`);

describe("pr-maintain's contributor loop: a changelog-only conflict (docs/design-pr-maintain.md §13.5)", () => {
  it("merges a same-repository pull request's changelog-only conflict deterministically and pushes it with the lease: no agent, no local check", async () => {
    const { report, github, remote, head } = await branchRun("prc-changelog", { "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("pushed");
    const pushed = remote("rev-parse", "fix");
    expect(pushed).not.toBe(head);
    expect(remote("rev-parse", `${pushed}^`)).toBe(remote("rev-parse", "main"));
    expect(remote("show", `${pushed}:CHANGES.md`)).toBe(withEntry("- Bye parts.\n- Greet the widget.").trimEnd());
    expect(remote("show", `${pushed}:greet.go`)).toBe("package widget");
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "push"]);
    // Only git work and the changelog's write ran locally: no check in a checkout, no agent.
    const commands = state.evidence.filter((e) => e.kind === "command" && (e.payload as { environment?: unknown }).environment === undefined).map((e) => (e.payload as { command: { id: string } }).command.id);
    expect(commands).toEqual(["pr-apply", "changelog-write", "pr-compose"]);
    // The failing check and preparation, the stale pin and the unnameable toolchain of the profile never came into it.
    expect(state.definition.environment).toBeUndefined();
    expect(state.toolchains).toBeUndefined();
    expect(state.evidence.some((e) => (e.payload as { environment?: unknown } | undefined)?.environment !== undefined)).toBe(false);
    expect(comments(github)).toEqual([]);
  }, 180_000);

  it("merges a fork's changelog-only conflict from the ref GitHub serves its head under and pushes it to the fork's branch with the lease", async () => {
    const { report, github, remote, base, head } = await branchRun("prc-fork-merge", { "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }, { fork: true });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("pushed");
    const pushed = remote("rev-parse", "fix");
    expect(pushed).not.toBe(head);
    // The merge sits on the base's current head, in the fork's repository; the base repository's own branch did not move.
    expect(remote("rev-parse", `${pushed}^`)).toBe(base("rev-parse", "main"));
    expect(remote("show", `${pushed}:CHANGES.md`)).toBe(withEntry("- Bye parts.\n- Greet the widget.").trimEnd());
    expect(remote("show", `${pushed}:greet.go`)).toBe("package widget");
    expect(base("rev-parse", "refs/pull/7/head")).toBe(head);
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "push"]);
    // The head was fetched by ref, not by the fork's branch name; no agent and no check ran.
    const refreshed = state.evidence.map((e) => e.payload as { schema?: string; ref?: string; branch?: string; rebase?: boolean }).filter((p) => p.schema === "run-base-refresh-v1");
    expect(refreshed.some((p) => p.ref === "refs/pull/7/head" && p.rebase === false && p.branch === undefined)).toBe(true);
    const commands = state.evidence.filter((e) => e.kind === "command" && (e.payload as { environment?: unknown }).environment === undefined).map((e) => (e.payload as { command: { id: string } }).command.id);
    expect(commands).toEqual(["pr-apply", "changelog-write", "pr-compose"]);
    expect(comments(github)).toEqual([]);
  }, 180_000);

  it("with merge.via: queue the push reads the queue right before it: one queued meanwhile is not pushed, and an unreadable queue stops the run until a resume reads it (§19.6)", async () => {
    // Describe lists the repository's labels right after its own read of the queue: there the test acts.
    const conflict = [{ "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }] as const;
    const merge = { via: "queue" };
    let reads = 0;
    const held = await branchRun("prc-push-queued", ...conflict, { merge, setup: (g) => { g.mergeQueues.set("main", []); g.onRequest = (req) => { if (req.path.includes("/widget/labels") && reads++ === 0) g.queueAdd(7, "maintainer"); }; } });
    expect(held.report, `${held.report.stopReason}: ${held.report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(held.report.outcome).toMatchObject({ label: "queued" });
    expect(held.remote("rev-parse", "fix")).toBe(held.head);
    expect((await loadRunState(held.report.stateDir)).receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "push"]);

    reads = 0;
    const unread = await branchRun("prc-push-unread", ...conflict, { merge, setup: (g) => { g.mergeQueues.set("main", []); g.onRequest = (req) => { if (req.path.includes("/widget/labels") && reads++ === 0) g.refuseNext("POST", "/graphql", 403, "Resource not accessible"); }; } });
    expect(unread.report).toMatchObject({ status: "stopped", stopReason: "merge queue cannot be read" });
    expect(unread.remote("rev-parse", "fix")).toBe(unread.head);
    const resumed = await createController().resume({ runRef: unread.report.stateDir, runner: unread.runner });
    expect(resumed, `${resumed.stopReason}: ${resumed.blocker}`).toMatchObject({ status: "succeeded" });
    expect(resumed.outcome).toMatchObject({ label: "pushed" });
    expect(unread.remote("rev-parse", "fix")).not.toBe(unread.head);
  }, 300_000);

  it("holds a same-repository pull request whose conflict is not only the changelog, writing nothing to its branch", async () => {
    const { report, github, remote, head } = await branchRun(
      "prc-changelog-code",
      { "widget.go": WIDGET.replace("\"hello\"", "\"hello, fix\""), "CHANGES.md": withEntry("- Greet the widget.") },
      { "widget.go": WIDGET.replace("\"hello\"", "\"hello, main\""), "CHANGES.md": withEntry("- Bye parts.") },
    );
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("held");
    expect(comments(github)[0]!.body).toContain("in widget.go");
    expect(remote("rev-parse", "fix")).toBe(head);
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "hold"]);
  }, 180_000);

  it("holds after merging when pushing is not enabled", async () => {
    const { report, github, remote, head } = await branchRun("prc-changelog-no-push", { "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }, { push: false });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("held");
    expect(comments(github)[0]!.body).toContain("pushing is not enabled");
    expect(remote("rev-parse", "fix")).toBe(head);
  }, 180_000);
  describe("keeping a changelog-conflicting pull request current, then approving its CI (docs/design-pr-maintain.md §13.4, §13.5)", () => {
    const entries = [{ "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }] as const;
    const trusted = {
      ci: { autoApprove: true, trustedWorkflows: [CI_WORKFLOW] },
      baseFiles: [{ path: CI_WORKFLOW, ref: "main", content: "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: go test ./...\n" }],
      githubTimeoutMs: 1_000,
    };
    const approved: FakeReview[] = [{ id: 1, user: "maintainer", body: "", state: "APPROVED", commitId: "d".repeat(40), comments: [] }];
    const stages = async (report: { stateDir: string }) => (await loadRunState(report.stateDir)).receipts.filter((r) => r.valid).map((r) => r.stageId);

    it("approved by the maintainer: merges the changelog, pushes it, and goes on to Approve for the pushed head in the same run", async () => {
      const { report, remote, head } = await branchRun("prc-cl-approved", ...entries, { ...trusted, reviews: approved, maintain: { update: { scope: "all" } } });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      // No run of the pushed commit appears in the fake GitHub (it does not see the git push): the run ends as the push did, after Approve waited.
      expect(report.outcome?.label).toBe("pushed");
      expect(remote("rev-parse", "fix")).not.toBe(head);
      expect(await stages(report)).toEqual(["inspect", "describe", "integrate", "push", "approve"]);
    }, 180_000);

    it("not approved by the maintainer: pushes the merge and approves no CI", async () => {
      const { report, remote, head } = await branchRun("prc-cl-unapproved", ...entries, { ...trusted, maintain: { update: { scope: "all" } } });
      expect(report.outcome?.label).toBe("pushed");
      expect(report.blocker).toContain("CI not approved: no maintainer approval");
      expect(remote("rev-parse", "fix")).not.toBe(head);
      expect(await stages(report)).toEqual(["inspect", "describe", "integrate", "push"]);
    }, 180_000);

    it.each(lostCases)("%s, reapproveAfterUpdate %s: the push loses the approval (%s), and the run ends pushed with CI not approved (#578)", async (who, reapproveAfterUpdate, lost) => {
      const { report, github, remote, head } = await branchRun(`prc-lost-push-${lostCases.findIndex((c) => c[0] === who && c[1] === reapproveAfterUpdate && c[2] === lost)}`, ...entries, {
        ...trusted, reviews: lostReviews(who, "d".repeat(40)), maintain: lostProfile(who, reapproveAfterUpdate), approve: true, pull: { author: APPROVERS[who].author },
        setup: (g, { remote }) => {
          const before = remote("rev-parse", "fix");
          // The fake GitHub does not see the git push: once the branch moves, the pull request it serves is at the pushed head.
          g.onRequest = (req) => { if (req.method === "GET" && req.path === "/repos/acme/widget/pulls/7") g.pulls[0]!.headSha = remote("rev-parse", "fix"); };
          losesApproval(g, lost, () => remote("rev-parse", "fix") !== before);
        },
      });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome).toMatchObject({ label: "pushed", nothingToDeliver: true });
      expect(report.blocker).toContain("CI not approved: no maintainer approval (");
      expect(report.blocker).toContain(LOST_TEXT[lost]);
      if (lost === "dismissed") expect(report.blocker).toContain(`${APPROVERS[who].by.user}'s latest decision is dismissed after the branch write`);
      expect(remote("rev-parse", "fix")).not.toBe(head);
      expect(writes(github).filter((r) => r.path.endsWith("/approve") || r.path === REVIEWS_PATH)).toEqual([]);
      expect(await stages(report)).toEqual(["inspect", "describe", "integrate", "push", ...(reapproveAfterUpdate ? ["reapprove"] : []), "approve"]);
    }, 180_000);

    it("a behind pull request GitHub's update reports conflicting only on the 422 goes to the changelog merge in the same run when the conflict is the changelog's", async () => {
      const behind = { mergeable: "MERGEABLE" as const, mergeState: "BEHIND", behindBy: 1, updateBranch: "conflict" as const };
      const { report, github, remote, head } = await branchRun("prc-cl-update-422", ...entries, { ...trusted, reviews: approved, maintain: { update: { scope: "all" } }, pull: behind });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome?.label).toBe("pushed");
      expect(github.requests.filter((r) => r.method === "PUT" && r.path.endsWith("/update-branch"))).toHaveLength(1);
      expect(remote("rev-parse", "fix")).not.toBe(head);
      expect(remote("show", `${remote("rev-parse", "fix")}:CHANGES.md`)).toBe(withEntry("- Bye parts.\n- Greet the widget.").trimEnd());
      expect(await stages(report)).toEqual(["inspect", "describe", "update", "integrate", "push", "approve"]);
    }, 180_000);

    it("a conflicting pull request is never sent to GitHub's branch update", async () => {
      const { report, github } = await branchRun("prc-cl-no-update", ...entries, { ...trusted, maintain: { update: { scope: "all" } } });
      expect(report.outcome?.label).toBe("pushed");
      expect(github.requests.some((r) => r.method === "PUT" && r.path.endsWith("/update-branch"))).toBe(false);
      expect(await stages(report)).not.toContain("update");
    }, 180_000);

    it("a 422 conflict that is not only the changelog holds, writing nothing to the branch", async () => {
      const behind = { mergeable: "MERGEABLE" as const, mergeState: "BEHIND", behindBy: 1, updateBranch: "conflict" as const };
      const { report, github, remote, head } = await branchRun(
        "prc-cl-update-422-code",
        { "widget.go": WIDGET.replace("\"hello\"", "\"hello, fix\""), "CHANGES.md": withEntry("- Greet the widget.") },
        { "widget.go": WIDGET.replace("\"hello\"", "\"hello, main\""), "CHANGES.md": withEntry("- Bye parts.") },
        { ...trusted, reviews: approved, maintain: { update: { scope: "all" } }, pull: behind },
      );
      expect(report.outcome?.label).toBe("held");
      expect(comments(github)[0]!.body).toContain("in widget.go");
      expect(remote("rev-parse", "fix")).toBe(head);
      expect(await stages(report)).toEqual(["inspect", "describe", "update", "integrate", "hold"]);
    }, 180_000);
  });
});

/**
 * Every shape of contributor run through the real controller, which holds the graph to its declared edges with its own
 * traversal predicate (`forwardRefusal`, packages/controller/src/traversal.ts): a decision for a node the tail's edges do
 * not reach stops the run `undeclared edge`. So a run of every shape that ends `succeeded`, with its receipts on declared
 * edges, is the test and the runtime agreeing. Found live on apache/skywalking-banyandb #1564 (0.12.0): Route's second read of
 * the pull request, made once GitHub had computed `behind`, turned Describe's route to Update from a tail Route.
 */
/** Every visit a run made that came from another by an edge the graph does not declare (the controller's own topology, `runTopology`). */
function forwardRefusalsOf(state: Awaited<ReturnType<typeof loadRunState>>): string[] {
  const topology = runTopology(state.definition);
  const visits = state.visits ?? [];
  const bySeq = new Map(visits.map((v) => [v.seq, v]));
  return visits.flatMap((v) => {
    const from = v.from === undefined ? undefined : bySeq.get(v.from);
    return from !== undefined && !successors(topology, from.stageId).includes(v.stageId) ? [`${from.stageId} → ${v.stageId}`] : [];
  });
}

describe("pr-maintain's contributor loop: every shape of run decides only nodes its edges reach", () => {
  const trusted = {
    ci: { autoApprove: true, trustedWorkflows: [CI_WORKFLOW] },
    baseFiles: [{ path: CI_WORKFLOW, ref: "main", content: "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: go test ./...\n" }],
  };
  const approvedBy: FakeReview[] = [{ id: 1, user: "maintainer", body: "", state: "APPROVED", commitId: "d".repeat(40), comments: [] }];
  const states = {
    blocked: { mergeState: "BLOCKED", mergeable: "MERGEABLE" as const },
    behind: { mergeState: "BEHIND", mergeable: "MERGEABLE" as const, updateDelayReads: 1 },
    conflicting: { mergeState: "DIRTY", mergeable: "CONFLICTING" as const },
    // The #1564 shape: Inspect reads `blocked`, a later read (Approve's, Route's, ...) says `behind`.
    "blocked, behind on a later read": { mergeState: "BLOCKED", mergeable: "MERGEABLE" as const, mergeStateLater: { afterReads: 1, state: "BEHIND" } },
  };
  // `pipeline` (docs/design-pr-maintain.md §17): the review pipeline's options all on (intakeFirst, advance, re-review, ci.approveBeforeReview); only with Route on, where they act.
  type Shape = [approved: boolean, state: keyof typeof states, scope: "default" | "all", route: boolean, kind: "code" | "docs", waiting: boolean, pipeline: boolean, ci: "green" | "red"];
  const shapes: Shape[] = [];
  const names = Object.keys(states) as Array<keyof typeof states>;
  for (const approved of [false, true]) for (const state of names) for (const scope of ["default", "all"] as const) for (const route of [false, true]) {
    // A code change with runs waiting for approval or none (the #1564 path ends in Route only when nothing waits); a documents-only one needs no runs.
    for (const pipeline of route ? [false, true] : [false]) {
      for (const waiting of [false, true]) shapes.push([approved, state, scope, route, "code", waiting, pipeline, "green"]);
      if (state !== "conflicting") shapes.push([approved, state, scope, route, "docs", false, pipeline, "green"]);
      // Red CI on a head with no branch work due, up to date or behind its base (#579).
      if (route && state !== "conflicting" && scope === "default") shapes.push([approved, state, scope, route, "code", false, pipeline, "red"]);
    }
  }

  it.each(shapes)("approved %s, %s, update.scope %s, route %s, %s change, runs waiting %s, pipeline %s, CI %s: succeeds on declared edges", async (approved, state, scope, route, kind, waiting, pipeline, ci) => {
    // A run id is at most 64 characters: the shape's index names the run.
    const id = `prc-sweep-${shapes.findIndex((x) => x[0] === approved && x[1] === state && x[2] === scope && x[3] === route && x[4] === kind && x[5] === waiting && x[6] === pipeline && x[7] === ci)}`;
    const { report, github } = await run(id, {
      ...trusted,
      ...(pipeline ? { ci: { ...trusted.ci, approveBeforeReview: true } } : {}),
      ...(approved ? { reviews: approvedBy } : {}),
      ...(route ? { route: pipeline ? { enabled: true, intakeFirst: true, advance: { enabled: true }, reReview: { enabled: true }, unknownKind: "lean" } : { enabled: true } } : {}),
      ...(scope === "all" ? { maintain: { update: { scope: "all" } } } : {}),
      files: kind === "docs" ? ["docs/design/x.md"] : ["server/widget.go"],
      workflowRuns: waiting ? [{ id: 501, name: "CI", path: CI_WORKFLOW, headSha: HEAD }] : [],
      pull: { labels: kind === "docs" ? ["documentation"] : ["bug"], milestone: 1, ...structuredClone(states[state]), updateRuns: [{ id: 601, name: "CI", path: CI_WORKFLOW }], checkSuites: [{ status: "completed", conclusion: ci === "green" ? "success" : "failure" }], commitStatuses: [{ context: "ci/legacy", state: "success" }] },
    });
    expect(`${report.stopReason ?? ""} ${report.blocker ?? ""}`).not.toMatch(/undeclared edge|no route of declared edges/);
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    const st = await loadRunState(report.stateDir);
    expect(forwardRefusalsOf(st)).toEqual([]);
    // Where a code change ends in Route (no conflict, no update due, no run waiting), its label is its review's when CI is green, behind or
    // not (#579); red CI is the author's only on a head that is not behind.
    if (route && kind === "code" && !waiting && state !== "conflicting" && !(state === "behind" && scope === "all")) {
      const stage = (pr(github).labels ?? []).filter((l) => l.startsWith("gl:"));
      expect(stage).toEqual(ci === "green" ? [pipeline ? "gl:intake-review" : "gl:code-review"] : state === "blocked" ? ["gl:awaiting-author"] : []);
    }
  }, 180_000);
});

describe("pr-maintain's re-approval of a dismissed approval (docs/design-pr-maintain.md §14.6)", () => {
  const ANCHOR = "d".repeat(40);
  const MARKER = "<!-- graphloom:reapproval of ";
  const reapprove = { reapproveAfterUpdate: true };
  /** The person approved at ANCHOR (review 1); a push dismissed it. */
  const dismissed: FakeReview[] = [{ id: 1, user: "maintainer", body: "LGTM", state: "DISMISSED", commitId: ANCHOR, comments: [] }];
  const pushDismissal = { event: "review_dismissed", created_at: "2026-09-02T00:00:00Z", actor: { login: "github-actions" }, dismissed_review: { review_id: 1, state: "approved", dismissal_commit_id: HEAD } };
  const patch = (line: string): string => `@@ -1,3 +1,4 @@\n ctx\n-old\n+${line}`;
  const entry = { filename: "CHANGES.md", additions: 1, deletions: 0, patch: "@@ -10,3 +10,4 @@\n - x\n+- Greet the widget (#7)\n - y" };
  const compare = (code: string) => (g: FakeGitHub) => {
    g.viewer = "maintainer";
    g.timeline.set(7, [pushDismissal]);
    g.compareFiles.set(ANCHOR, [{ filename: "server/widget.go", additions: 1, deletions: 1, patch: patch("new one") }, entry]);
    g.compareFiles.set(HEAD, [{ filename: "server/widget.go", additions: 1, deletions: 1, patch: patch(code) }, { ...entry, patch: entry.patch.replace("@@ -10,3 +10,4 @@", "@@ -77,3 +77,4 @@") }]);
  };
  const base = { merge: reapprove, reApprovalCheck: true, approveToken: true, reviews: dismissed, setup: compare("new one") };
  const stageIds = async (report: { stateDir: string }) => (await loadRunState(report.stateDir)).receipts.filter((r) => r.valid).map((r) => r.stageId);
  const submitted = (g: FakeGitHub) => g.reviews.get(7)!.filter((r) => r.state === "APPROVED");

  it("a push-dismissed approval whose code and changelog entry are unchanged is approved again on the head, with the marker, on the approve token alone", async () => {
    const { report, github } = await run("prc-reapprove", base);
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "reapproved", nothingToDeliver: true });
    expect(report.blocker).toContain(`approval of ${ANCHOR.slice(0, 12)} was dismissed by a push`);
    const [review] = submitted(github);
    expect(review).toMatchObject({ state: "APPROVED", commitId: HEAD });
    expect(review!.body).toContain(`${MARKER}${ANCHOR} -->`);
    expect(review!.body).toContain("patch-id equal");
    // One review written, with the approve token; no other write.
    const posts = writes(github).filter((r) => r.path.endsWith("/pulls/7/reviews"));
    expect(posts).toHaveLength(1);
    expect(posts[0]!.authorization).toBe("Bearer approve-token");
    expect(writes(github).filter((r) => !r.path.endsWith("/pulls/7/reviews") && r.authorization === "Bearer approve-token")).toEqual([]);
    expect(await stageIds(report)).toEqual(["inspect", "describe", "reapprove"]);
  }, 120_000);

  it("code that differs from the approved commit is not re-approved: the reason names it and nothing is written", async () => {
    const { report, github } = await run("prc-reapprove-code", { ...base, setup: compare("a different line") });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "not-reapproved" });
    expect(report.blocker).toContain(`not re-approved: code differs in server/widget.go, from the approved ${ANCHOR.slice(0, 12)}`);
    expect(submitted(github)).toEqual([]);
    expect(writes(github).filter((r) => r.path.endsWith("/reviews"))).toEqual([]);
  }, 120_000);

  it("a manual dismissal is never undone, and a changes-requested review in force stops it too", async () => {
    const manual = await run("prc-reapprove-manual", { ...base, setup: (g) => { compare("new one")(g); g.timeline.set(7, [{ event: "review_dismissed", actor: { login: "maintainer" }, dismissed_review: { review_id: 1, state: "approved", dismissal_message: "not yet" } }]); } });
    expect(manual.report.outcome).toMatchObject({ label: "not-reapproved" });
    expect(manual.report.blocker).toContain("dismissed by hand");
    expect(submitted(manual.github)).toEqual([]);
    const changes = await run("prc-reapprove-changes", { ...base, reviews: [...dismissed, { id: 2, user: "reviewer", body: "no", state: "CHANGES_REQUESTED", commitId: HEAD, comments: [] }] });
    expect(changes.report.outcome).toMatchObject({ label: "not-reapproved" });
    expect(changes.report.blocker).toContain("reviewer has a request for changes");
    expect(submitted(changes.github)).toEqual([]);
  }, 240_000);

  it("an anchored commit GitHub no longer serves is no approval: not re-approved, with why", async () => {
    const { report, github } = await run("prc-reapprove-gone", { ...base, refuse: [["GET", `/repos/acme/widget/compare/main...${ANCHOR}`, 404]] });
    expect(report.outcome).toMatchObject({ label: "not-reapproved" });
    expect(report.blocker).toContain(`approved commit ${ANCHOR.slice(0, 12)} cannot be read`);
    expect(submitted(github)).toEqual([]);
  }, 120_000);

  it("a second update compares against the person's approval, not the automatic one", async () => {
    const automatic: FakeReview = { id: 2, user: "maintainer", body: `Automatic re-approval.\n\n${MARKER}${ANCHOR} -->`, state: "DISMISSED", commitId: "e".repeat(40), comments: [] };
    const { report, github } = await run("prc-reapprove-chain", { ...base, reviews: [...dismissed, automatic], setup: (g) => { compare("new one")(g); g.timeline.set(7, [pushDismissal, { ...pushDismissal, dismissed_review: { ...pushDismissal.dismissed_review, review_id: 2 } }]); } });
    expect(report.outcome).toMatchObject({ label: "reapproved" });
    expect(submitted(github).at(-1)).toMatchObject({ commitId: HEAD });
    expect(submitted(github).at(-1)!.body).toContain(`${MARKER}${ANCHOR} -->`);
    // The comparison read the person's commit, never the automatic approval's.
    expect(github.requests.some((r) => r.path.includes(`compare/main...${"e".repeat(40)}`))).toBe(false);
  }, 120_000);

  it("the setting off is unchanged behaviour: the run is an ordinary one and nothing is approved", async () => {
    const { report, github } = await run("prc-reapprove-off", { ...base, merge: { enabled: true } });
    expect(report.outcome).toMatchObject({ label: "nothing-to-approve" });
    expect(submitted(github)).toEqual([]);
    expect(github.requests.some((r) => r.path.includes("/compare/"))).toBe(false);
    expect(await stageIds(report)).toEqual(["inspect", "describe", "approve"]);
  }, 120_000);

  it("without the approve grant a re-approval that is due stops for the operator's authority, naming github.approveTokenEnv", async () => {
    const { report, github } = await run("prc-reapprove-nogrant", { ...base, approveToken: false });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("re-approval not enabled");
    expect(report.blocker).toContain("github.approveTokenEnv");
    expect(submitted(github)).toEqual([]);
  }, 120_000);

  it("GitHub's refusal (a protection rule that bars the pusher's own approval) stops with needs: authority, naming the rule; nothing is approved", async () => {
    const { report, github } = await run("prc-reapprove-refused", { ...base, refuse: [["POST", "/repos/acme/widget/pulls/7/reviews", 422]] });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("re-approval refused");
    expect(report.blocker).toContain("most recent reviewable push");
    expect(submitted(github)).toEqual([]);
  }, 120_000);

  it("a 5xx on the approval is read back and tried once more, never approving twice; a second one stops the run for the operator", async () => {
    const once = await run("prc-reapprove-5xx", { ...base, refuse: [["POST", "/repos/acme/widget/pulls/7/reviews", 502]] });
    expect(once.report.outcome).toMatchObject({ label: "reapproved" });
    expect(submitted(once.github)).toHaveLength(1);
    const twice = await run("prc-reapprove-5xx-twice", { ...base, refuse: [["POST", "/repos/acme/widget/pulls/7/reviews", 502], ["POST", "/repos/acme/widget/pulls/7/reviews", 502]] });
    expect(twice.report.status).toBe("stopped");
    expect(twice.report.stopReason).toMatch(/^job failed: approval outcome unknown/);
    expect(submitted(twice.github)).toEqual([]);
  }, 240_000);

  describe("right after the changelog merge's push", () => {
    const entries = [{ "greet.go": "package widget\n", "CHANGES.md": withEntry("- Greet the widget.") }, { "CHANGES.md": withEntry("- Bye parts.") }] as const;
    const after = (g: FakeGitHub, { remote }: { remote: (...args: string[]) => string }) => {
      // The fake GitHub does not see the git push: once the branch moves, the pull request it serves is at the pushed head.
      g.onRequest = (req) => { if (req.method === "GET" && req.path === "/repos/acme/widget/pulls/7") g.pulls[0]!.headSha = remote("rev-parse", "fix"); };
      g.viewer = "maintainer";
      g.timeline.set(7, [pushDismissal]);
      const same = [{ filename: "greet.go", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+package widget" }, { filename: "CHANGES.md", additions: 1, deletions: 0, patch: "@@ -8,3 +8,4 @@\n - Existing fix.\n+- Greet the widget.\n" }];
      g.compareFiles.set(ANCHOR, same);
      g.compareFiles.set("*", same);
    };
    const options = { reviews: dismissed, maintain: { merge: reapprove }, setup: after, approve: true };

    it("reads the reviews again and approves the pushed head before CI is approved, in the same run", async () => {
      const { report, github, remote, head } = await branchRun("prc-cl-reapprove", ...entries, options);
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome?.label).toBe("pushed");
      const pushed = remote("rev-parse", "fix");
      expect(pushed).not.toBe(head);
      const [review] = submitted(github);
      expect(review).toMatchObject({ state: "APPROVED", commitId: pushed });
      expect(review!.body).toContain(`${MARKER}${ANCHOR} -->`);
      expect(report.blocker).toContain("re-approved pull request #7");
      const state = await loadRunState(report.stateDir);
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "integrate", "push", "reapprove", "approve"]);
    }, 180_000);

    it("code that changed in the push is not re-approved, and the run ends pushed as before", async () => {
      const { report, github } = await branchRun("prc-cl-reapprove-code", ...entries, { ...options, setup: (g, h) => { after(g, h); g.compareFiles.set("*", [{ filename: "greet.go", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+package widget\n+// changed" }]); } });
      expect(report.outcome?.label).toBe("pushed");
      expect(report.blocker).toContain("not re-approved: code differs");
      expect(submitted(github)).toEqual([]);
    }, 180_000);
  });
});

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
