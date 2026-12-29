// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { GITHUB_GIT_URL_ENV, GITHUB_PUSH_CREDENTIAL, GITHUB_PUSH_EXECUTOR_IDS, githubPushBinding, githubPushExecutorPackage } from "./package.js";
import { executors, gitUrl } from "./push.js";
import { startFakeGitHub, type FakeGitHub, type FakePull, type FakeRepository } from "./testing/fake-github.js";

// The push executor through the SDK contract, against a fake GitHub API and a local bare repository standing in for the
// head repository (GRAPHLOOM_GITHUB_GIT_URL points git at a directory). No network, a temporary HOME.

const TOKEN = "ghp_push_secret_token_value";
const OWNER = "octo";
const REPO = "demo";

let root: string;
let savedHome: string | undefined;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "gl-push-"));
  savedHome = process.env.HOME;
  process.env.HOME = path.join(root, "home");
  execFileSync("mkdir", ["-p", process.env.HOME]);
});
afterAll(() => {
  process.env.HOME = savedHome;
  delete process.env[GITHUB_GIT_URL_ENV];
  rmSync(root, { recursive: true, force: true });
});
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" }).trim();

interface Fixture {
  worktree: string;
  remote: string;
  /** The pull request's head the run started from. */
  head: string;
  /** The rebased commit to push. */
  commit: string;
  server: FakeGitHub;
}

let seq = 0;
async function fixture(pull: Partial<FakePull> = {}, repositories?: FakeRepository[]): Promise<Fixture> {
  seq += 1;
  const dir = path.join(root, `case-${seq}`);
  const gitBase = path.join(dir, "remotes");
  const remote = path.join(gitBase, OWNER, `${REPO}.git`);
  execFileSync("mkdir", ["-p", path.dirname(remote)]);
  git(dir, "init", "--bare", "-q", remote);
  const worktree = path.join(dir, "work");
  git(dir, "init", "-q", worktree);
  writeFileSync(path.join(worktree, "a.txt"), "base\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-qm", "base");
  git(worktree, "push", "-q", remote, "HEAD:refs/heads/main");
  git(worktree, "checkout", "-qb", "fix/7");
  writeFileSync(path.join(worktree, "a.txt"), "change\n");
  git(worktree, "commit", "-qam", "change");
  const head = git(worktree, "rev-parse", "HEAD");
  git(worktree, "push", "-q", remote, "HEAD:refs/heads/fix/7");
  // The "rebased" commit: another commit with the same change on a newer base.
  git(worktree, "checkout", "-q", "main");
  writeFileSync(path.join(worktree, "b.txt"), "newer base\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "-qm", "newer base");
  writeFileSync(path.join(worktree, "a.txt"), "change\n");
  git(worktree, "commit", "-qam", "change (rebased)");
  const commit = git(worktree, "rev-parse", "HEAD");
  const server = await startFakeGitHub({
    pulls: [{ number: 7, title: "fix", state: "open", head: "fix/7", base: "main", body: "", headSha: head, ...pull }],
    ...(repositories !== undefined ? { repositories } : {}),
  });
  cleanups.push(() => server.close());
  process.env[GITHUB_GIT_URL_ENV] = `file://${gitBase}`;
  return { worktree, remote, head, commit, server };
}

interface Output {
  status: "ok" | "failed" | "conflict";
  summary: string;
  effects?: string;
  evidence?: { kind: string; payload: { github: Record<string, unknown> } }[];
}

async function push(f: Fixture, input: Record<string, unknown> = {}, token: string | null = TOKEN): Promise<Output> {
  const def = executors[0] as ExecutorDefinition;
  const full = { owner: OWNER, repo: REPO, number: 7, headRef: "fix/7", expectedHead: f.head, commit: f.commit, idempotencyKey: "push-7", ...input };
  if (def.inputSchema && !def.inputSchema(full)) return { status: "failed", summary: "input failed schema validation" };
  process.env[GITHUB_API_URL_ENV] = f.server.baseUrl;
  return (await def.execute(full, {
    runId: "run-1",
    operationId: `op-${seq}`,
    generation: 1,
    worktreePath: f.worktree,
    artifactDir: os.tmpdir(),
    credentials: { get: async (name) => (name === GITHUB_PUSH_CREDENTIAL && token !== null ? token : undefined) },
  })) as Output;
}

const remoteHead = (f: Fixture): string => git(f.worktree, "ls-remote", f.remote, "refs/heads/fix/7").split("\t")[0]!;
const outcome = (o: Output): unknown => o.evidence?.[0]?.payload.github.outcome;

describe("push package", () => {
  it("declares its executors in one unrestricted package with its own credential", () => {
    expect(executors.map((e) => e.id)).toEqual([...GITHUB_PUSH_EXECUTOR_IDS]);
    expect(GITHUB_PUSH_EXECUTOR_IDS).toContain("graphloom.github/publish-branch");
    expect(executors[0]!.effect).toBe("write");
    expect(githubPushExecutorPackage.isolation).toBe("unrestricted");
    expect(githubPushExecutorPackage.credentials).toEqual([GITHUB_PUSH_CREDENTIAL]);
    expect(githubPushExecutorPackage.entryModule).toMatch(/push\.js$/);
  });

  it("grants the write effect only with a token", () => {
    expect(githubPushBinding()).toEqual({ allowedEffects: ["read"], allowUnrestricted: true });
    expect(githubPushBinding({ token: "t", baseUrl: "http://gh" })).toEqual({
      allowedEffects: ["read", "write"],
      credentials: { [GITHUB_PUSH_CREDENTIAL]: "t" },
      env: { [GITHUB_API_URL_ENV]: "http://gh" },
      allowUnrestricted: true,
    });
  });

  it("derives where git pushes from the API URL", () => {
    expect(gitUrl({})).toBe("https://github.com");
    expect(gitUrl({ [GITHUB_API_URL_ENV]: "https://ghe.example.com/api/v3" })).toBe("https://ghe.example.com");
    expect(gitUrl({ [GITHUB_GIT_URL_ENV]: "file:///tmp/remotes/" })).toBe("file:///tmp/remotes");
  });

  it("refuses an input that names a branch git would read as an option or a range", () => {
    const def = executors[0] as ExecutorDefinition;
    const ok = { owner: OWNER, repo: REPO, number: 7, headRef: "fix/7", expectedHead: "a".repeat(40), commit: "b".repeat(40), idempotencyKey: "k" };
    expect(def.inputSchema!(ok)).toBe(true);
    for (const headRef of ["-f", "a..b", "x.lock", "a/", "a@{1}"]) expect(def.inputSchema!({ ...ok, headRef })).toBe(false);
    expect(def.inputSchema!({ ...ok, extra: 1 })).toBe(false);
    expect(def.inputSchema!({ ...ok, commit: "abc" })).toBe(false);
  });
});

describe("push-branch", () => {
  it("pushes with the lease on the head the run started from", async () => {
    const f = await fixture();
    const r = await push(f);
    expect(r.status).toBe("ok");
    expect(outcome(r)).toBe("pushed");
    expect(remoteHead(f)).toBe(f.commit);
    expect(r.evidence?.[0]?.payload.github).toMatchObject({ operation: "push-branch", headRepository: `${OWNER}/${REPO}`, headRef: "fix/7", expectedHead: f.head, commit: f.commit });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    // The token travels in the Authorization header of the API reads only, never in a URL.
    expect(f.server.requests.every((q) => !q.path.includes(TOKEN))).toBe(true);
    expect(f.server.requests.some((q) => q.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("reconciles a push that already landed", async () => {
    const f = await fixture();
    git(f.worktree, "push", "-qf", f.remote, `${f.commit}:refs/heads/fix/7`);
    const r = await push(f);
    expect(r.status).toBe("ok");
    expect(outcome(r)).toBe("reconciled");
  });

  it("never overwrites a head that moved: the lease is lost", async () => {
    const f = await fixture();
    git(f.worktree, "checkout", "-q", "fix/7");
    writeFileSync(path.join(f.worktree, "c.txt"), "someone else\n");
    git(f.worktree, "add", "-A");
    git(f.worktree, "commit", "-qm", "someone else");
    const moved = git(f.worktree, "rev-parse", "HEAD");
    git(f.worktree, "push", "-q", f.remote, "HEAD:refs/heads/fix/7");
    const r = await push(f);
    // A lost lease is settled (nothing changed on the remote): ok, with the outcome and the head found.
    expect(r.status).toBe("ok");
    expect(outcome(r)).toBe("lease-lost");
    expect(r.evidence?.[0]?.payload.github.remoteHead).toBe(moved);
    expect(remoteHead(f)).toBe(moved);
  });

  it("refuses without the push credential", async () => {
    const f = await fixture();
    const r = await push(f, {}, null);
    expect(r.status).toBe("failed");
    expect(r.summary).toMatch(/github\.pushTokenEnv/);
    expect(remoteHead(f)).toBe(f.head);
  });

  it.each([
    ["a closed pull request", { state: "closed" as const }, undefined, {}, /is closed/],
    ["a merged pull request", { merged: true }, undefined, {}, /is merged/],
    ["a head branch the pull request does not name", {}, undefined, { headRef: "other" }, /head branch is "fix\/7"/],
    ["the base branch", { head: "main", base: "main" }, undefined, { headRef: "main" }, /base branch/],
    ["the default branch", {}, [{ fullName: `${OWNER}/${REPO}`, defaultBranch: "fix/7" }], {}, /default branch/],
    ["a protected branch", {}, [{ fullName: `${OWNER}/${REPO}`, protectedBranches: ["fix/7"] }], {}, /protected branch/],
    ["a deleted fork", { headRepository: null }, undefined, {}, /no head repository/],
  ])("refuses %s", async (_name, pull, repositories, input, why) => {
    const f = await fixture(pull, repositories);
    const r = await push(f, input);
    expect(r.status).toBe("failed");
    expect(outcome(r)).toBe("refused");
    expect(r.summary).toMatch(why);
    expect(remoteHead(f)).toBe(f.head);
  });

  it("refuses a commit the run's repository does not hold", async () => {
    const f = await fixture();
    const r = await push(f, { commit: "1".repeat(40) });
    expect(r.status).toBe("failed");
    expect(r.summary).toMatch(/not in the run's repository/);
    expect(remoteHead(f)).toBe(f.head);
  });

  it("pushes to a fork's head repository, never the base repository", async () => {
    const f = await fixture({ headRepository: "forker/demo", head: "forker:fix/7" });
    const fork = path.join(path.dirname(path.dirname(f.remote)), "forker", "demo.git");
    execFileSync("git", ["clone", "-q", "--bare", f.remote, fork]);
    const r = await push(f);
    expect(r.status).toBe("ok");
    expect(r.evidence?.[0]?.payload.github.headRepository).toBe("forker/demo");
    expect(git(f.worktree, "ls-remote", fork, "refs/heads/fix/7").split("\t")[0]).toBe(f.commit);
    expect(remoteHead(f)).toBe(f.head);
  });

  it("reports a push the remote rejects, with the branch unchanged", async () => {
    const f = await fixture();
    // A server-side hook that declines every update stands in for a rule GitHub enforces.
    writeFileSync(path.join(f.remote, "hooks", "pre-receive"), "#!/bin/sh\necho 'declined by policy' >&2\nexit 1\n", { mode: 0o755 });
    const r = await push(f);
    expect(r.status).toBe("failed");
    expect(outcome(r)).toBe("rejected");
    expect(r.summary).toMatch(/declined by policy/);
    expect(remoteHead(f)).toBe(f.head);
  });
});

describe("publish-branch", () => {
  const publisher = executors.find((e) => e.id === "graphloom.github/publish-branch") as ExecutorDefinition;
  const published = async (f: Fixture, input: Record<string, unknown> = {}, token: string | null = TOKEN): Promise<Output> => {
    const full = { owner: OWNER, repo: REPO, branch: "fix/8", commit: f.commit, idempotencyKey: "publish-8", ...input };
    if (publisher.inputSchema && !publisher.inputSchema(full)) return { status: "failed", summary: "input failed schema validation" };
    process.env[GITHUB_API_URL_ENV] = f.server.baseUrl;
    return (await publisher.execute(full, {
      runId: "run-1",
      operationId: `op-${seq}`,
      generation: 1,
      worktreePath: f.worktree,
      artifactDir: os.tmpdir(),
      credentials: { get: async (name) => (name === GITHUB_PUSH_CREDENTIAL && token !== null ? token : undefined) },
    })) as Output;
  };
  const headOf = (f: Fixture, branch = "fix/8"): string | undefined => git(f.worktree, "ls-remote", f.remote, `refs/heads/${branch}`).split("\t")[0] || undefined;

  it("creates a branch that does not exist, with the lease on its absence, and reports it", async () => {
    const f = await fixture();
    const r = await published(f);
    expect(r.status).toBe("ok");
    expect(outcome(r)).toBe("created");
    expect(headOf(f)).toBe(f.commit);
    expect(r.evidence?.[0]?.payload.github).toMatchObject({ operation: "publish-branch", repository: `${OWNER}/${REPO}`, branch: "fix/8", commit: f.commit });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(f.server.requests.every((q) => !q.path.includes(TOKEN))).toBe(true);
  });

  it("reconciles a publish that already landed, and never pushes twice", async () => {
    const f = await fixture();
    expect(outcome(await published(f))).toBe("created");
    const again = await published(f);
    expect(again.status).toBe("ok");
    expect(outcome(again)).toBe("reconciled");
    expect(headOf(f)).toBe(f.commit);
  });

  it("moves the branch only while it stands at the commit the run left there", async () => {
    const f = await fixture();
    await published(f, { commit: f.head });
    expect(headOf(f)).toBe(f.head);
    const moved = await published(f, { replaces: f.head });
    expect(moved.status).toBe("ok");
    expect(outcome(moved)).toBe("replaced");
    expect(headOf(f)).toBe(f.commit);
  });

  it("refuses a branch that exists and holds something else, with or without a replaces", async () => {
    const f = await fixture();
    // fix/7 exists at the pull request's head, which this run never made.
    const bare = await published(f, { branch: "fix/7" });
    expect(bare.status).toBe("failed");
    expect(outcome(bare)).toBe("refused");
    expect(bare.summary).toMatch(/not the run's own earlier delivery/);
    // A refusal changed nothing: it is a definite failure a graph may take back with onFailure "return".
    expect(bare.effects).toBe("none");
    const wrong = await published(f, { branch: "fix/7", replaces: "1".repeat(40) });
    expect(outcome(wrong)).toBe("refused");
    expect(git(f.worktree, "ls-remote", f.remote, "refs/heads/fix/7").split("\t")[0]).toBe(f.head);
  });

  it.each([
    ["the default branch", [{ fullName: `${OWNER}/${REPO}`, defaultBranch: "fix/8" }], /default branch/],
    ["a protected branch", [{ fullName: `${OWNER}/${REPO}`, protectedBranches: ["fix/8"] }], /protected branch/],
  ])("refuses %s", async (_name, repositories, why) => {
    const f = await fixture({}, repositories);
    const r = await published(f);
    expect(r.status).toBe("failed");
    expect(outcome(r)).toBe("refused");
    expect(r.summary).toMatch(why);
    expect(headOf(f)).toBeUndefined();
  });

  it("reports an unreadable remote as an unknown outcome to retry, not as a refusal", async () => {
    const f = await fixture();
    process.env[GITHUB_GIT_URL_ENV] = `file://${path.join(root, "nowhere")}`;
    const r = await published(f);
    expect(r.status).toBe("failed");
    expect(outcome(r)).toBe("ambiguous");
    expect(r.summary).toMatch(/nothing was pushed/);
  });

  it("refuses without the push credential and for a commit the run's repository does not hold", async () => {
    const f = await fixture();
    const none = await published(f, {}, null);
    expect(none.status).toBe("failed");
    expect(none.summary).toMatch(/github\.pushTokenEnv/);
    const missing = await published(f, { commit: "1".repeat(40) });
    expect(missing.summary).toMatch(/not in the run's repository/);
    expect(headOf(f)).toBeUndefined();
  });

  it("pushes to the repository it is given: a fork, never the project", async () => {
    const f = await fixture();
    const fork = path.join(path.dirname(path.dirname(f.remote)), "forker", "demo.git");
    execFileSync("git", ["init", "-q", "--bare", fork]);
    const r = await published(f, { owner: "forker", repo: "demo" });
    expect(outcome(r)).toBe("created");
    expect(git(f.worktree, "ls-remote", fork, "refs/heads/fix/8").split("\t")[0]).toBe(f.commit);
    expect(headOf(f)).toBeUndefined();
  });

  it("reports a push the remote rejects, with nothing created", async () => {
    const f = await fixture();
    writeFileSync(path.join(f.remote, "hooks", "pre-receive"), "#!/bin/sh\necho 'declined by policy' >&2\nexit 1\n", { mode: 0o755 });
    const r = await published(f);
    expect(r.status).toBe("failed");
    expect(outcome(r)).toBe("rejected");
    expect(r.summary).toMatch(/declined by policy/);
    expect(headOf(f)).toBeUndefined();
  });

  it("refuses an input that names a branch git would read as an option, and an unknown key", () => {
    const ok = { owner: OWNER, repo: REPO, branch: "fix/8", commit: "b".repeat(40), idempotencyKey: "k" };
    expect(publisher.inputSchema!(ok)).toBe(true);
    for (const branch of ["-f", "a..b", "x.lock", "a/", "a@{1}"]) expect(publisher.inputSchema!({ ...ok, branch })).toBe(false);
    expect(publisher.inputSchema!({ ...ok, extra: 1 })).toBe(false);
    expect(publisher.inputSchema!({ ...ok, replaces: "abc" })).toBe(false);
  });
});
