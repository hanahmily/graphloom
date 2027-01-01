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

  it("lists who did what with events: markers and a review's first line, never a text, each commit with who committed it", async () => {
    const server = await fake(pull());
    const review = { user: "maintainer", state: "COMMENTED" as const, commitId: HEAD, comments: [] };
    server.reviews.set(7, [
      { ...review, id: 1, body: `Changes requested: 2 open\n<!-- graphloom-review: ${HEAD} op -->\nsecret text\n<!-- graphloom-finding: F1 -->`, submittedAt: "2026-12-02T00:00:00Z" },
      { ...review, id: 2, body: "", submittedAt: "2026-12-03T00:00:00Z" },
      { ...review, id: 3, body: "", state: "APPROVED", submittedAt: "2026-12-04T00:00:00Z" },
    ]);
    server.comments.set(7, [{ id: 11, author: "alice", body: "secret <!-- not ours -->", createdAt: "2026-12-05T00:00:00Z" }, { id: 12, author: "bot", body: "x\n<!-- graphloom-pr-maintain-hold: 111111111111 conflict -->", createdAt: "2026-12-04T00:00:00Z" }]);
    server.reviewThreads.set(7, [{ id: "T1", isResolved: false, isOutdated: false, path: "a.go", reviewId: 1, comments: [{ id: 21, author: "maintainer", body: "secret <!-- graphloom-finding: F2 -->", createdAt: "2026-12-02T00:00:00Z" }, { id: 22, author: "alice", body: "secret", createdAt: "2026-12-06T00:00:00Z" }] }]);
    server.pullCommits.set(7, [{ sha: OLD, message: "secret", author: "alice", committedDate: "2026-12-01T00:00:00Z" }, { sha: HEAD, message: "merge", author: "maintainer", committer: "web-flow", authoredDate: "2026-12-06T00:00:00Z", committedDate: "2026-12-07T00:00:00Z" }]);
    const { items } = github(await run(server, "list-pull-activity", { numbers: [7], events: true }));
    expect(items).toEqual([{ number: 7, headSha: HEAD, author: "alice", events: {
      reviews: [
        { id: 1, by: "maintainer", at: "2026-12-02T00:00:00Z", state: "COMMENTED", commit: HEAD, firstLine: "Changes requested: 2 open", markers: [`graphloom-review: ${HEAD} op`, "graphloom-finding: F1"] },
        { id: 3, by: "maintainer", at: "2026-12-04T00:00:00Z", state: "APPROVED", commit: HEAD, firstLine: "", markers: [] },
      ],
      comments: [{ id: 12, by: "bot", at: "2026-12-04T00:00:00Z", markers: ["graphloom-pr-maintain-hold: 111111111111 conflict"] }, { id: 11, by: "alice", at: "2026-12-05T00:00:00Z", markers: [] }],
      threads: [{ id: 21, by: "maintainer", at: "2026-12-02T00:00:00Z", reviewId: 1, markers: ["graphloom-finding: F2"] }, { id: 22, by: "alice", at: "2026-12-06T00:00:00Z", reviewId: 9_000_022, markers: [] }],
      commits: [
        { sha: OLD, author: "alice", committer: "alice", authoredDate: "2026-12-01T00:00:00Z", committedDate: "2026-12-01T00:00:00Z" },
        { sha: HEAD, author: "maintainer", committer: "web-flow", authoredDate: "2026-12-06T00:00:00Z", committedDate: "2026-12-07T00:00:00Z" },
      ],
    } }]);
  });

  it("says with events that the author is a bot, whose login GraphQL gives without its suffix, as get-pull does", async () => {
    const server = await fake({ ...pull(), author: "renovate[bot]" });
    expect(github(await run(server, "list-pull-activity", { numbers: [7], events: true })).items[0]).toMatchObject({ author: "renovate", authorIsBot: true });
    expect(github(await run(server, "list-pull-activity", { numbers: [7], authorComments: true })).items[0]).not.toHaveProperty("authorIsBot");
    expect(github(await run(server, "get-pull", { number: 7 })).item).toMatchObject({ author: "renovate[bot]", authorIsBot: true });
    expect(github(await run(await fake(pull()), "get-pull", { number: 7 })).item).not.toHaveProperty("authorIsBot");
  });

  it("keeps the newest events of a busy pull request, so twenty of them fit one result", async () => {
    const login = "a".repeat(39);
    const at = (i: number): string => new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString().replace(".000Z", "Z");
    const server = await fake(...Array.from({ length: 20 }, (_, i) => pull({ number: i + 1, author: login })));
    for (let n = 1; n <= 20; n++) {
      server.comments.set(n, Array.from({ length: 60 }, (_, i) => ({ id: 1_000_000_000 + i, author: login, body: `x\n<!-- graphloom-pr-maintain-hold: ${HEAD.slice(0, 12)} conflict -->`, createdAt: at(i) })));
      server.reviews.set(n, Array.from({ length: 30 }, (_, i) => ({ id: 2_000_000_000 + i, user: login, state: "COMMENTED", commitId: HEAD, comments: [], body: `Changes requested: 9 open\n<!-- graphloom-review: ${HEAD} op-1-abcdef -->\n${Array.from({ length: 9 }, (_, k) => `<!-- graphloom-finding: F${k} -->`).join("\n")}`, submittedAt: at(i) })));
      server.reviewComments.set(n, Array.from({ length: 60 }, (_, i) => ({ id: 3_000_000_000 + i, path: "a.go", body: "x <!-- graphloom-finding: F1 -->", user: login, reviewId: 2_000_000_001, createdAt: at(i) })));
      server.pullCommits.set(n, Array.from({ length: 60 }, (_, i) => ({ sha: String(i).padStart(40, "0"), message: "m", author: login, committedDate: at(i) })));
    }
    const result = await run(server, "list-pull-activity", { numbers: Array.from({ length: 20 }, (_, i) => i + 1), events: true });
    const { items } = github(result);
    const { events } = items[0];
    expect([events.reviews.length, events.comments.length, events.threads.length, events.commits.length]).toEqual([8, 15, 10, 15]);
    expect(events.comments.at(-1).id).toBe(1_000_000_059);
    expect(events.commits.at(-1).sha).toBe("59".padStart(40, "0"));
    // The loop's evaluator takes 256 KiB a read (packages/loop, DEFAULT_EVALUATE_LIMITS).
    expect(JSON.stringify(result.evidence![0]!.payload).length).toBeLessThan(256 * 1024);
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
