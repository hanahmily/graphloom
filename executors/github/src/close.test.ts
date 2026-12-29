// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { closePull } from "./close.js";
import { GITHUB_CLOSE_CREDENTIAL, GITHUB_CLOSE_EXECUTOR_IDS, githubCloseBinding, githubCloseExecutorPackage } from "./package.js";
import { startFakeGitHub, type FakeGitHub, type FakePull } from "./testing/fake-github.js";

const TOKEN = "ghp_close_secret_token_value";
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
  const server = await startFakeGitHub({ pulls: [{ number: 7, title: "x", state: "open", head: "bob:fix", base: "main", body: "", author: "bob", headSha: "b".repeat(40), ...pull }] });
  cleanups.push(() => server.close());
  return server;
}

const close = closePull as unknown as ExecutorDefinition;

async function run(server: FakeGitHub, input: Record<string, unknown> = {}, token: string | null = TOKEN): Promise<Output> {
  const full = { owner: "acme", repo: "demo", number: 7, idempotencyKey: "pr-intake-review-acme-demo-7-close", ...input };
  if (close.inputSchema && !close.inputSchema(full)) return { status: "failed", summary: `input failed schema validation: ${close.inputProblem?.(full)}` };
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await close.execute(full, {
    runId: "run-1",
    operationId: "op-1",
    generation: 1,
    worktreePath: os.tmpdir(),
    artifactDir: os.tmpdir(),
    credentials: { get: async (name) => (name === GITHUB_CLOSE_CREDENTIAL && token !== null ? token : undefined) },
  })) as Output;
}

const github = (o: Output): Record<string, unknown> => o.evidence?.[0]?.payload.github ?? {};
const patches = (s: FakeGitHub) => s.requests.filter((r) => r.method === "PATCH");

describe("close-pull", () => {
  it("is the close package's alone, on its own credential, and a write", () => {
    expect(GITHUB_CLOSE_EXECUTOR_IDS).toEqual(["graphloom.github/close-pull"]);
    expect(githubCloseExecutorPackage.credentials).toEqual([GITHUB_CLOSE_CREDENTIAL]);
    expect(close.effect).toBe("write");
    expect(githubCloseBinding({}).allowedEffects).toEqual(["read"]);
    expect(githubCloseBinding({ token: "t" }).allowedEffects).toEqual(["read", "write"]);
  });

  it("closes an open pull request, whatever its head", async () => {
    const server = await fake();
    const r = await run(server);
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "closed", state: "closed" });
    expect(server.pulls[0]!.state).toBe("closed");
    expect(patches(server)).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it("an already closed pull request is reconciled: nothing is written", async () => {
    const server = await fake({ state: "closed" });
    const r = await run(server);
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "reconciled" });
    expect(patches(server)).toEqual([]);
  });

  it("a merged pull request is refused, nothing written", async () => {
    const server = await fake({ state: "closed", merged: true });
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "refused", error: "the pull request is merged" });
    expect(patches(server)).toEqual([]);
  });

  it("a 4xx answer to the write is refused with GitHub's words, never retried", async () => {
    const server = await fake();
    server.refuseNext("PATCH", "/repos/acme/demo/pulls/7", 403, "Resource not accessible by personal access token", 1);
    const r = await run(server);
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "refused", status: 403 });
    expect(String(github(r).error)).toContain("Resource not accessible");
    expect(server.pulls[0]!.state).toBe("open");
  });

  it("an interrupted write is read back as closed, never written twice", async () => {
    const server = await fake();
    server.dropAfterNextWrite();
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "closed" });
    expect(server.pulls[0]!.state).toBe("closed");
  });

  it("a server error with the pull request still open is retried once, then ambiguous", async () => {
    const server = await fake();
    server.refuseNext("PATCH", "/repos/acme/demo/pulls/7", 502, "bad gateway", 2);
    const r = await run(server);
    expect(r.status).toBe("failed");
    expect(github(r)).toMatchObject({ outcome: "ambiguous" });
    expect(server.pulls[0]!.state).toBe("open");
  });

  it("a failed read before any write is effect-free, so the graph may retry it", async () => {
    const server = await fake();
    server.refuseNext("GET", "/repos/acme/demo/pulls/7", 502, "bad gateway", 1);
    const r = (await run(server)) as Output & { effects?: string };
    expect(r.status).toBe("failed");
    expect(r.effects).toBe("none");
    expect(patches(server)).toEqual([]);
  });

  it("fails without writing when the close credential is missing", async () => {
    const server = await fake();
    const r = await run(server, {}, null);
    expect(r.status).toBe("failed");
    expect(r.summary).toContain("github.closeTokenEnv");
    expect(server.requests).toEqual([]);
  });

  it("refuses an input with an unknown key", async () => {
    const server = await fake();
    const r = await run(server, { expectedHead: "x" });
    expect(r.summary).toContain("input failed schema validation");
  });
});
