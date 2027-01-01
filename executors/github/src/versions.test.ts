// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/** The reads that say which workflow files a run uses (docs/design-pr-maintain.md §22). */
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors, exactPatchId } from "./executors.js";
import { GITHUB_CREDENTIAL } from "./package.js";
import { fakeBranchHead, startFakeGitHub, type FakeGitHub } from "./testing/fake-github.js";

const sha = (c: string): string => c.repeat(40);
const CI = ".github/workflows/ci.yml";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

async function fake(seed: Parameters<typeof startFakeGitHub>[0]): Promise<FakeGitHub> {
  const server = await startFakeGitHub(seed);
  cleanups.push(() => server.close());
  return server;
}

interface Output { status: string; summary: string; evidence?: { payload: unknown }[] }
let opSeq = 0;
async function run(server: FakeGitHub, id: string, input: Record<string, unknown>): Promise<Output> {
  const def = executors.find((e) => e.id === `graphloom.github/${id}`) as ExecutorDefinition;
  const full = { owner: "acme", repo: "app", ...input };
  if (def.inputSchema !== undefined && !def.inputSchema(full)) return { status: "failed", summary: "input failed schema validation" };
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await def.execute(full, { runId: "run-1", operationId: `op-${(opSeq += 1)}`, generation: 1, worktreePath: os.tmpdir(), artifactDir: os.tmpdir(), credentials: { get: async (name) => (name === GITHUB_CREDENTIAL ? "ghp_fake" : undefined) } })) as Output;
}
const github = (r: Output): any => (r.evidence?.[0]?.payload as { github: unknown }).github;

describe("graphloom.github/list-branch-versions", () => {
  const updates = [
    { before: sha("a"), after: sha("b"), timestamp: "2026-12-30T00:00:00Z" },
    // A merge queue's commit, made long before the branch moved to it.
    { before: sha("b"), after: sha("c"), timestamp: "2026-12-31T03:37:36Z", type: "merge_queue_merge" },
    { before: sha("c"), after: sha("d"), timestamp: "2026-12-31T05:00:00Z" },
  ];
  const files = [{ path: CI, ref: sha("b"), content: "old" }, { path: CI, ref: sha("c"), content: "new" }, { path: CI, ref: sha("d"), content: "new" }];

  it("lists the versions since a time by when they landed, newest first, the last the one in force then", async () => {
    const server = await fake({ refUpdates: updates, files });
    server.history.commits.set(sha("c"), { parents: [sha("b")], committedDate: "2026-12-31T01:42:32Z" });
    const g = github(await run(server, "list-branch-versions", { branch: "main", since: "2026-12-31T02:00:00Z", path: ".github" }));
    expect(g.head).toBe(sha("d"));
    expect(g.items.map((v: any) => [v.commit[0], v.landedAt, v.type])).toEqual([["d", "2026-12-31T05:00:00Z", "push"], ["c", "2026-12-31T03:37:36Z", "merge_queue_merge"], ["b", "2026-12-30T00:00:00Z", "push"]]);
    expect(g.items[0].pathSha).toBe(g.items[1].pathSha);
    expect(g.items[2].pathSha).not.toBe(g.items[1].pathSha);
    expect(g.page).toMatchObject({ complete: true });
  });

  it("names what the oldest update replaced when the whole history is younger than the time", async () => {
    const g = github(await run(await fake({ refUpdates: updates, files }), "list-branch-versions", { branch: "main", since: "2026-12-29T00:00:00Z" }));
    expect(g.items.at(-1)).toEqual({ commit: sha("a"), landedAt: null, type: null });
    expect(g.page.complete).toBe(true);
  });

  it("is not complete when updates are missing, do not follow one another, or miss the head", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ before: i.toString(16).padStart(40, "0"), after: (i + 1).toString(16).padStart(40, "0"), timestamp: new Date(Date.parse("2026-12-01T00:00:00Z") + i * 60_000).toISOString() }));
    const cut = github(await run(await fake({ refUpdates: many }), "list-branch-versions", { branch: "main", since: "2026-12-01T00:05:00Z", maxPages: 1 }));
    expect(cut.page).toMatchObject({ complete: false, problems: ["there are more updates than were read"] });
    const whole = github(await run(await fake({ refUpdates: many }), "list-branch-versions", { branch: "main", since: "2026-12-01T00:05:00Z" }));
    expect(whole.page).toMatchObject({ complete: true, pagesFetched: 2 });
    const gap = github(await run(await fake({ refUpdates: [updates[0]!, updates[2]!] }), "list-branch-versions", { branch: "main", since: "2026-12-29T12:00:00Z" }));
    expect(gap.page).toMatchObject({ complete: false, problems: ["the updates do not follow one another"] });
  });

  it("refuses a branch or a time it cannot read, and fails for a branch that is not there", async () => {
    const server = await fake({});
    expect((await run(server, "list-branch-versions", { branch: "a..b", since: "2026-12-31T00:00:00Z" })).status).toBe("failed");
    expect((await run(server, "list-branch-versions", { branch: "main", since: "yesterday" })).status).toBe("failed");
    expect((await run(server, "list-branch-versions", { branch: "gone", since: "2026-12-31T00:00:00Z" })).summary).toContain("no branch gone");
  });
});

describe("graphloom.github/get-commit", () => {
  it("returns a commit's parents and the text files of a directory at it", async () => {
    const server = await fake({ files: [{ path: CI, ref: sha("e"), content: "on: push" }, { path: ".github/workflows/bin.yml", ref: sha("e"), content: Buffer.from([0, 1]) }, { path: ".github/workflows/link.yml", ref: sha("e"), content: "ci.yml", symlink: true }, { path: ".github/workflows/sub/x.yml", ref: sha("e"), content: "x" }] });
    server.history.commits.set(sha("e"), { parents: [sha("1"), sha("2")] });
    const { item } = github(await run(server, "get-commit", { commit: sha("e"), directory: ".github/workflows" }));
    expect(item).toMatchObject({ found: true, sha: sha("e"), parents: [sha("1"), sha("2")], parentCount: 2, directory: { complete: true } });
    expect(item.directory.files.map((f: any) => [f.path, f.text, f.reason])).toEqual([[".github/workflows/bin.yml", null, "not-text"], [CI, "on: push", undefined], [".github/workflows/link.yml", null, "symbolic-link"]]);
  });

  it("asks for no more text than its limits allow, by the sizes the directory gives", async () => {
    const size = 900_000;
    const names = ["a", "b", "c", "d"].map((n) => `.github/workflows/${n}.yml`);
    const server = await fake({ files: [...names.map((path) => ({ path, ref: sha("e"), content: path, size })), { path: ".github/workflows/huge.yml", ref: sha("e"), content: "x", size: 5_000_000 }] });
    server.history.commits.set(sha("e"), { parents: [] });
    const { item } = github(await run(server, "get-commit", { commit: sha("e"), directory: ".github/workflows" }));
    expect(item.directory.files.map((f: any) => f.text ?? f.reason)).toEqual([names[0], names[1], "too-large", "too-large", "too-large"]);
    expect(server.requests.filter((r) => r.path === "/graphql")).toHaveLength(3);
  });

  it("reads a branch at its head; an absent commit is found: false and an absent directory has no file", async () => {
    const server = await fake({});
    expect(github(await run(server, "get-commit", { branch: "main", directory: ".github/workflows" })).item).toMatchObject({ found: true, sha: fakeBranchHead("main"), directory: { sha: null, complete: true, files: [] } });
    expect(github(await run(server, "get-commit", { commit: sha("9") })).item).toMatchObject({ found: false });
    expect((await run(server, "get-commit", { commit: sha("9"), branch: "main" })).status).toBe("failed");
    expect((await run(server, "get-commit", {})).status).toBe("failed");
  });
});

describe("graphloom.github/list-pull-states with waitingWorkflows", () => {
  const pull = { number: 7, title: "t", state: "open" as const, head: "fix", base: "main", body: "", headSha: sha("a") };
  const waiting = { status: "completed", conclusion: "action_required", checkRuns: 0 };

  it("names each waiting suite's workflow and returns those files as the base has them", async () => {
    const server = await fake({
      pulls: [{ ...pull, checkSuites: [{ ...waiting, workflow: { path: CI } }, { ...waiting, workflow: { path: ".github/workflows/gone.yml" } }, waiting, { status: "completed", conclusion: "success" }] }],
      files: [{ path: CI, ref: "main", content: "on: pull_request" }],
    });
    const g = github(await run(server, "list-pull-states", { waitingWorkflows: true }));
    expect(g.items[0].checkSuites.map((c: any) => c.workflow)).toEqual([{ event: "pull_request", path: CI }, { event: "pull_request", path: ".github/workflows/gone.yml" }, null, undefined]);
    expect(g.bases).toEqual([{ ref: "main", sha: fakeBranchHead("main"), github: expect.stringMatching(/^[0-9a-f]{40}$/), workflows: [{ path: CI, found: true, text: "on: pull_request" }, { path: ".github/workflows/gone.yml", found: false, text: null }] }]);
    const plain = github(await run(server, "list-pull-states", {}));
    expect(plain.bases).toBeUndefined();
    expect(plain.items[0].checkSuites[0]).not.toHaveProperty("workflow");
  });

  it("still lists the pull requests when those reads fail", async () => {
    const server = await fake({ pulls: [{ ...pull, checkSuites: [{ ...waiting, workflow: { path: CI } }] }] });
    let asked = 0;
    server.onRequest = (r) => { if (r.path === "/graphql" && (asked += 1) === 1) server.graphqlErrorNext(0); else if (r.path === "/graphql" && asked === 2) server.graphqlErrorNext(1); };
    const g = github(await run(server, "list-pull-states", { waitingWorkflows: true }));
    expect(g.items[0].checkSuites[0].workflow).toBeNull();
    expect(g.bases).toMatchObject([{ ref: "main", workflows: [] }]);
  });
});

it("list-workflow-runs names the commit a run's reusable workflows came from, and its check suite", async () => {
  const at = { sha: sha("e"), ref: "refs/pull/7/merge" };
  const server = await fake({ workflowRuns: [{ id: 1, name: "CI", path: CI, headSha: sha("a"), checkSuiteId: 7000, referencedWorkflows: [{ path: "acme/app/.github/workflows/build.yml@refs/pull/7/merge", ...at }, { path: "acme/app/.github/workflows/test.yml@refs/pull/7/merge", ...at }] }, { id: 2, name: "Lint", path: ".github/workflows/lint.yml", headSha: sha("a"), referencedWorkflows: [] }] });
  const { items } = github(await run(server, "list-workflow-runs", { headSha: sha("a") }));
  expect(items[0]).toMatchObject({ checkSuiteId: 7000, referencedCommits: [{ repository: "acme/app", ...at }] });
  expect(items[1]).not.toHaveProperty("referencedCommits");
});

it("get-pull names GitHub's test merge, and compare-commits an id that ignores no whitespace", async () => {
  const server = await fake({ pulls: [{ number: 7, title: "t", state: "open", head: "fix", base: "main", body: "", headSha: sha("a"), mergeable: "MERGEABLE" }] });
  const merge = github(await run(server, "get-pull", { number: 7 })).item.mergeCommitSha;
  expect(github(await run(server, "get-commit", { commit: merge })).item.parents).toEqual([fakeBranchHead("main"), sha("a")]);
  server.compareFiles.set(sha("a"), [{ filename: "a.go", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n x\n+\ty" }, { filename: "b.bin", additions: 0, deletions: 0 }]);
  const { items } = github(await run(server, "compare-commits", { base: "main", head: sha("a") }));
  expect(items[0]).toMatchObject({ exactPatchId: exactPatchId("@@ -9 +9,2 @@\n x\n+\ty"), additions: 1, deletions: 0 });
  expect(items[0].exactPatchId).not.toBe(exactPatchId("@@ -1 +1,2 @@\n x\n+  y"));
  expect(items[1].exactPatchId).toBeNull();
  // A mode is in no patch, so it is read from the trees.
  server.compareFiles.set(sha("a"), [{ filename: "a.sh", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n x\n+y", mode: 0o100755 }, { filename: "sub/b.go", additions: 1, deletions: 0 }, { filename: "gone.go", status: "removed", additions: 0, deletions: 1 }]);
  expect(items[0]).not.toHaveProperty("mode");
  expect(github(await run(server, "compare-commits", { base: "main", head: sha("a"), modes: true })).items.map((f: any) => [f.previousMode, f.mode])).toEqual([["100644", "100755"], ["100644", "100644"], ["100644", null]]);
  expect((await run(server, "compare-commits", { base: "main", head: "main", modes: true })).status).toBe("failed");
  // A commit of the base's history is behind nothing: `<commit>...<branch>` is ahead.
  expect(github(await run(server, "compare-commits", { base: fakeBranchHead("main"), head: "main" })).status).toBe("ahead");
  expect(github(await run(server, "compare-commits", { base: sha("9"), head: "main" })).status).toBe("diverged");
});
