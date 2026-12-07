// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain's contributor loop end to end (docs/design-pr-maintain.md §13): the real controller loads the plugin in its
 * child host with `holds: "label"` and runs it on other authors' pull requests, with the real GitHub executors (the
 * sandboxed package on the write token, the push package on the push token) against the fake GitHub. The contributor
 * loop runs no local command and no agent, so there is no Go here. Nothing reaches the network.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createBuiltinExecutorRunner, type Runner } from "@graphloom/runner";
import { createController, loadRunState } from "@graphloom/controller";
import { commandBinding, commandExecutorPackage } from "@graphloom/executor-command";
import { githubBinding, githubExecutorPackage, githubPushBinding, githubPushExecutorPackage } from "@graphloom/executor-github";
import { startFakeGitHub, type FakeGitHub, type FakeIssue, type FakePull } from "@graphloom/executor-github/testing";
import { createScope, createTaskWorkspace, execFileAsync, repoRoot } from "@graphloom/testkit";

const scope = createScope();
afterEach(() => scope.dispose());
const fileScope = createScope();
beforeAll(async () => {
  await execFileAsync("npm", ["run", "build", "-w", "@graphloom/plugin-pr-maintain"], { cwd: repoRoot });
}, 180_000);
afterAll(() => fileScope.dispose());

const HEAD = "a".repeat(40);

function profile(): Record<string, unknown> {
  return {
    graphs: {
      "issue-fix": {
        name: "widget",
        project: "acme/widget",
        issues: { owner: "acme", repo: "widget" },
        environment: { checks: [{ id: "ocr", argv: ["sh", "-c", "echo /nonexistent/ocr"] }, { id: "git", argv: ["git", "--version"] }] },
        regression: { runner: "go-test" },
        commands: [{ id: "unit", argv: ["sh", "-c", "exit 1"], requirement: "builds" }],
        testPaths: { suffixes: ["_test.go"] },
        protectedPaths: [],
        planning: { reach: "Every caller." },
        implementation: { conventions: "Go." },
        review: { language: "Go", testFiles: "Go test files", rules: [] },
        pullRequest: { checklist: [], footer: [] },
      },
      "pr-maintain": {
        holds: "label",
        loop: { author: "maintainer" },
        routing: { feature: ["enhancement"], fix: ["bug", "documentation"] },
        areas: { "server/**": "area/server" },
        documents: ["docs/design/**"],
        milestone: { default: "0.9.0" },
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
}

async function run(id: string, c: Case = {}, existing?: FakeGitHub): Promise<{ report: Awaited<ReturnType<ReturnType<typeof createController>["run"]>>; github: FakeGitHub; runner: Runner }> {
  const ws = await createTaskWorkspace(scope, {
    graph: "pr-maintain",
    request: `Keep acme/widget#7 at ${HEAD} current.`,
    config: { name: "profile.json", value: profile() },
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
    pulls: [{ number: 7, title: "Fix the widget", state: "open", head: "contributor:fix", base: "main", body: "Fixes #3.", author: "contributor", headRepository: "contributor/widget", headSha: HEAD, mergeable: "MERGEABLE", mergeState: "BLOCKED", maintainerCanModify: true, behindBy: 2, ...c.pull }],
  });
  if (existing === undefined) {
    scope.defer(() => github.close());
    github.pullFiles.set(7, (c.files ?? ["server/widget.go"]).map((filename) => ({ filename, additions: 1, deletions: 0 })));
    for (const [method, path, status] of c.refuse ?? []) github.refuseNext(method, path, status);
  }
  const runner: Runner = createBuiltinExecutorRunner({
    packages: [
      { manifest: commandExecutorPackage, ...commandBinding({ timeoutMs: 60_000 }) },
      { manifest: githubExecutorPackage, ...githubBinding({ baseUrl: github.baseUrl, token: "write-token", allowWrites: true }) },
      { manifest: githubPushExecutorPackage, ...githubPushBinding({ ...(c.push === false ? {} : { token: "push-token" }), baseUrl: github.baseUrl }) },
    ],
    fallback: noAgents,
  });
  const report = await createController().run({ taskPath: ws.taskPath, runner, stateRoot: ws.stateRoot, runId: id });
  return { report, github, runner };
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
    // Describe's labels are refused (returned, recorded); Hold's label write is refused too, which stops the run (no supervisor).
    const { report, github, runner } = await run("prc-resume", { pull: { mergeable: "CONFLICTING", mergeState: "DIRTY" }, refuse: [["POST", "/repos/acme/widget/issues/7/labels", 403], ["POST", "/repos/acme/widget/issues/7/labels", 403]] });
    expect(report.status).toBe("stopped");
    expect((await loadRunState(report.stateDir)).receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe"]);
    const resumed = await createController().resume({ runRef: report.stateDir, runner });
    expect(resumed, `${resumed.stopReason}: ${resumed.blocker}`).toMatchObject({ status: "succeeded" });
    expect(resumed.outcome?.label).toBe("held");
    expect(resumed.blocker).toContain("could not be added");
    // Describe's refused write was not tried again; Hold's was.
    expect(pr(github).labels).toEqual(["gl:needs-maintainer"]);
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

  it("holds a conflicting pull request with gl:needs-maintainer (created) and one comment; the run succeeds, so the loop is not held; a second run comments no more", async () => {
    const { report, github } = await run("prc-conflict", { pull: { mergeable: "CONFLICTING", mergeState: "DIRTY" } });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("held");
    expect(github.labels).toContain("gl:needs-maintainer");
    expect(pr(github).labels).toEqual(expect.arrayContaining(["bug", "area/server", "gl:needs-maintainer"]));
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
    const { report, github } = await run("prc-update", { pull: { labels: ["bug", "gl:review-passed"], milestone: 1, mergeState: "BEHIND", updateDelayReads: 1 } });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("updated");
    expect(pr(github).headSha).not.toBe(HEAD);
    const put = github.requests.filter((r) => r.method === "PUT");
    expect(put.map((r) => r.path)).toEqual(["/repos/acme/widget/pulls/7/update-branch"]);
    // The push package's token, never the write token.
    expect(put[0]!.authorization).toBe("Bearer push-token");
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "update"]);
  }, 120_000);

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

  it("holds a pull request whose runs await approval, for the maintainer to approve in GitHub", async () => {
    const { report, github } = await run("prc-approval", { pull: { checkSuites: [{ status: "completed", conclusion: "action_required" }] } });
    expect(report.outcome?.label).toBe("held");
    expect(comments(github)[0]!.body).toContain("waiting for a maintainer to approve them");
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect", "describe", "approve", "hold"]);
  }, 120_000);

  it("leaves the maintainer's own pull request alone: not-listed at Inspect", async () => {
    const { report, github } = await run("prc-maintainer", { pull: { author: "maintainer", mergeable: "CONFLICTING", mergeState: "DIRTY" } });
    expect(report.outcome?.label).toBe("not-listed");
    expect(writes(github)).toEqual([]);
  }, 120_000);
});
