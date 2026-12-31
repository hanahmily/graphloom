// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors } from "./executors.js";
import { GITHUB_CREDENTIAL } from "./package.js";
import { startFakeGitHub, type FakeGitHub } from "./testing/fake-github.js";

const TOKEN = "ghp_fake_secret_token_value";
const HEAD = "1111111111111111111111111111111111111111";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

async function fake(): Promise<FakeGitHub> {
  const server = await startFakeGitHub({
    pulls: [
      {
        number: 7,
        title: "Add feature",
        state: "open",
        head: "acme:feature",
        base: "main",
        body: "Adds the feature",
        author: "alice",
        labels: ["enhancement"],
        headSha: HEAD,
        baseSha: "2222222222222222222222222222222222222222",
        draft: true,
      },
    ],
  });
  cleanups.push(() => server.close());
  return server;
}

interface Output {
  status: "ok" | "failed" | "conflict";
  summary: string;
  evidence?: { kind: string; payload: unknown }[];
  retryAfterMs?: number;
}

let opSeq = 0;
async function run(server: FakeGitHub, id: string, input: unknown, token: string | undefined = TOKEN): Promise<Output> {
  const def = executors.find((e) => e.id === `graphloom.github/${id}`) as ExecutorDefinition | undefined;
  if (!def) throw new Error(`no executor ${id}`);
  if (def.inputSchema && !def.inputSchema(input)) {
    return { status: "failed", summary: `executor ${def.id}: input failed schema validation` };
  }
  opSeq += 1;
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await def.execute(input, {
    runId: "run-1",
    operationId: `op-${opSeq}`,
    generation: 1,
    worktreePath: os.tmpdir(),
    artifactDir: os.tmpdir(),
    credentials: { get: async (name) => (name === GITHUB_CREDENTIAL ? token : undefined) },
  })) as Output;
}

function github(result: Output): Record<string, any> {
  return (result.evidence?.[0]?.payload as { github: Record<string, any> }).github;
}

const pull = { owner: "acme", repo: "app", number: 7 };

describe("graphloom.github/get-pull", () => {
  it("returns title, body, refs and shas, author, labels and draft", async () => {
    const server = await fake();
    const result = await run(server, "get-pull", pull);
    expect(result.status).toBe("ok");
    expect(github(result).item).toMatchObject({
      number: 7,
      title: "Add feature",
      body: "Adds the feature",
      state: "open",
      author: "alice",
      labels: ["enhancement"],
      draft: true,
      head: { ref: "feature", sha: HEAD },
      base: { ref: "main", sha: "2222222222222222222222222222222222222222" },
    });
  });

  it("maps a missing pull request to the 404 the other reads report", async () => {
    const server = await fake();
    const result = await run(server, "get-pull", { ...pull, number: 99 });
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/returned 404: Not Found/);
  });
});

describe("graphloom.github/list-pulls", () => {
  it("names the issues each pull request's title and body close, as get-pull does", async () => {
    const server = await startFakeGitHub({
      pulls: [
        { number: 7, title: "Add feature", state: "open", head: "acme:a", base: "main", body: "Fixes apache/skywalking#14111 and mentions #5", author: "alice", labels: [], headSha: HEAD, baseSha: HEAD },
        { number: 8, title: "Closes #3", state: "open", head: "acme:b", base: "main", body: "see #9", author: "alice", labels: [], headSha: HEAD, baseSha: HEAD },
        { number: 9, title: "Plain", state: "open", head: "acme:c", base: "main", body: "", author: "bob", labels: [], headSha: HEAD, baseSha: HEAD },
      ],
    });
    cleanups.push(() => server.close());
    const result = await run(server, "list-pulls", { owner: "acme", repo: "app", state: "open" });
    expect(result.status).toBe("ok");
    const items = github(result).items as Array<{ number: number; closes: string[] }>;
    expect(items.map((i) => [i.number, i.closes])).toEqual([[7, ["apache/skywalking#14111"]], [8, ["acme/app#3"]], [9, []]]);
  });
});

describe("graphloom.github/get-viewer", () => {
  it("returns the login the credential authenticates as", async () => {
    const server = await fake();
    const result = await run(server, "get-viewer", { owner: "acme", repo: "app" });
    expect(result.status).toBe("ok");
    expect(github(result).item).toEqual({ login: "graphloom-bot" });
  });
});

describe("graphloom.github/list-pull-files", () => {
  it("lists path, status, previous path, counts and patch, flagging a patch GitHub omitted", async () => {
    const server = await fake();
    server.pullFiles.set(7, [
      { filename: "src/a.ts", additions: 2, deletions: 1, patch: "@@ -1 +1,2 @@\n-x\n+y\n+z" },
      { filename: "src/new-name.ts", previousFilename: "src/old-name.ts", status: "renamed", additions: 0, deletions: 0 },
      { filename: "dist/huge.json", additions: 5000, deletions: 0 },
      { filename: "logo.png", additions: 0, deletions: 0 },
    ]);
    const result = await run(server, "list-pull-files", pull);
    expect(result.status).toBe("ok");
    const items = github(result).items;
    expect(items[0]).toMatchObject({ path: "src/a.ts", status: "modified", additions: 2, deletions: 1, patch: "@@ -1 +1,2 @@\n-x\n+y\n+z", patchOmitted: false });
    expect(items[1]).toMatchObject({ path: "src/new-name.ts", status: "renamed", previousPath: "src/old-name.ts", patch: null, patchOmitted: false });
    expect(items[2]).toMatchObject({ path: "dist/huge.json", patch: null, patchOmitted: true });
    expect(items[3]).toMatchObject({ path: "logo.png", patchOmitted: false });
    expect(github(result).page).toMatchObject({ complete: true, nextCursor: null, limitReached: false });
    expect(server.requests.every((r) => r.method === "GET")).toBe(true);
    expect(server.requests[0]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("paginates, and is complete only once the last page was read", async () => {
    const server = await fake();
    server.pullFiles.set(7, Array.from({ length: 5 }, (_, i) => ({ filename: `f${i}.ts`, additions: 1, deletions: 0, patch: "+x" })));
    const first = await run(server, "list-pull-files", { ...pull, perPage: 2, maxPages: 2 });
    expect(github(first).items.map((f: { path: string }) => f.path)).toEqual(["f0.ts", "f1.ts", "f2.ts", "f3.ts"]);
    expect(github(first).page).toMatchObject({ startCursor: "1", nextCursor: "3", pagesFetched: 2, perPage: 2, complete: false });
    expect(first.summary).toMatch(/more after cursor 3/);
    const rest = await run(server, "list-pull-files", { ...pull, perPage: 2, cursor: "3" });
    expect(github(rest).items.map((f: { path: string }) => f.path)).toEqual(["f4.ts"]);
    expect(github(rest).page).toMatchObject({ nextCursor: null, complete: true });
  });

  it("is never complete when the list reached GitHub's 3000-file cap", async () => {
    const server = await fake();
    server.pullFiles.set(7, Array.from({ length: 3000 }, (_, i) => ({ filename: `f${i}`, additions: 1, deletions: 0, patch: "+x" })));
    const result = await run(server, "list-pull-files", { ...pull, perPage: 100, cursor: "30" });
    expect(github(result).items).toHaveLength(100);
    expect(github(result).page).toMatchObject({ nextCursor: null, complete: false, limitReached: true });
    expect(result.summary).toMatch(/cap was reached/);
  });

  it("maps 404 and rate limits like the other reads", async () => {
    const server = await fake();
    const missing = await run(server, "list-pull-files", { ...pull, number: 99 });
    expect(missing.status).toBe("failed");
    expect(missing.summary).toMatch(/returned 404/);
    server.rateLimitNext(1, 120);
    const limited = await run(server, "list-pull-files", pull);
    expect(limited.status).toBe("failed");
    expect(limited.summary).toMatch(/rate limited GET \/repos\/acme\/app\/pulls\/7\/files; retry after/);
    expect(github(limited)).toMatchObject({ outcome: "rate-limited" });
    expect(limited.retryAfterMs).toBeGreaterThan(0);
  });
});

describe("graphloom.github/list-pull-commits", () => {
  it("lists sha, parents, message, author and committed date, and flags a cut message", async () => {
    const server = await fake();
    server.pullCommits.set(7, [
      { sha: "c1", parents: ["p0"], message: "first\n\nbody", author: "alice", committedDate: "2026-09-01T10:00:00Z" },
      { sha: "c2", parents: ["c1", "m1"], message: "x".repeat(70_000) },
    ]);
    const result = await run(server, "list-pull-commits", pull);
    const items = github(result).items;
    expect(items[0]).toMatchObject({ sha: "c1", parents: ["p0"], message: "first\n\nbody", messageTruncated: false, author: "alice", committedDate: "2026-09-01T10:00:00Z" });
    expect(items[1]).toMatchObject({ sha: "c2", parents: ["c1", "m1"], messageTruncated: true, messageLength: 70_000 });
    expect(items[1].message.length).toBe(65_537);
    expect(github(result).page).toMatchObject({ complete: true, limitReached: false });
  });

  it("paginates across pages", async () => {
    const server = await fake();
    server.pullCommits.set(7, Array.from({ length: 3 }, (_, i) => ({ sha: `c${i}`, message: `m${i}` })));
    const first = await run(server, "list-pull-commits", { ...pull, perPage: 2 });
    expect(github(first).items).toHaveLength(2);
    expect(github(first).page).toMatchObject({ complete: false, nextCursor: "2" });
    const second = await run(server, "list-pull-commits", { ...pull, perPage: 2, cursor: "2" });
    expect(github(second).items.map((c: { sha: string }) => c.sha)).toEqual(["c2"]);
    expect(github(second).page.complete).toBe(true);
  });

  it("is never complete at GitHub's 250-commit cap", async () => {
    const server = await fake();
    server.pullCommits.set(7, Array.from({ length: 250 }, (_, i) => ({ sha: `c${i}`, message: "m" })));
    const result = await run(server, "list-pull-commits", { ...pull, perPage: 100, maxPages: 3 });
    expect(github(result).items).toHaveLength(250);
    expect(github(result).page).toMatchObject({ nextCursor: null, complete: false, limitReached: true });
  });
});

describe("graphloom.github/list-pull-reviews", () => {
  it("lists id, user, state, body, commit and submitted time across pages", async () => {
    const server = await fake();
    server.reviews.set(7, [
      { id: 1, user: "bob", body: "needs work", state: "CHANGES_REQUESTED", commitId: "c1", comments: [] },
      { id: 2, user: "carol", association: "MEMBER", body: "lgtm", state: "APPROVED", commitId: "c2", comments: [] },
      { id: 3, body: "y".repeat(70_000), state: "COMMENTED", commitId: "c2", comments: [] },
    ]);
    const first = await run(server, "list-pull-reviews", { ...pull, perPage: 2 });
    expect(github(first).items[0]).toMatchObject({ id: 1, user: "bob", state: "CHANGES_REQUESTED", body: "needs work", commitId: "c1", submittedAt: "2026-09-04T00:00:00Z" });
    expect(github(first).items[0]).toMatchObject({ authorAssociation: "CONTRIBUTOR" });
    expect(github(first).items[1]).toMatchObject({ authorAssociation: "MEMBER" });
    expect(github(first).page).toMatchObject({ complete: false, nextCursor: "2" });
    const second = await run(server, "list-pull-reviews", { ...pull, perPage: 2, cursor: "2" });
    expect(github(second).items[0]).toMatchObject({ id: 3, bodyTruncated: true, bodyLength: 70_000 });
    expect(github(second).page.complete).toBe(true);
  });

  it("maps 404", async () => {
    const result = await run(await fake(), "list-pull-reviews", { ...pull, number: 99 });
    expect(result.summary).toMatch(/returned 404/);
  });
});

describe("graphloom.github/list-pull-review-comments", () => {
  it("lists anchors, side, commit, reply parent, body and user, keeping the original line of an outdated comment", async () => {
    const server = await fake();
    server.reviewComments.set(7, [
      { id: 11, path: "src/a.ts", line: 4, side: "RIGHT", startLine: 2, commitId: "c1", body: "why?", user: "bob" },
      { id: 12, path: "src/a.ts", line: null, originalLine: 9, side: "LEFT", inReplyTo: 11, body: "because", user: "alice" },
    ]);
    const result = await run(server, "list-pull-review-comments", pull);
    const [a, b] = github(result).items;
    expect(a).toMatchObject({ id: 11, path: "src/a.ts", line: 4, originalLine: 4, side: "RIGHT", startLine: 2, commitId: "c1", inReplyTo: null, body: "why?", user: "bob" });
    expect(b).toMatchObject({ id: 12, line: null, originalLine: 9, side: "LEFT", inReplyTo: 11, user: "alice" });
    expect(github(result).page.complete).toBe(true);
  });

  it("paginates", async () => {
    const server = await fake();
    server.reviewComments.set(7, Array.from({ length: 3 }, (_, i) => ({ id: i + 1, path: "p", line: 1, body: "b" })));
    const first = await run(server, "list-pull-review-comments", { ...pull, perPage: 2 });
    expect(github(first).page).toMatchObject({ complete: false, nextCursor: "2" });
    const second = await run(server, "list-pull-review-comments", { ...pull, perPage: 2, cursor: "2" });
    expect(github(second).items.map((c: { id: number }) => c.id)).toEqual([3]);
  });
});

describe("graphloom.github/list-check-runs", () => {
  it("lists name, status, conclusion and details url, with the total, across pages", async () => {
    const server = await fake();
    server.checkRuns.set(HEAD, [
      { name: "build", status: "completed", conclusion: "success" },
      { name: "test", status: "completed", conclusion: "failure", detailsUrl: "https://ci.example/test/1" },
      { name: "lint", status: "in_progress" },
    ]);
    const first = await run(server, "list-check-runs", { owner: "acme", repo: "app", sha: HEAD, perPage: 2 });
    expect(github(first).items[1]).toMatchObject({ name: "test", status: "completed", conclusion: "failure", detailsUrl: "https://ci.example/test/1" });
    expect(github(first).totalCount).toBe(3);
    expect(github(first).page).toMatchObject({ complete: false, nextCursor: "2" });
    const second = await run(server, "list-check-runs", { owner: "acme", repo: "app", sha: HEAD, perPage: 2, cursor: "2" });
    expect(github(second).items).toMatchObject([{ name: "lint", status: "in_progress", conclusion: null }]);
    expect(github(second).page.complete).toBe(true);
    expect(server.requests[0]!.path).toMatch(new RegExp(`^/repos/acme/app/commits/${HEAD}/check-runs\\?`));
  });

  it("reports GitHub's refusal of an unknown commit and requires a hex sha", async () => {
    const server = await fake();
    const unknown = await run(server, "list-check-runs", { owner: "acme", repo: "app", sha: "abcdef0" });
    expect(unknown.status).toBe("failed");
    expect(unknown.summary).toMatch(/returned 422: No commit found/);
    const bad = await run(server, "list-check-runs", { owner: "acme", repo: "app", sha: "main" });
    expect(bad.summary).toMatch(/input failed schema validation/);
  });
});

describe("graphloom.github/list-review-threads", () => {
  const threads = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `PRRT_${i}`,
      isResolved: i % 2 === 0,
      isOutdated: i === 1,
      path: `src/f${i}.ts`,
      line: i + 1,
      comments: [
        { id: 100 + i * 2, author: "bob", body: `thread ${i}` },
        { id: 101 + i * 2, author: "alice", body: "reply" },
      ],
    }));

  it("lists resolution, outdated state, anchor and comments with ids, authors and bodies", async () => {
    const server = await fake();
    server.reviewThreads.set(7, threads(2));
    const result = await run(server, "list-review-threads", pull);
    expect(result.status).toBe("ok");
    const [t0, t1] = github(result).items;
    expect(t0).toMatchObject({ id: "PRRT_0", isResolved: true, isOutdated: false, resolvedBy: "maintainer", path: "src/f0.ts", line: 1, commentsComplete: true });
    expect(t0.comments).toMatchObject([
      { id: 100, author: "bob", body: "thread 0" },
      { id: 101, author: "alice", body: "reply" },
    ]);
    expect(t1).toMatchObject({ isResolved: false, isOutdated: true });
    expect(github(result).page).toMatchObject({ complete: true, nextCursor: null, incompleteThreads: [] });
    expect(server.requests.map((r) => r.path)).toEqual(["/graphql"]);
    expect(server.requests[0]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("paginates threads with GraphQL cursors", async () => {
    const server = await fake();
    server.reviewThreads.set(7, threads(5));
    const first = await run(server, "list-review-threads", { ...pull, perPage: 2, maxPages: 2 });
    expect(github(first).items.map((t: { id: string }) => t.id)).toEqual(["PRRT_0", "PRRT_1", "PRRT_2", "PRRT_3"]);
    const page = github(first).page;
    expect(page).toMatchObject({ startCursor: "start", pagesFetched: 2, complete: false });
    expect(typeof page.nextCursor).toBe("string");
    expect(first.summary).toMatch(/more after cursor/);
    const rest = await run(server, "list-review-threads", { ...pull, perPage: 2, cursor: page.nextCursor });
    expect(github(rest).items.map((t: { id: string }) => t.id)).toEqual(["PRRT_4"]);
    expect(github(rest).page).toMatchObject({ complete: true, nextCursor: null });
  });

  it("reads every comment of a thread that has more than one GraphQL page of them", async () => {
    const server = await fake();
    server.reviewThreads.set(7, [
      { id: "PRRT_big", isResolved: false, isOutdated: false, path: "a.ts", comments: Array.from({ length: 230 }, (_, i) => ({ id: i + 1, author: "bob", body: `c${i}` })) },
    ]);
    const result = await run(server, "list-review-threads", pull);
    const [thread] = github(result).items;
    expect(thread.comments).toHaveLength(230);
    expect(thread.commentsComplete).toBe(true);
    expect(github(result).page.complete).toBe(true);
    expect(server.requests).toHaveLength(3);
  });

  it("is incomplete, naming the thread, when a thread's comments cannot all be read", async () => {
    const server = await fake();
    server.reviewThreads.set(7, [
      { id: "PRRT_huge", isResolved: false, isOutdated: false, path: "a.ts", comments: Array.from({ length: 1200 }, (_, i) => ({ id: i + 1, author: "bob", body: "c" })) },
    ]);
    const result = await run(server, "list-review-threads", pull);
    const [thread] = github(result).items;
    expect(thread.commentsComplete).toBe(false);
    expect(thread.comments).toHaveLength(1100);
    expect(github(result).page).toMatchObject({ complete: false, nextCursor: null, incompleteThreads: ["PRRT_huge"] });
    expect(result.summary).toMatch(/1 thread\(s\) with unread comments/);
  });

  it("maps a missing pull request to 404 and a rate limit to retry timing", async () => {
    const server = await fake();
    const missing = await run(server, "list-review-threads", { ...pull, number: 99 });
    expect(missing.status).toBe("failed");
    expect(missing.summary).toMatch(/returned 404/);
    server.rateLimitNext(1, 90);
    const limited = await run(server, "list-review-threads", pull);
    expect(limited.status).toBe("failed");
    expect(limited.summary).toMatch(/rate limited POST \/graphql; retry after/);
    expect(github(limited)).toMatchObject({ outcome: "rate-limited" });
  });

  it("refuses a malformed cursor before any request", async () => {
    const server = await fake();
    const result = await run(server, "list-review-threads", { ...pull, cursor: "bad cursor!" });
    expect(result.summary).toMatch(/input failed schema validation/);
    expect(server.requests).toHaveLength(0);
  });
});

describe("snapshot read input shapes", () => {
  const ids = ["list-pull-files", "list-pull-commits", "list-pull-reviews", "list-pull-review-comments", "list-review-threads", "list-check-runs"];
  const defs = ids.map((id) => executors.find((e) => e.id === `graphloom.github/${id}`) as ExecutorDefinition);

  it("declares read effect, a shape whose example the predicate accepts, and no write capability", () => {
    for (const def of defs) {
      expect(def.effect, def.id).toBe("read");
      expect(def.capabilities, def.id).toEqual(["network:github"]);
      expect(def.inputSchema!(def.inputShape!.example), def.id).toBe(true);
      expect(def.inputProblem!(def.inputShape!.example), def.id).toBeUndefined();
    }
  });

  it("names the failing field of a refused input", () => {
    const files = defs[0]!;
    expect(files.inputProblem!({ owner: "o", repo: "r" })).toBe("number: required");
    expect(files.inputProblem!({ owner: "o", repo: "r", number: 0 })).toMatch(/^number:/);
    expect(files.inputProblem!({ owner: "o", repo: "r", number: 1, maxPages: 11 })).toMatch(/^maxPages:/);
    expect(files.inputSchema!({ owner: "o", repo: "r", number: 1, cursor: "0" })).toBe(false);
    const checks = defs[5]!;
    expect(checks.inputProblem!({ owner: "o", repo: "r" })).toBe("sha: required");
    expect(checks.inputProblem!({ owner: "o", repo: "r", sha: "HEAD" })).toMatch(/^sha:/);
    expect(defs[4]!.inputProblem!({ owner: "o", repo: "r", number: 1, cursor: "a b" })).toMatch(/^cursor:/);
  });

  it("never reaches GitHub on a refused input and keeps the token out of results", async () => {
    const server = await fake();
    const refused = await run(server, "list-pull-files", { owner: "acme", repo: "../x", number: 1 });
    expect(refused.status).toBe("failed");
    expect(server.requests).toHaveLength(0);
    server.pullFiles.set(7, [{ filename: "a", additions: 1, deletions: 0, patch: "+x" }]);
    const ok = await run(server, "list-pull-files", pull);
    expect(JSON.stringify(ok)).not.toContain(TOKEN);
  });
});

describe("list-pull-states", () => {
  async function many(): Promise<FakeGitHub> {
    const server = await startFakeGitHub({
      pulls: [
        { number: 9, title: "newer", state: "open", head: "fix/9", base: "main", body: "", author: "alice", headSha: "9".repeat(40), createdAt: "2026-09-03T00:00:00Z", mergeable: "CONFLICTING", mergeState: "DIRTY", labels: ["graphloom"] },
        { number: 8, title: "older", state: "open", head: "fix/8", base: "main", body: "", author: "alice", headSha: "8".repeat(40), createdAt: "2026-09-01T00:00:00Z", mergeable: "MERGEABLE", mergeState: "BEHIND", maintainerCanModify: true },
        { number: 10, title: "fork", state: "open", head: "bob:fix/10", base: "release", body: "", author: "bob", headRepository: "bob/demo", createdAt: "2026-09-02T00:00:00Z" },
        { number: 11, title: "closed", state: "closed", head: "fix/11", base: "main", body: "" },
      ],
    });
    cleanups.push(() => server.close());
    return server;
  }

  it("lists the open pull requests oldest first with their merge state", async () => {
    const server = await many();
    const r = await run(server, "list-pull-states", { owner: "acme", repo: "demo" });
    expect(r.status).toBe("ok");
    const g = github(r);
    expect(g.items.map((i: { number: number }) => i.number)).toEqual([8, 10, 9]);
    expect(g.items[0]).toEqual({
      number: 8, title: "older", author: "alice", draft: false, createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-02T00:00:00Z", labels: [],
      headRef: "fix/8", headSha: "8".repeat(40), headRepository: "acme/demo", crossRepository: false, baseRef: "main", baseSha: null,
      mergeable: "mergeable", mergeState: "behind", maintainerCanModify: true, milestone: null, files: [], fileTotal: 0, fileRenames: 0, checkSuites: [], ciState: null, reviews: [], opinionatedReviews: [], mergeQueueEnabled: false, queueEntry: null,
    });
    expect(g.items[1]).toMatchObject({ headRef: "fix/10", headRepository: "bob/demo", crossRepository: true, mergeable: "unknown", mergeState: "unknown" });
    expect(g.items[2]).toMatchObject({ mergeable: "conflicting", mergeState: "dirty", labels: ["graphloom"] });
    expect(g.page).toMatchObject({ complete: true, nextCursor: null, pagesFetched: 1 });
  });

  it("filters by base branch and pages with GraphQL cursors", async () => {
    const server = await many();
    const first = await run(server, "list-pull-states", { owner: "acme", repo: "demo", base: "main", perPage: 1 });
    expect(github(first).items.map((i: { number: number }) => i.number)).toEqual([8]);
    expect(github(first).page.complete).toBe(false);
    const rest = await run(server, "list-pull-states", { owner: "acme", repo: "demo", base: "main", perPage: 1, maxPages: 5, cursor: github(first).page.nextCursor });
    expect(github(rest).items.map((i: { number: number }) => i.number)).toEqual([9]);
    expect(github(rest).page.complete).toBe(true);
  });

  it("refuses a base that is not a branch name", async () => {
    const server = await many();
    expect((await run(server, "list-pull-states", { owner: "acme", repo: "demo", base: "a..b" })).status).toBe("failed");
    expect((await run(server, "list-pull-states", { owner: "acme", repo: "demo", cursor: "has space" })).status).toBe("failed");
  });
});

describe("the contributor loop's reads", () => {
  it("list-pull-states also returns each pull request's milestone, its first 100 files with their total, and the head's check suites", async () => {
    const server = await startFakeGitHub({
      milestones: [{ number: 3, title: "0.9.0", state: "open" }],
      pulls: [{ number: 5, title: "x", state: "open", head: "bob:fix", base: "main", body: "", author: "bob", headRepository: "bob/demo", headSha: "5".repeat(40), milestone: 3, maintainerCanModify: true, checkSuites: [{ status: "completed", conclusion: "action_required" }, { status: "queued", conclusion: null }] }],
    });
    cleanups.push(() => server.close());
    server.pullFiles.set(5, Array.from({ length: 120 }, (_, i) => ({ filename: `docs/design/${i}.md`, additions: 1, deletions: 0 })));
    const g = github(await run(server, "list-pull-states", { owner: "acme", repo: "demo" }));
    expect(g.items[0]).toMatchObject({ milestone: { number: 3, title: "0.9.0" }, fileTotal: 120, crossRepository: true, maintainerCanModify: true, checkSuites: [{ status: "completed", conclusion: "action_required" }, { status: "queued", conclusion: null }] });
    expect(g.items[0]).toMatchObject({ ciState: "pending" });
    expect(g.items[0].files).toHaveLength(100);
    // One query per page: the files and suites ride along, no per-pull request read.
    expect(server.requests.filter((r) => r.path === "/graphql")).toHaveLength(1);
  });

  it("list-pull-states returns each reviewer's latest review with its state and commit", async () => {
    const server = await startFakeGitHub({
      pulls: [{ number: 5, title: "x", state: "open", head: "bob:fix", base: "main", body: "", author: "bob", headSha: "5".repeat(40), latestReviews: [{ user: "maint", state: "approved", association: "OWNER" }, { user: "other", state: "changes_requested", commit: "4".repeat(40) }] }],
    });
    cleanups.push(() => server.close());
    const g = github(await run(server, "list-pull-states", { owner: "acme", repo: "demo" }));
    expect(g.items[0].reviews).toEqual([{ user: "maint", state: "approved", commit: "5".repeat(40), association: "OWNER" }, { user: "other", state: "changes_requested", commit: "4".repeat(40), association: null }]);
    expect(server.requests.filter((r) => r.path === "/graphql")).toHaveLength(1);
  });

  it("list-pull-states returns each reviewer's standing decision beside it, which a later comment does not hide", async () => {
    const head = "5".repeat(40);
    const pull = { title: "x", state: "open" as const, base: "main", body: "", author: "bob", headSha: head };
    const server = await startFakeGitHub({
      pulls: [
        { ...pull, number: 5, head: "bob:a", latestReviews: [{ user: "maint", state: "commented", association: "OWNER" }], latestOpinionatedReviews: [{ user: "maint", state: "approved", commit: "4".repeat(40), association: "OWNER" }] },
        { ...pull, number: 6, head: "bob:b", latestReviews: [{ user: "maint", state: "dismissed" }] },
        { ...pull, number: 7, head: "bob:c", latestReviews: [{ user: "maint", state: "approved" }], latestOpinionatedReviews: null },
      ],
    });
    cleanups.push(() => server.close());
    const { items } = github(await run(server, "list-pull-states", { owner: "acme", repo: "demo" }));
    expect(items[0]).toMatchObject({ reviews: [{ user: "maint", state: "commented", commit: head, association: "OWNER" }], opinionatedReviews: [{ user: "maint", state: "approved", commit: "4".repeat(40), association: "OWNER" }] });
    expect(items[1]).toMatchObject({ reviews: [{ user: "maint", state: "dismissed" }], opinionatedReviews: [] });
    expect(items[2]).toMatchObject({ reviews: [{ user: "maint", state: "approved" }], opinionatedReviews: null });
    expect(server.requests.filter((r) => r.path === "/graphql")).toHaveLength(1);
  });

  it("get-pull says whether maintainers may edit, GitHub's merge state, and the issues its text closes", async () => {
    const server = await startFakeGitHub({ pulls: [{ number: 6, title: "Fix it", state: "open", head: "bob:fix", base: "main", body: "This fixes #12 and closes other/repo#3; see #4.", headRepository: "bob/demo", mergeable: "CONFLICTING", mergeState: "DIRTY", maintainerCanModify: true }] });
    cleanups.push(() => server.close());
    const item = github(await run(server, "get-pull", { owner: "acme", repo: "demo", number: 6 })).item;
    expect(item).toMatchObject({ maintainerCanModify: true, mergeable: false, mergeableState: "dirty", closes: ["acme/demo#12", "other/repo#3"] });
  });

  it("list-pull-states and list-check-suites say each suite's app and how many check runs it has, null where GitHub does not", async () => {
    const head = "6".repeat(40);
    const checkSuites = [{ status: "queued", conclusion: null, app: "quality-gate", checkRuns: 0 }, { status: "completed", conclusion: "success", checkRuns: 49 }, { status: "queued", conclusion: null, app: null, checkRuns: null }];
    const server = await startFakeGitHub({ pulls: [{ number: 6, title: "x", state: "open", head: "fix", base: "main", body: "", headSha: head, checkSuites }] });
    cleanups.push(() => server.close());
    const want = [{ app: "quality-gate", checkRuns: 0 }, { app: "github-actions", checkRuns: 49 }, { app: null, checkRuns: null }];
    expect(github(await run(server, "list-check-suites", { owner: "acme", repo: "demo", sha: head })).items).toMatchObject(want);
    const g = github(await run(server, "list-pull-states", { owner: "acme", repo: "demo" }));
    expect(g.items[0].checkSuites).toMatchObject(want);
    expect(server.requests.filter((r) => r.path === "/graphql")).toHaveLength(1);
  });

  it("list-check-suites lists a commit's check suites with their conclusions", async () => {
    const server = await startFakeGitHub({ pulls: [{ number: 6, title: "x", state: "open", head: "fix", base: "main", body: "", headSha: "6".repeat(40), checkSuites: [{ status: "completed", conclusion: "action_required" }] }] });
    cleanups.push(() => server.close());
    const r = await run(server, "list-check-suites", { owner: "acme", repo: "demo", sha: "6".repeat(40) });
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ items: [{ status: "completed", conclusion: "action_required", headSha: "6".repeat(40), app: "github-actions" }], totalCount: 1, page: { complete: true } });
    expect(github(await run(server, "list-check-suites", { owner: "acme", repo: "demo", sha: "7".repeat(40) })).items).toEqual([]);
  });
});

describe("graphloom.github/list-review-dismissals", () => {
  it("lists review_dismissed events with the dismissing commit: a push dismissal has one, a manual dismissal has a message and none", async () => {
    const server = await fake();
    server.timeline.set(7, [
      { event: "labeled", created_at: "2026-09-01T00:00:00Z" },
      { event: "review_dismissed", created_at: "2026-09-02T00:00:00Z", actor: { login: "github-actions" }, dismissed_review: { review_id: 11, state: "approved", dismissal_commit_id: "d".repeat(40) } },
      { event: "review_dismissed", created_at: "2026-09-03T00:00:00Z", actor: { login: "alice" }, dismissed_review: { review_id: 12, state: "approved", dismissal_message: "not ready" } },
    ]);
    const r = await run(server, "list-review-dismissals", { owner: "acme", repo: "demo", number: 7, perPage: 100, maxPages: 2 });
    expect(r.status).toBe("ok");
    const github = (r.evidence![0]!.payload as { github: { items: Record<string, unknown>[]; page: { complete: boolean } } }).github;
    expect(github.page.complete).toBe(true);
    expect(github.items).toEqual([
      { reviewId: 11, state: "approved", dismissalCommitId: "d".repeat(40), message: null, actor: "github-actions", createdAt: "2026-09-02T00:00:00Z" },
      { reviewId: 12, state: "approved", dismissalCommitId: null, message: "not ready", actor: "alice", createdAt: "2026-09-03T00:00:00Z" },
    ]);
  });
});

describe("graphloom.github/compare-commits", () => {
  const files = [
    { filename: "a.go", additions: 2, deletions: 1, patch: "@@ -1,3 +1,4 @@\n ctx\n-old\n+new one\n+new two" },
    { filename: "CHANGES.md", additions: 1, deletions: 0, patch: "@@ -10,3 +10,4 @@\n - x\n+- entry (#7)\n - y" },
    { filename: "big.bin", additions: 5, deletions: 0 },
  ];

  it("returns each file's content id (the patch's id, blind to line numbers) and the changelog's own lines", async () => {
    const server = await fake();
    const moved = [{ ...files[0]!, patch: "@@ -41,3 +41,4 @@\n ctx\n-old\n+new one\n+new two" }, files[1]!, files[2]!];
    server.compareFiles.set("a".repeat(40), files);
    server.compareFiles.set("b".repeat(40), moved);
    const read = async (sha: string) => (await run(server, "compare-commits", { owner: "acme", repo: "demo", base: "main", head: sha, linesOf: ["CHANGES.md"] })).evidence![0]!.payload as { github: { items: Record<string, unknown>[]; mergeBase: string; page: { complete: boolean } } };
    const one = (await read("a".repeat(40))).github;
    const two = (await read("b".repeat(40))).github;
    expect(one.page.complete).toBe(true);
    expect(one.mergeBase).toBe("m".repeat(40));
    expect(one.items[0]!.patchId).toBe(two.items[0]!.patchId);
    expect(one.items[0]!.patchId).toMatch(/^[0-9a-f]{64}$/);
    expect(one.items[1]).toMatchObject({ path: "CHANGES.md", added: ["- entry (#7)"], removed: [] });
    expect(one.items[0]).not.toHaveProperty("added");
    expect(one.items[2]).toMatchObject({ path: "big.bin", patchId: null, patchOmitted: true });
    // Another added line is another id.
    server.compareFiles.set("c".repeat(40), [{ ...files[0]!, patch: "@@ -1,3 +1,4 @@\n ctx\n-old\n+new one\n+new three" }]);
    expect((await read("c".repeat(40))).github.items[0]!.patchId).not.toBe(one.items[0]!.patchId);
    // Spacing inside a line can change what code means (a string, an indentation): another id.
    server.compareFiles.set("d".repeat(40), [{ ...files[0]!, patch: "@@ -1,3 +1,4 @@\n ctx\n-old\n+new  one\n+new two" }]);
    expect((await read("d".repeat(40))).github.items[0]!.patchId).not.toBe(one.items[0]!.patchId);
  });

  it("an unknown commit is a failed read, not an empty change", async () => {
    const server = await fake();
    server.refuseNext("GET", `/repos/acme/demo/compare/main...${"e".repeat(40)}`, 404, "Not Found");
    const r = await run(server, "compare-commits", { owner: "acme", repo: "demo", base: "main", head: "e".repeat(40) });
    expect(r.status).toBe("failed");
  });
});
