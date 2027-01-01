// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { GITHUB_CREDENTIAL, GITHUB_PUSH_CREDENTIAL, GITHUB_PUSH_EXECUTOR_IDS, githubPushExecutorPackage } from "./package.js";
import { executors } from "./push.js";
import { startFakeGitHub, type FakeGitHub, type FakePull } from "./testing/fake-github.js";

// `update-pull-branch` through the SDK contract against the fake GitHub: GitHub's own branch update, on the push token.

const TOKEN = "ghp_push_secret_token_value";
const HEAD = "a".repeat(40);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

interface Output {
  status: "ok" | "failed" | "conflict";
  summary: string;
  evidence?: { kind: string; payload: { github: Record<string, unknown> } }[];
}

async function fake(pull: Partial<FakePull> = {}): Promise<FakeGitHub> {
  const server = await startFakeGitHub({ pulls: [{ number: 7, title: "x", state: "open", head: "bob:fix", base: "main", body: "", headRepository: "bob/demo", headSha: HEAD, behindBy: 2, maintainerCanModify: true, ...pull }] });
  cleanups.push(() => server.close());
  return server;
}

const update = executors.find((e) => e.id === "graphloom.github/update-pull-branch") as ExecutorDefinition;

async function run(server: FakeGitHub, input: Record<string, unknown> = {}, options: { token?: string | null; timeoutMs?: number; credential?: string } = {}): Promise<Output> {
  const full = { owner: "acme", repo: "demo", number: 7, expectedHead: HEAD, method: "merge", idempotencyKey: "update-7", ...input };
  if (update.inputSchema && !update.inputSchema(full)) return { status: "failed", summary: `input failed schema validation: ${update.inputProblem?.(full)}` };
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  const token = options.token === undefined ? TOKEN : options.token;
  return (await update.execute(full, {
    runId: "run-1",
    operationId: "op-1",
    generation: 1,
    worktreePath: os.tmpdir(),
    artifactDir: os.tmpdir(),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    credentials: { get: async (name) => (name === (options.credential ?? GITHUB_PUSH_CREDENTIAL) && token !== null ? token : undefined) },
  })) as Output;
}

const github = (o: Output): Record<string, unknown> => o.evidence?.[0]?.payload.github ?? {};

describe("update-pull-branch", () => {
  it("is served by the push package, on the push credential only", () => {
    expect(GITHUB_PUSH_EXECUTOR_IDS).toContain("graphloom.github/update-pull-branch");
    expect(githubPushExecutorPackage.credentials).toEqual([GITHUB_PUSH_CREDENTIAL]);
    expect(update.effect).toBe("write");
  });

  it("merge: PUT update-branch with the expected head, then reads the head again until GitHub moved it (202, asynchronous): updated", async () => {
    const server = await fake({ updateDelayReads: 1 });
    const r = await run(server);
    expect(r.status, r.summary).toBe("ok");
    expect(github(r)).toMatchObject({ operation: "update-pull-branch", outcome: "updated", sent: true, method: "merge", expectedHead: HEAD });
    const newHead = github(r).newHead as string;
    expect(newHead).toMatch(/^[0-9a-f]{40}$/);
    expect(newHead).not.toBe(HEAD);
    expect(server.pulls[0]!.headSha).toBe(newHead);
    const put = server.requests.filter((q) => q.method === "PUT");
    expect(put.map((q) => q.path)).toEqual(["/repos/acme/demo/pulls/7/update-branch"]);
    expect(put[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    // The head was read at least twice after the write: once still old, then the update's.
    expect(server.requests.filter((q) => q.method === "GET" && q.path === "/repos/acme/demo/pulls/7").length).toBeGreaterThanOrEqual(3);
  }, 20_000);

  it("rebase: the GraphQL mutation updatePullRequestBranch with updateMethod REBASE", async () => {
    const server = await fake();
    const r = await run(server, { method: "rebase" });
    expect(github(r)).toMatchObject({ outcome: "updated", method: "rebase" });
    expect(server.requests.some((q) => q.method === "PUT")).toBe(false);
    expect(server.requests.filter((q) => q.path === "/graphql")).toHaveLength(1);
  });

  it("a conflict and a refusal are settled outcomes (ok), never retried; nothing is written", async () => {
    const conflict = await fake({ updateBranch: "conflict" });
    expect(await run(conflict)).toMatchObject({ status: "ok", evidence: [{ payload: { github: { outcome: "conflict" } } }] });
    expect(conflict.requests.filter((q) => q.method === "PUT")).toHaveLength(1);
    const forbidden = await fake({ updateBranch: "forbidden" });
    expect(await run(forbidden)).toMatchObject({ status: "ok", evidence: [{ payload: { github: { outcome: "refused" } } }] });
    const closed = await fake({ state: "closed" });
    expect(await run(closed)).toMatchObject({ status: "ok", evidence: [{ payload: { github: { outcome: "refused" } } }] });
    expect(closed.requests.some((q) => q.method === "PUT")).toBe(false);
  });

  it("superseded: a head other than the expected one is not touched; a 422 head mismatch is superseded too", async () => {
    const moved = await fake({ headSha: "b".repeat(40) });
    const r = await run(moved);
    expect(github(r)).toMatchObject({ outcome: "superseded", newHead: "b".repeat(40) });
    expect(moved.requests.some((q) => q.method === "PUT")).toBe(false);
    // The head moves between the executor's read and its write: GitHub answers 422 "expected head sha didn't match".
    const racing = await fake({ updateBranch: "mismatch" });
    expect(github(await run(racing))).toMatchObject({ outcome: "superseded" });
    expect(racing.requests.filter((q) => q.method === "PUT")).toHaveLength(1);
  });

  it("reconciled: a head that already contains its base's head needs nothing (a retry after an update that went through)", async () => {
    const server = await fake({ behindBy: 0 });
    expect(github(await run(server))).toMatchObject({ outcome: "reconciled" });
    expect(server.requests.some((q) => q.method === "PUT")).toBe(false);
  });

  it("requested: accepted, but no new head within the bound", async () => {
    const server = await fake({ updateBranch: "stay" });
    const r = await run(server, {}, { timeoutMs: 1_000 });
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "requested" });
  });

  it("an ambiguous write (the connection dropped) re-reads the head: GitHub took it, so it is updated, not sent twice", async () => {
    const server = await fake();
    server.dropAfterNextWrite();
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "updated", sent: false });
    expect(server.requests.filter((q) => q.method === "PUT")).toHaveLength(1);
  });

  it("refuses without the push credential, and never takes the read or write token", async () => {
    const server = await fake();
    expect(await run(server, {}, { token: null })).toMatchObject({ status: "failed", summary: expect.stringContaining("github.pushTokenEnv") });
    expect(await run(server, {}, { credential: GITHUB_CREDENTIAL })).toMatchObject({ status: "failed", summary: expect.stringContaining("github-push credential") });
    expect(server.requests).toHaveLength(0);
    expect(await run(server, { method: "squash" })).toMatchObject({ status: "failed", summary: expect.stringContaining("schema") });
  });

  it("a retry that finds this update already made says updated; somebody else's push on the old head stays superseded", async () => {
    const server = await fake();
    expect(github(await run(server))).toMatchObject({ outcome: "updated" });
    const again = await run(server);
    expect(github(again)).toMatchObject({ outcome: "updated", sent: false });
    expect(server.requests.filter((q) => q.method === "PUT")).toHaveLength(1);
  });

  it("a GraphQL error that is not a conflict, a head mismatch or a permission is not a settled refusal: the head decides, then one more try", async () => {
    const server = await fake();
    server.graphqlErrorNext(1);
    const r = await run(server, { method: "rebase" });
    expect(github(r)).toMatchObject({ outcome: "updated" });
    expect(server.requests.filter((q) => q.path === "/graphql")).toHaveLength(2);
  });

  it("a moved head it cannot compare is unknown, not superseded", async () => {
    const server = await fake({ headSha: "b".repeat(40) });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/compare/")) throw new TypeError("socket hang up");
      return realFetch(url, init);
    }) as typeof fetch;
    try {
      const r = await run(server);
      expect(r.status).toBe("failed");
      expect(github(r)).toMatchObject({ outcome: "ambiguous", newHead: "b".repeat(40) });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
