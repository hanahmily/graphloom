// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors } from "./merge.js";
import { GITHUB_MERGE_CREDENTIAL, GITHUB_MERGE_EXECUTOR_IDS, githubMergeBinding, githubMergeExecutorPackage } from "./package.js";
import { startFakeGitHub, type FakeGitHub, type FakePull } from "./testing/fake-github.js";

const TOKEN = "ghp_merge_secret_token_value";
const HEAD = "a".repeat(40);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

interface Output {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: string; payload: { github: Record<string, unknown> } }[];
}

async function fake(pull: Partial<FakePull> = {}): Promise<FakeGitHub> {
  const server = await startFakeGitHub({ pulls: [{ number: 7, title: "x", state: "open", head: "bob:fix", base: "main", body: "", headSha: HEAD, ...pull }] });
  cleanups.push(() => server.close());
  return server;
}

const merge = executors.find((e) => e.id === "graphloom.github/merge-pull-request") as ExecutorDefinition;

async function run(server: FakeGitHub, input: Record<string, unknown> = {}, token: string | null = TOKEN): Promise<Output> {
  const full = { owner: "acme", repo: "demo", number: 7, expectedHead: HEAD, commitTitle: "fix: x (#7)", commitMessage: "Why and what.", idempotencyKey: "merge-7", ...input };
  if (merge.inputSchema && !merge.inputSchema(full)) return { status: "failed", summary: `input failed schema validation: ${merge.inputProblem?.(full)}` };
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await merge.execute(full, {
    runId: "run-1",
    operationId: "op-1",
    generation: 1,
    worktreePath: os.tmpdir(),
    artifactDir: os.tmpdir(),
    credentials: { get: async (name) => (name === GITHUB_MERGE_CREDENTIAL && token !== null ? token : undefined) },
  })) as Output;
}

const github = (o: Output): Record<string, unknown> => o.evidence?.[0]?.payload.github ?? {};

describe("merge-pull-request", () => {
  it("is the merge package's alone, on its own credential, and a write", () => {
    expect(GITHUB_MERGE_EXECUTOR_IDS).toEqual(["graphloom.github/merge-pull-request", "graphloom.github/enqueue-pull-request"]);
    expect(githubMergeExecutorPackage.credentials).toEqual([GITHUB_MERGE_CREDENTIAL]);
    expect(merge.effect).toBe("write");
    expect(githubMergeBinding({}).allowedEffects).toEqual(["read"]);
    expect(githubMergeBinding({ token: "t" }).allowedEffects).toEqual(["read", "write"]);
  });

  it("squash-merges the pull request at the expected head with the composed message: merged", async () => {
    const server = await fake();
    const r = await run(server);
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "merged", method: "squash", expectedHead: HEAD });
    expect(server.merges).toEqual([{ number: 7, method: "squash", sha: HEAD, title: "fix: x (#7)", message: "Why and what." }]);
  });

  it("an already merged pull request is reconciled, and nothing is written", async () => {
    const server = await fake({ merged: true, state: "closed" });
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "reconciled" });
    expect(server.merges).toEqual([]);
  });

  it("refuses a closed pull request and a draft, and a head other than the one judged: nothing is written", async () => {
    for (const [pull, outcome] of [[{ state: "closed" }, "refused"], [{ draft: true }, "refused"], [{ headSha: "b".repeat(40) }, "superseded"]] as const) {
      const server = await fake(pull as Partial<FakePull>);
      const r = await run(server);
      expect(r.status).toBe("ok");
      expect(github(r)).toMatchObject({ outcome });
      expect(server.merges).toEqual([]);
    }
  });

  it("GitHub's own refusals are settled outcomes: not mergeable (405), moved (409), forbidden (403)", async () => {
    expect(github(await run(await fake({ mergeResult: "notmergeable" })))).toMatchObject({ outcome: "refused", status: 405 });
    expect(github(await run(await fake({ mergeResult: "moved" })))).toMatchObject({ outcome: "superseded" });
    expect(github(await run(await fake({ mergeResult: "forbidden" })))).toMatchObject({ outcome: "refused", status: 403 });
  });

  it("without the merge credential it fails before reading anything", async () => {
    const server = await fake();
    const r = await run(server, {}, null);
    expect(r.status).toBe("failed");
    expect(r.summary).toContain("github.mergeTokenEnv");
    expect(server.requests).toEqual([]);
  });

  it("an interrupted write (the connection drops after GitHub merged) is read back as merged, never merged twice", async () => {
    const server = await fake();
    server.dropAfterNextWrite();
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "merged" });
    expect(server.merges).toHaveLength(1);
  });

  it("refuses input with a field it does not know, or a title over GitHub's bound", async () => {
    const server = await fake();
    expect((await run(server, { method: "merge" })).summary).toContain("method is not an input");
    expect((await run(server, { commitTitle: "x".repeat(251) })).status).toBe("failed");
  });
});
