// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** The reads that say what happened on a pull request: a label set, a review of the head, what its author wrote. */
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors } from "./executors.js";
import { GITHUB_CREDENTIAL } from "./package.js";
import { startFakeGitHub, type FakeGitHub, type FakePull } from "./testing/fake-github.js";

const HEAD = "1".repeat(40);
const OLD = "2".repeat(40);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

const pull = (over: Partial<FakePull> = {}): FakePull => ({ number: 7, title: "A change", state: "open", head: "alice:change", base: "main", body: "", author: "alice", headSha: HEAD, ...over });
async function fake(...pulls: FakePull[]): Promise<FakeGitHub> {
  const server = await startFakeGitHub({ pulls });
  cleanups.push(() => server.close());
  return server;
}

interface Output { status: string; summary: string; evidence?: { payload: unknown }[] }
async function run(server: FakeGitHub, id: string, input: Record<string, unknown>): Promise<Output> {
  const def = executors.find((e) => e.id === `graphloom.github/${id}`) as ExecutorDefinition;
  const full = { owner: "acme", repo: "app", ...input };
  if (def.inputSchema !== undefined && !def.inputSchema(full)) return { status: "failed", summary: "input failed schema validation" };
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await def.execute(full, { runId: "run-1", operationId: "op-1", generation: 1, worktreePath: os.tmpdir(), artifactDir: os.tmpdir(), credentials: { get: async (name) => (name === GITHUB_CREDENTIAL ? "ghp_fake" : undefined) } })) as Output;
}
const github = (r: Output): any => (r.evidence?.[0]?.payload as { github: unknown }).github;

describe("graphloom.github/list-pull-activity", () => {
  it("says when the label was last set and lists the reviews of the current head, with the opening of each body", async () => {
    const server = await fake(pull({ labeled: [{ label: "GL:go", at: "2026-12-01T00:00:00Z" }, { label: "bug", at: "2026-12-05T00:00:00Z" }, { label: "gl:go", at: "2026-12-03T00:00:00Z" }] }));
    const review = { user: "maintainer", association: "MEMBER", state: "COMMENTED" as const, comments: [] };
    server.reviews.set(7, [
      { ...review, id: 1, commitId: OLD, body: "of an older head", submittedAt: "2026-12-01T01:00:00Z" },
      { ...review, id: 2, commitId: HEAD, body: `first line\n${"x".repeat(1_000)}`, submittedAt: "2026-12-02T01:00:00Z" },
      { ...review, id: 3, commitId: HEAD, body: "", submittedAt: "2026-12-02T02:00:00Z" },
    ]);
    const [item] = github(await run(server, "list-pull-activity", { numbers: [7], label: "gl:go" })).items;
    expect(item).toMatchObject({ number: 7, headSha: HEAD, author: "alice", labeledAt: "2026-12-03T00:00:00Z" });
    expect(item.headReviews).toEqual([{ id: 2, user: "maintainer", association: "MEMBER", submittedAt: "2026-12-02T01:00:00Z", opening: `first line\n${"x".repeat(289)}` }]);
    expect(item.authorComments).toBeUndefined();
  });

  it("lists the author's comments of the conversation and the threads, in order, without an empty one, GraphLoom's own or anyone else's", async () => {
    const server = await fake(pull(), pull({ number: 8, author: "bob" }));
    server.comments.set(7, [
      { id: 11, author: "Alice", body: "a reply", createdAt: "2026-12-04T00:00:00Z" },
      { id: 12, author: "alice", body: "  \n", createdAt: "2026-12-05T00:00:00Z" },
      { id: 13, author: "alice", body: "text\n<!-- graphloom-op: r/k -->", createdAt: "2026-12-05T00:00:00Z" },
      { id: 14, author: "maintainer", body: "mine", createdAt: "2026-12-06T00:00:00Z" },
    ]);
    server.reviewThreads.set(7, [
      { id: "T1", isResolved: true, isOutdated: false, path: "a.go", reviewId: 5, comments: [{ id: 21, author: "maintainer", body: "why?" }, { id: 22, author: "alice", body: "because", createdAt: "2026-12-03T00:00:00Z" }] },
      // A thread the author opened: its first comment answers nothing.
      { id: "T2", isResolved: false, isOutdated: false, path: "a.go", comments: [{ id: 31, author: "alice", body: "note" }] },
    ]);
    const { items } = github(await run(server, "list-pull-activity", { numbers: [7, 8], authorComments: true }));
    expect(items[0].authorComments).toEqual([{ id: 22, kind: "thread", at: "2026-12-03T00:00:00Z", rootId: 21, reviewId: 5 }, { id: 11, kind: "conversation", at: "2026-12-04T00:00:00Z" }]);
    expect(JSON.stringify(items)).not.toContain("because");
    expect(items[1]).toEqual({ number: 8, headSha: HEAD, author: "bob", authorComments: [] });
    expect(server.requests.filter((r) => r.path === "/graphql")).toHaveLength(1);
  });

  it("refuses an input that asks for nothing or for too much, and fails for a pull request that is not there", async () => {
    const server = await fake(pull());
    expect((await run(server, "list-pull-activity", { numbers: [7] })).summary).toMatch(/schema/);
    expect((await run(server, "list-pull-activity", { numbers: Array.from({ length: 21 }, (_, i) => i + 1), label: "x" })).summary).toMatch(/schema/);
    expect(await run(server, "list-pull-activity", { numbers: [7, 9], label: "x" })).toMatchObject({ status: "failed", summary: expect.stringContaining("404") });
  });
});

describe("graphloom.github/list-pull-states with authorActivity", () => {
  it("names the time of the author's newest comment, a reply in a thread included, and of each review", async () => {
    const server = await fake(pull({ latestReviews: [{ user: "maintainer", state: "commented", submittedAt: "2026-12-02T00:00:00Z", body: `first\n${"y".repeat(500)}` }] }), pull({ number: 8 }));
    server.comments.set(7, [{ id: 11, author: "alice", body: "x", createdAt: "2026-12-04T00:00:00Z" }, { id: 12, author: "maintainer", body: "y", createdAt: "2026-12-09T00:00:00Z" }]);
    server.reviewComments.set(7, [{ id: 21, path: "a.go", body: "why?", reviewId: 5 }, { id: 22, path: "a.go", body: "because", inReplyTo: 21, user: "alice", createdAt: "2026-12-06T00:00:00Z" }]);
    const { items } = github(await run(server, "list-pull-states", { authorActivity: true }));
    expect(items[0]).toMatchObject({ authorCommentedAt: "2026-12-06T00:00:00Z", reviews: [{ user: "maintainer", submittedAt: "2026-12-02T00:00:00Z" }] });
    expect(items[0].reviews[0].opening).toMatch(/^first\ny+$/);
    expect(items[0].reviews[0].opening).toHaveLength(300);
    expect(items[1].authorCommentedAt).toBeNull();
    const plain = github(await run(server, "list-pull-states", {})).items[0];
    expect(plain).not.toHaveProperty("authorCommentedAt");
    expect(plain.reviews[0]).not.toHaveProperty("submittedAt");
  });
});
