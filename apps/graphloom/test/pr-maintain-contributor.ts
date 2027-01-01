// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What pr-maintain's contributor-loop suites share (docs/design-pr-maintain.md §13): the real controller loads the plugin in its
 * child host with `holds: "label"` and runs it on other authors' pull requests, with the real GitHub executors (the
 * sandboxed package on the write token, the push package on the push token) against the fake GitHub. The contributor
 * loop runs no local command and no agent, so there is no Go here. Nothing reaches the network.
 *
 * The suites are the files `pr-maintain-contributor*.test.ts`, listed in `tiers.ts`: several, so CI's shards and vitest's workers share them.
 */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll } from "vitest";
import type { JobSpec } from "@graphloom/sdk";
import { createBuiltinExecutorRunner, type Runner } from "@graphloom/runner";
import { createController, loadRunState, runTopology } from "@graphloom/controller";
import { successors } from "@graphloom/sdk";
import { commandBinding, commandExecutorPackage } from "@graphloom/executor-command";
import { githubApproveBinding, githubApproveExecutorPackage, githubBinding, githubExecutorPackage, githubMergeBinding, githubMergeExecutorPackage, githubPushBinding, githubPushExecutorPackage } from "@graphloom/executor-github";
import { startFakeGitHub, type FakeCommit, type FakeFile, type FakeGitHub, type FakeIssue, type FakePull, type FakeReview, type FakeReviewComment, type FakeWorkflowRun } from "@graphloom/executor-github/testing";
import { createScope, createTaskWorkspace } from "@graphloom/testkit";
import { buildOnce } from "./build-once.js";

export const scope = createScope();
afterEach(() => scope.dispose());
beforeAll(() => buildOnce("@graphloom/plugin-pr-maintain", 180_000), 200_000);

export const HEAD = "a".repeat(40);
export const CI_WORKFLOW = ".github/workflows/ci.yml";

export function profile(ci?: Record<string, unknown>, classify?: Record<string, unknown>, merge?: Record<string, unknown>, route?: Record<string, unknown>, extra?: Record<string, unknown>): Record<string, unknown> {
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

export interface Case {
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
  /** An author reminder check's request (`… (author reminder check)`, §23), which names no head. */
  reminderCheck?: boolean;
  setup?: (github: FakeGitHub) => void;
  commits?: FakeCommit[];
  reviewComments?: FakeReviewComment[];
  /** Files of the base branch (workflow files). */
  baseFiles?: FakeFile[];
  /** Whether the runner grants the GitHub write executors (the write token); true when absent. */
  githubWrites?: boolean;
  /** The GitHub executors' default job timeout (ms): a wait for the updated head's runs lasts three quarters of it. */
  githubTimeoutMs?: number;
  /** The run's job budget; 32 when absent, half the graph's default. */
  jobs?: number;
}

export async function run(id: string, c: Case = {}, existing?: FakeGitHub): Promise<{ report: Awaited<ReturnType<ReturnType<typeof createController>["run"]>>; github: FakeGitHub; runner: Runner; agentJobs: JobSpec[] }> {
  const ws = await createTaskWorkspace(scope, {
    graph: "pr-maintain",
    request: c.reminderCheck === true ? "Keep acme/widget#7 (author reminder check) current." : `Keep acme/widget#7 at ${HEAD}${c.reReviewCheck === true ? " (re-review check)" : c.reApprovalCheck === true ? " (re-approval check)" : ""} current.`,
    config: { name: "profile.json", value: profile(c.ci, c.classify, c.merge, c.route, c.maintain) },
    files: { "go.mod": "module example.com/widget\n" },
    budgets: { jobs: c.jobs ?? 32, agentInvocations: 4 },
  });
  const home = await scope.tempDir("pr-maintain-contributor-home-");
  const saved = process.env.HOME;
  process.env.HOME = home;
  scope.defer(() => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; });
  const github = existing ?? await startFakeGitHub({
    labels: c.labels ?? ["bug", "enhancement", "documentation", "area/server"],
    milestones: [{ number: 1, title: "0.8.0", state: "open" }, { number: 2, title: "0.9.0", state: "open" }],
    issues: c.issues ?? [{ number: 3, title: "It breaks", state: "open", labels: ["bug"], milestone: 1 }],
    workflowRuns: structuredClone(c.workflowRuns ?? []),
    files: c.baseFiles ?? [],
    pulls: [{ number: 7, title: "Fix the widget", state: "open", head: "contributor:fix", base: "main", body: "Fixes #3.", author: "contributor", headRepository: "contributor/widget", headSha: HEAD, mergeable: "MERGEABLE", mergeState: "BLOCKED", maintainerCanModify: true, behindBy: 2, ...c.pull }],
  });
  if (existing === undefined) {
    scope.defer(() => github.close());
    github.pullFiles.set(7, (c.files ?? ["server/widget.go"]).map((filename) => ({ filename, additions: 1, deletions: 0 })));
    for (const [method, path, status] of c.refuse ?? []) github.refuseNext(method, path, status);
    // A copy: a branch update dismisses approvals in place, and cases share their reviews.
    if (c.reviews !== undefined) github.reviews.set(7, structuredClone(c.reviews));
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
export const noAgents: Runner = {
  async describeExecutors() {
    return [];
  },
  async runJob(job, ctx) {
    return { status: "failed", summary: `no agent in the contributor loop, got ${job.kind} ${job.executor?.id ?? ""}`, runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation };
  },
};

/** The scripted classifier: declared as the coding agent, it answers every job with `answer`, or fails definitely. */
export function classifierAgent(answer: Record<string, unknown> | "fail", jobs: JobSpec[]): Runner {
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
export const LOST = ["dismissed", "unread", "partial"] as const;
export type Lost = (typeof LOST)[number];
export const REVIEWS_PATH = "/repos/acme/widget/pulls/7/reviews";

/**
 * A repository that dismisses stale approvals on a push, as the fake GitHub shows it: once `moved` says the head is another one,
 * every approval reads DISMISSED. Then `unread` refuses the reviews from then on, and `partial` has more of them than the run reads.
 */
export function losesApproval(g: FakeGitHub, lost: Lost, moved: () => boolean): void {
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
export const LOST_TEXT: Record<Lost, string> = { dismissed: "is dismissed after the branch write", unread: "could not be read again", partial: "not all read again" };
/** Who approved (docs/design-pr-maintain.md §13.4): the maintainer a contributor's pull request, or, live on apache/skywalking-banyandb#1611, another committer the maintainer's own (`merge.selfApproval`). */
export const APPROVERS = {
  "a contributor's, approved by the maintainer": { author: "contributor", by: { user: "maintainer", association: "MEMBER" }, includeAuthor: false },
  "the maintainer's own, approved by another committer": { author: "maintainer", by: { user: "carol", association: "MEMBER" }, includeAuthor: true },
} as const;
export const lostCases = (Object.keys(APPROVERS) as Array<keyof typeof APPROVERS>).flatMap((who) => [false, true].flatMap((reapproveAfterUpdate) => LOST.filter((lost) => lost === "dismissed" || !APPROVERS[who].includeAuthor).map((lost) => [who, reapproveAfterUpdate, lost] as const)));
export const lostProfile = (who: keyof typeof APPROVERS, reapproveAfterUpdate: boolean): Record<string, unknown> => ({
  update: { scope: "all" },
  loop: { author: "maintainer", includeAuthor: APPROVERS[who].includeAuthor },
  merge: { enabled: false, selfApproval: "committer", ...(reapproveAfterUpdate ? { reapproveAfterUpdate } : {}) },
});
export const lostReviews = (who: keyof typeof APPROVERS, commitId: string): FakeReview[] => [{ id: 1, ...APPROVERS[who].by, body: "LGTM", state: "APPROVED", commitId, comments: [] }];

export const writes = (g: FakeGitHub) => g.requests.filter((r) => r.method !== "GET" && r.path !== "/graphql");
export const pr = (g: FakeGitHub) => g.pulls[0]!;
export const comments = (g: FakeGitHub) => g.comments.get(7) ?? [];

/** The maintainer's approval on the head, and a pull request GitHub calls clean with every check passed (merging, §14 and §19). */
export const approvedHead: FakeReview[] = [{ id: 1, user: "maintainer", body: "", state: "APPROVED", commitId: HEAD, comments: [] }];
export const clean: Partial<FakePull> = { mergeState: "CLEAN", behindBy: 0, labels: ["bug"], checkSuites: [{ status: "completed", conclusion: "success" }] };

/**
 * A same-repository pull request #7 (`fix` off the root, one commit of `pr`) on a clone whose `origin` is a local bare
 * repository, `main` moved on by `upstream` since, and the fake GitHub naming #7 at its head as conflicting.
 */
export async function branchRun(id: string, pr: Record<string, string>, upstream: Record<string, string>, options: { push?: boolean; fork?: boolean; maintain?: Record<string, unknown>; ci?: Record<string, unknown>; pull?: Partial<FakePull>; reviews?: FakeReview[]; githubTimeoutMs?: number; baseFiles?: FakeFile[]; approve?: boolean; merge?: Record<string, unknown>; setup?: (github: FakeGitHub, helpers: { remote: (...args: string[]) => string }) => void } = {}) {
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

export const WIDGET = "package widget\n\n// Hello greets.\nfunc Hello() string { return \"hello\" }\n";
export const CHANGES = "# Changes by Version\n\nRelease Notes.\n\n## 0.9.0\n\n### Bugs\n\n- Existing fix.\n\n## 0.8.0\n\n- Old.\n";
export const withEntry = (entry: string): string => CHANGES.replace("- Existing fix.\n", `- Existing fix.\n${entry}\n`);

/** Every visit a run made that came from another by an edge the graph does not declare (the controller's own topology, `runTopology`). */
export function forwardRefusalsOf(state: Awaited<ReturnType<typeof loadRunState>>): string[] {
  const topology = runTopology(state.definition);
  const visits = state.visits ?? [];
  const bySeq = new Map(visits.map((v) => [v.seq, v]));
  return visits.flatMap((v) => {
    const from = v.from === undefined ? undefined : bySeq.get(v.from);
    return from !== undefined && !successors(topology, from.stageId).includes(v.stageId) ? [`${from.stageId} → ${v.stageId}`] : [];
  });
}
