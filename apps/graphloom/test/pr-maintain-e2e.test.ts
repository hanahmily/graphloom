// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * pr-maintain end to end (docs/design-pr-maintain.md §11): the real controller loads the plugin in its child host and
 * runs it against a Go repository whose remote is a local bare repository, with the real command executor, the real
 * GitHub executors against the fake GitHub, the real push executor pushing to that bare repository, and a scripted
 * resolver. Nothing reaches the network.
 */
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { JobSpec } from "@graphloom/sdk";
import { createBuiltinExecutorRunner, type Runner } from "@graphloom/runner";
import { createController, loadRunState } from "@graphloom/controller";
import { commandBinding, commandExecutorPackage } from "@graphloom/executor-command";
import { githubBinding, githubExecutorPackage, githubPushBinding, githubPushExecutorPackage } from "@graphloom/executor-github";
import { startFakeGitHub, type FakeGitHub } from "@graphloom/executor-github/testing";
import { createScope, createTaskWorkspace, execFileAsync, goVersion, repoRoot, type TaskWorkspace } from "@graphloom/testkit";

const GO = goVersion();
const scope = createScope();
afterEach(() => scope.dispose());

/** One Go build cache for every case of the file (each case still has its own HOME): the cases build the same module. */
let goCache = "";
const fileScope = createScope();
beforeAll(async () => {
  goCache = await fileScope.tempDir("pr-maintain-gocache-");
  await execFileAsync("npm", ["run", "build", "-w", "@graphloom/plugin-pr-maintain"], { cwd: repoRoot });
}, 180_000);
afterAll(() => fileScope.dispose());

const GO_MOD = "module example.com/widget\n\ngo 1.21\n";
const WIDGET = "package widget\n\n// Hello greets.\nfunc Hello() string { return \"hello\" }\n";

function profile(maintain?: Record<string, unknown>, changelog = false): Record<string, unknown> {
  return {
    graphs: {
      "issue-fix": {
        ...(changelog ? { changelog: { path: "CHANGES.md", rule: "first-release-section-entry" } } : {}),
        name: "widget",
        project: "acme/widget",
        issues: { owner: "acme", repo: "widget" },
        environment: { checks: [{ id: "ocr", argv: ["sh", "-c", "echo /nonexistent/ocr"] }, { id: "go", argv: ["go", "version"] }] },
        regression: { runner: "go-test", timeoutMs: 300_000 },
        commands: [
          { id: "vet", argv: ["go", "vet", "./..."], requirement: "builds", tier: "cheap", timeoutMs: 300_000 },
          { id: "unit", argv: ["go", "test", "./..."], requirement: "builds", timeoutMs: 300_000 },
          { id: "final", argv: ["sh", "-c", "test -f go.mod"], requirement: "final-checks", tier: "final" },
        ],
        testPaths: { suffixes: ["_test.go"] },
        protectedPaths: [],
        planning: { reach: "Every caller." },
        implementation: { conventions: "Go." },
        review: { language: "Go", testFiles: "Go test files", rules: [] },
        pullRequest: { checklist: [], footer: [] },
      },
      ...(maintain !== undefined ? { "pr-maintain": maintain } : {}),
    },
  };
}

interface Env {
  ws: TaskWorkspace;
  git: (...args: string[]) => string;
  /** Run git in the bare "GitHub" repository. */
  remote: (...args: string[]) => string;
  github: FakeGitHub;
  gitRoot: string;
  head: string;
  base: string;
  home: string;
}

/**
 * A clone of `acme/widget` whose `origin` is a local bare repository, the pull request #7 `fix/7` on it (`pr` commits
 * off the root), `main` moved on by `upstream` since, and the fake GitHub naming #7 at its head.
 */
async function makeEnv(pr: Array<Record<string, string>>, upstream: Record<string, string>, options: { request?: string; maintain?: Record<string, unknown>; changes?: string } = {}): Promise<Env> {
  const ws = await createTaskWorkspace(scope, {
    graph: "pr-maintain",
    request: options.request ?? "Keep acme/widget#7 current.",
    config: { name: "profile.json", value: profile(options.maintain, options.changes !== undefined) },
    files: { "go.mod": GO_MOD, "widget.go": WIDGET, ...(options.changes !== undefined ? { "CHANGES.md": options.changes } : {}) },
    budgets: { jobs: 64, agentInvocations: 6 },
  });
  const home = await scope.tempDir("pr-maintain-home-");
  const gitRoot = path.join(ws.dir, "github");
  const bare = path.join(gitRoot, "acme", "widget.git");
  await mkdir(path.dirname(bare), { recursive: true });
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: ws.repo.path, encoding: "utf8", env: { ...process.env, HOME: home } }).trim();
  const remote = (...args: string[]): string => execFileSync("git", args, { cwd: bare, encoding: "utf8", env: { ...process.env, HOME: home } }).trim();
  execFileSync("git", ["clone", "-q", "--bare", ws.repo.path, bare]);
  git("remote", "add", "origin", bare);
  git("fetch", "-q", "origin");
  git("checkout", "-q", "-b", "fix/7");
  for (const [i, files] of pr.entries()) {
    await ws.repo.write(files);
    await ws.repo.commit(`fix: step ${i + 1}`);
  }
  const head = git("rev-parse", "HEAD");
  git("push", "-q", "origin", "fix/7");
  git("checkout", "-q", "main");
  // main moves on in GitHub, from another clone: the operator's clone does not have it yet.
  const other = path.join(ws.dir, "other");
  execFileSync("git", ["clone", "-q", bare, other]);
  const og = (...args: string[]): string => execFileSync("git", args, { cwd: other, encoding: "utf8" }).trim();
  og("config", "user.name", "Upstream");
  og("config", "user.email", "upstream@example.com");
  for (const [file, text] of Object.entries(upstream)) await writeFile(path.join(other, file), text);
  if (Object.keys(upstream).length > 0) {
    og("add", "-A");
    og("commit", "-q", "-m", "upstream: merged meanwhile");
    og("push", "-q", "origin", "main");
  }
  const base = remote("rev-parse", "main");
  const github = await startFakeGitHub({ pulls: [{ number: 7, title: "Greet the widget", state: "open", head: "fix/7", base: "main", body: "Adds Greet.", headSha: head, author: "dev" }] });
  scope.defer(() => github.close());
  // A temporary HOME (git, Go's caches): never the operator's.
  const saved = Object.fromEntries(["HOME", "GOCACHE", "GOPATH", "GOTOOLCHAIN", "GOFLAGS"].map((k) => [k, process.env[k]]));
  scope.defer(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  Object.assign(process.env, { HOME: home, GOCACHE: goCache, GOPATH: path.join(goCache, "gopath"), GOTOOLCHAIN: "local", GOFLAGS: "-mod=mod" });
  return { ws, git, remote, github, gitRoot, head, base, home };
}

/** The scripted resolver: on the Integrate node it writes `resolved` (or answers `unresolvable`). */
function resolver(resolved: Record<string, string> | "unresolvable"): Runner & { jobs: JobSpec[] } {
  const jobs: JobSpec[] = [];
  return {
    jobs,
    // Declared as the coding agent, so the run pins it as it would the real one.
    async describeExecutors() {
      return [{ id: "graphloom.coding-agent/run", digest: "scripted", source: "in-process", isolation: "in-process", builtin: false }];
    },
    async runJob(job, ctx) {
      jobs.push(job);
      if (resolved !== "unresolvable") for (const [file, text] of Object.entries(resolved)) await writeFile(path.join(ctx.worktreePath, file), text);
      const output = resolved === "unresolvable"
        ? { status: "unresolvable", summary: "both sides change Hello's text", files: [], question: "Which greeting should Hello return?" }
        : { status: "resolved", summary: "kept both greetings", files: Object.keys(resolved).map((p) => ({ path: p, resolution: "both sides" })) };
      return { status: "ok", summary: "done", runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation, evidence: [{ kind: "other", payload: { codingAgent: { harness: "claude-code", status: "completed", output } } }] };
    },
  };
}

function runner(env: Env, agents: Runner, push: { token?: string } = { token: "push-token" }): Runner {
  return createBuiltinExecutorRunner({
    packages: [
      { manifest: commandExecutorPackage, ...commandBinding({ timeoutMs: 600_000 }) },
      { manifest: githubExecutorPackage, ...githubBinding({ baseUrl: env.github.baseUrl, token: "read-token" }) },
      { manifest: githubPushExecutorPackage, ...githubPushBinding({ ...push, baseUrl: env.github.baseUrl, gitUrl: `file://${env.gitRoot}` }) },
    ],
    fallback: agents,
  });
}

const GREET = "package widget\n\n// Greet greets by name.\nfunc Greet(name string) string { return \"hi \" + name }\n";
const GREET_TEST = "package widget\n\nimport \"testing\"\n\nfunc TestGreet(t *testing.T) {\n\tif Greet(\"w\") != \"hi w\" {\n\t\tt.Fatal(Greet(\"w\"))\n\t}\n}\n";

describe.skipIf(GO === undefined)("pr-maintain on a Go repository", () => {
  it("rebases a pull request that is behind, runs its own test and the profile's checks there, and force-pushes with the lease", async () => {
    const env = await makeEnv([{ "greet.go": GREET }, { "greet_test.go": GREET_TEST }], { "farewell.go": "package widget\n\n// Bye parts.\nfunc Bye() string { return \"bye\" }\n" });
    const agents = resolver({});
    const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, agents), stateRoot: env.ws.stateRoot, runId: "prm-clean" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded", stopReason: "complete" });
    expect(report.outcome).toMatchObject({ label: "pushed", nothingToDeliver: true });
    const pushed = env.remote("rev-parse", "fix/7");
    expect(pushed).not.toBe(env.head);
    // The two commits replayed onto main's head, their subjects kept; the tree holds both sides.
    expect(env.remote("rev-parse", `${pushed}~2`)).toBe(env.base);
    expect(env.remote("log", "--format=%s", `${env.base}..${pushed}`).split("\n")).toEqual(["fix: step 2", "fix: step 1"]);
    expect(env.remote("show", `${pushed}:farewell.go`)).toContain("func Bye");
    expect(env.remote("show", `${pushed}:greet_test.go`)).toBe(GREET_TEST.trimEnd());
    expect(agents.jobs).toEqual([]);
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(expect.arrayContaining(["inspect", "integrate", "check", "push"]));
    // The pull request's own test ran on the rebased change through the profile's runner, with the tiers.
    const ran = state.evidence.filter((e) => e.kind === "command" && (e.payload as { checkout?: { phase?: string } }).checkout?.phase === "run").map((e) => (e.payload as { command: { id: string } }).command.id);
    expect(ran).toEqual(["pr-test-1", "vet", "unit", "final"]);
    // The push went to the pull request's head branch, its lease the head the run started from.
    const push = env.github.requests.filter((r) => r.path === "/repos/acme/widget/pulls/7");
    expect(push.length).toBeGreaterThan(1);
    expect(state.runBase?.commit).toBe(env.base);
  }, 600_000);

  it("is a cheap no-op for a pull request that is up to date: no integration, nothing pushed", async () => {
    const env = await makeEnv([{ "greet.go": GREET }], {});
    const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, resolver({})), stateRoot: env.ws.stateRoot, runId: "prm-noop" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "up-to-date", nothingToDeliver: true });
    expect(env.remote("rev-parse", "fix/7")).toBe(env.head);
    const state = await loadRunState(report.stateDir);
    expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(["inspect"]);
    expect(state.evidence.filter((e) => e.kind === "command").map((e) => (e.payload as { command: { id: string } }).command.id).filter((id) => id.startsWith("pr-"))).toEqual(["pr-status"]);
  }, 300_000);

  it("resolves a text conflict with the resolver, keeping both sides, checks the result and pushes one commit with the head's message", async () => {
    const env = await makeEnv([{ "widget.go": WIDGET.replace("\"hello\"", "\"hello, fix\"") }], { "widget.go": WIDGET.replace("\"hello\"", "\"hello, main\"") });
    const both = WIDGET.replace("\"hello\"", "\"hello, fix and main\"");
    const agents = resolver({ "widget.go": both });
    const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, agents), stateRoot: env.ws.stateRoot, runId: "prm-conflict" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("pushed");
    expect(agents.jobs).toHaveLength(1);
    expect(agents.jobs[0]).toMatchObject({ stageId: "integrate", purpose: "work", writeScope: ["widget.go"], resultSchema: "integration-resolution-v1" });
    const assignment = (agents.jobs[0]!.input as { assignment: string }).assignment;
    expect(assignment).toContain("pull request #7 (Greet the widget)");
    expect(assignment).toContain("hello, main");
    const pushed = env.remote("rev-parse", "fix/7");
    expect(env.remote("rev-parse", `${pushed}^`)).toBe(env.base);
    expect(env.remote("log", "-1", "--format=%s", pushed)).toBe("fix: step 1");
    expect(env.remote("show", `${pushed}:widget.go`)).toBe(both.trimEnd());
  }, 600_000);

  it("stops with the evidence when the checks fail on the rebased change (a clash git cannot see), and pushes nothing", async () => {
    // Both sides add a function Greet in different files: no text conflict, but the package no longer builds.
    const env = await makeEnv([{ "greet.go": GREET }, { "greet_test.go": GREET_TEST }], { "hello_greet.go": "package widget\n\n// Greet greets.\nfunc Greet(name string) string { return \"hello \" + name }\n" });
    const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, resolver({})), stateRoot: env.ws.stateRoot, runId: "prm-clash" });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("checks fail on the rebased pull request");
    expect(report.blocker).toContain("Greet redeclared");
    expect(report.blocker).toContain("Nothing was pushed");
    expect(env.remote("rev-parse", "fix/7")).toBe(env.head);
  }, 600_000);

  it("asks the operator the integration-conflict question when the resolver cannot resolve the conflict", async () => {
    const env = await makeEnv([{ "widget.go": WIDGET.replace("\"hello\"", "\"hello, fix\"") }], { "widget.go": WIDGET.replace("\"hello\"", "\"hello, main\"") });
    const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, resolver("unresolvable")), stateRoot: env.ws.stateRoot, runId: "prm-unresolvable" });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("rebase needs the maintainer");
    expect(report.blocker).toContain("Which greeting should Hello return?");
    const state = await loadRunState(report.stateDir);
    expect(JSON.stringify(state)).toContain("integration-conflict");
    expect(env.remote("rev-parse", "fix/7")).toBe(env.head);
  }, 600_000);

  it("never overwrites a head that moved during the run: the lease is lost, nothing is pushed, and the run ends superseded", async () => {
    const env = await makeEnv([{ "greet.go": GREET }], { "farewell.go": "package widget\n\n// Bye parts.\nfunc Bye() string { return \"bye\" }\n" });
    const inner = runner(env, resolver({}));
    let moved = "";
    // Someone pushes to the pull request just before GraphLoom's push.
    const racing: Runner = {
      ...inner,
      async runJob(job, ctx) {
        if (job.executor?.id === "graphloom.github/push-branch" && moved === "") {
          const other = path.join(env.ws.dir, "racer");
          execFileSync("git", ["clone", "-q", "-b", "fix/7", path.join(env.gitRoot, "acme", "widget.git"), other]);
          await appendFile(path.join(other, "greet.go"), "\n// A reviewer's fixup.\n");
          execFileSync("git", ["-c", "user.name=Reviewer", "-c", "user.email=r@example.com", "commit", "-qam", "fixup"], { cwd: other });
          execFileSync("git", ["push", "-q", "origin", "fix/7"], { cwd: other });
          moved = execFileSync("git", ["rev-parse", "HEAD"], { cwd: other, encoding: "utf8" }).trim();
        }
        return inner.runJob(job, ctx);
      },
    };
    const report = await createController().run({ taskPath: env.ws.taskPath, runner: racing, stateRoot: env.ws.stateRoot, runId: "prm-lease" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("superseded");
    expect(env.remote("rev-parse", "fix/7")).toBe(moved);
  }, 600_000);

  it("with merge.via: queue a pull request in the merge queue is not pushed: the run ends queued, and the branch keeps its head (§19.6)", async () => {
    const env = await makeEnv([{ "greet.go": GREET }], { "farewell.go": "package widget\n\n// Bye parts.\nfunc Bye() string { return \"bye\" }\n" }, { maintain: { merge: { via: "queue" } } });
    env.github.mergeQueues.set("main", []);
    env.github.queueAdd(7, "dev");
    const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, resolver({})), stateRoot: env.ws.stateRoot, runId: "prm-queued" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome).toMatchObject({ label: "queued", nothingToDeliver: true });
    expect(env.remote("rev-parse", "fix/7")).toBe(env.head);
  }, 600_000);

  it("stops before pushing when pushing is not enabled, leaving the rebased, checked branch for the operator", async () => {
    const env = await makeEnv([{ "greet.go": GREET }], { "farewell.go": "package widget\n\n// Bye parts.\nfunc Bye() string { return \"bye\" }\n" });
    const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, resolver({}), {}), stateRoot: env.ws.stateRoot, runId: "prm-no-push" });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("pushing not enabled");
    expect(report.blocker).toContain("github.pushTokenEnv");
    const branch = /local branch (pr-maintain\/7-[0-9a-f]{12})/.exec(report.blocker ?? "")?.[1];
    expect(branch).toBeDefined();
    expect(env.git("rev-parse", `${branch!}^`)).toBe(env.base);
    expect(env.remote("rev-parse", "fix/7")).toBe(env.head);
    expect(env.github.requests.some((r) => r.method !== "GET" && r.path !== "/graphql")).toBe(false);
  }, 600_000);

  describe("the changelog (docs/design-pr-maintain.md §13.5)", () => {
    const CHANGES = "# Changes by Version\n\nRelease Notes.\n\n## 0.9.0\n\n### Features\n\n- Existing feature.\n\n## 0.8.0\n\n- Old.\n";
    const mine = "- Greet the widget by name.";
    const theirs = "- Bye parts.";

    it("merges a changelog-only conflict deterministically, with no resolver: both entries once, then checks and pushes", async () => {
      const env = await makeEnv(
        [{ "greet.go": GREET, "CHANGES.md": CHANGES.replace("- Existing feature.\n", `- Existing feature.\n${mine}\n`) }],
        { "farewell.go": "package widget\n\n// Bye parts.\nfunc Bye() string { return \"bye\" }\n", "CHANGES.md": CHANGES.replace("- Existing feature.\n", `- Existing feature.\n${theirs}\n`) },
        { changes: CHANGES },
      );
      const agents = resolver({});
      const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, agents), stateRoot: env.ws.stateRoot, runId: "prm-changelog" });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome?.label).toBe("pushed");
      // No resolver: the merge is the plugin's own, written by one small command job.
      expect(agents.jobs).toEqual([]);
      const pushed = env.remote("rev-parse", "fix/7");
      expect(env.remote("show", `${pushed}:CHANGES.md`)).toBe(CHANGES.replace("- Existing feature.\n", `- Existing feature.\n${theirs}\n${mine}\n`).trimEnd());
      expect(env.remote("show", `${pushed}:farewell.go`)).toContain("func Bye");
      const state = await loadRunState(report.stateDir);
      const ids = state.evidence.filter((e) => e.kind === "command").map((e) => (e.payload as { command: { id: string } }).command.id);
      expect(ids).toContain("changelog-write");
      expect(state.receipts.filter((r) => r.valid).map((r) => r.stageId)).toEqual(expect.arrayContaining(["integrate", "check", "push"]));
    }, 600_000);

    it("moves the entry a clean rebase left under a version the base released meanwhile into the new first section", async () => {
      const released = CHANGES.replace("## 0.9.0\n", "## 0.10.0\n\n### Features\n\n- Newer feature.\n\n## 0.9.0\n");
      const env = await makeEnv(
        [{ "greet.go": GREET, "CHANGES.md": CHANGES.replace("- Existing feature.\n", `- Existing feature.\n${mine}\n`) }],
        { "CHANGES.md": released },
        { changes: CHANGES },
      );
      const agents = resolver({});
      const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, agents), stateRoot: env.ws.stateRoot, runId: "prm-changelog-release" });
      expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
      expect(report.outcome?.label).toBe("pushed");
      expect(agents.jobs).toEqual([]);
      const pushed = env.remote("rev-parse", "fix/7");
      expect(env.remote("show", `${pushed}:CHANGES.md`)).toBe(released.replace("- Newer feature.\n", `- Newer feature.\n${mine}\n`).trimEnd());
    }, 600_000);
  });

  it("ends superseded without work when the pull request moved since the task was written for another head", async () => {
    const env = await makeEnv([{ "greet.go": GREET }], { "farewell.go": "package widget\n" }, { request: `Keep acme/widget#7 at ${"0".repeat(40)} current.` });
    const report = await createController().run({ taskPath: env.ws.taskPath, runner: runner(env, resolver({})), stateRoot: env.ws.stateRoot, runId: "prm-moved" });
    expect(report, `${report.stopReason}: ${report.blocker}`).toMatchObject({ status: "succeeded" });
    expect(report.outcome?.label).toBe("superseded");
    expect(env.remote("rev-parse", "fix/7")).toBe(env.head);
  }, 300_000);
});
