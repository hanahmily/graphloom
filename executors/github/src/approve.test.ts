// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors, REAPPROVAL_MARKER_PREFIX } from "./approve.js";
import { GITHUB_APPROVE_CREDENTIAL, GITHUB_APPROVE_EXECUTOR_IDS, githubApproveBinding, githubApproveExecutorPackage } from "./package.js";
import { startFakeGitHub, type FakeGitHub, type FakePull } from "./testing/fake-github.js";

const TOKEN = "ghp_approve_secret_token_value";
const HEAD = "b".repeat(40);
const ANCHOR = "a".repeat(40);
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
  const server = await startFakeGitHub({ pulls: [{ number: 7, title: "x", state: "open", head: "bob:fix", base: "main", body: "", author: "bob", headSha: HEAD, ...pull }] });
  cleanups.push(() => server.close());
  return server;
}

const approve = executors.find((e) => e.id === "graphloom.github/approve-pull") as ExecutorDefinition;

async function run(server: FakeGitHub, input: Record<string, unknown> = {}, token: string | null = TOKEN): Promise<Output> {
  const full = { owner: "acme", repo: "demo", number: 7, expectedHead: HEAD, anchor: ANCHOR, body: "Automatic re-approval: code and changelog entry unchanged.", idempotencyKey: "reapprove-7", ...input };
  if (approve.inputSchema && !approve.inputSchema(full)) return { status: "failed", summary: `input failed schema validation: ${approve.inputProblem?.(full)}` };
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await approve.execute(full, {
    runId: "run-1",
    operationId: "op-1",
    generation: 1,
    worktreePath: os.tmpdir(),
    artifactDir: os.tmpdir(),
    credentials: { get: async (name) => (name === GITHUB_APPROVE_CREDENTIAL && token !== null ? token : undefined) },
  })) as Output;
}

const github = (o: Output): Record<string, unknown> => o.evidence?.[0]?.payload.github ?? {};

describe("approve-pull", () => {
  it("is the approve package's alone, on its own credential, and a write", () => {
    expect(GITHUB_APPROVE_EXECUTOR_IDS).toEqual(["graphloom.github/approve-pull"]);
    expect(githubApproveExecutorPackage.credentials).toEqual([GITHUB_APPROVE_CREDENTIAL]);
    expect(approve.effect).toBe("write");
    expect(githubApproveBinding({}).allowedEffects).toEqual(["read"]);
    expect(githubApproveBinding({ token: "t" }).allowedEffects).toEqual(["read", "write"]);
  });

  it("submits an APPROVE review on the compared head with the marker naming the anchor: approved", async () => {
    const server = await fake();
    const r = await run(server);
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "approved", expectedHead: HEAD, anchor: ANCHOR });
    const [review] = server.reviews.get(7)!;
    expect(review).toMatchObject({ state: "APPROVED", commitId: HEAD });
    expect(review!.body).toContain("Automatic re-approval");
    expect(review!.body).toContain(`${REAPPROVAL_MARKER_PREFIX}${ANCHOR} -->`);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it("a second run reads the reviews first: the marked approval on that head is reconciled, never submitted twice", async () => {
    const server = await fake();
    await run(server);
    const again = await run(server);
    expect(github(again)).toMatchObject({ outcome: "reconciled" });
    expect(server.reviews.get(7)).toHaveLength(1);
  });

  it("a head other than the compared one is stale: nothing is written", async () => {
    const server = await fake({ headSha: "c".repeat(40) });
    const r = await run(server);
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "stale", head: "c".repeat(40) });
    expect(server.reviews.get(7) ?? []).toEqual([]);
  });

  it("a request for changes standing as any reviewer's latest decision is refused, nothing written", async () => {
    const server = await fake();
    server.reviews.set(7, [
      { id: 1, user: "maintainer", body: "ok", state: "DISMISSED", commitId: ANCHOR, comments: [] },
      { id: 2, user: "carol", body: "no", state: "CHANGES_REQUESTED", commitId: HEAD, comments: [] },
    ]);
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "refused" });
    expect(r.summary).toContain("carol requested changes");
    expect(server.reviews.get(7)).toHaveLength(2);
    // Her later approval lifts it.
    server.reviews.get(7)!.push({ id: 3, user: "carol", body: "fine", state: "APPROVED", commitId: HEAD, comments: [] });
    expect(github(await run(server))).toMatchObject({ outcome: "approved" });
  });

  it("a closed or merged pull request is refused, nothing written", async () => {
    for (const pull of [{ state: "closed" }, { merged: true, state: "closed" }] as Partial<FakePull>[]) {
      const server = await fake(pull);
      expect(github(await run(server))).toMatchObject({ outcome: "refused" });
      expect(server.reviews.get(7) ?? []).toEqual([]);
    }
  });

  it("GitHub's refusal is a settled outcome with its words (the account that wrote the pull request cannot approve it)", async () => {
    const server = await fake({ author: "graphloom-bot" });
    const r = await run(server);
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "refused", status: 422 });
    expect(String(github(r).error)).toContain("Can not approve your own pull request");
    expect(server.reviews.get(7) ?? []).toEqual([]);
  });

  it("an interrupted write (the connection drops after GitHub took the review) is read back as approved, never submitted twice", async () => {
    const server = await fake();
    server.dropAfterNextWrite();
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "approved" });
    expect(server.reviews.get(7)).toHaveLength(1);
  });

  it("a server error with no review visible afterwards is retried once, then ambiguous", async () => {
    const server = await fake();
    server.refuseNext("POST", "/repos/acme/demo/pulls/7/reviews", 502, "bad gateway", 2);
    const r = await run(server);
    expect(r.status).toBe("failed");
    expect(github(r)).toMatchObject({ outcome: "ambiguous" });
    expect(server.reviews.get(7) ?? []).toEqual([]);
  });

  it("without the approve credential it fails before reading anything", async () => {
    const server = await fake();
    const r = await run(server, {}, null);
    expect(r.status).toBe("failed");
    expect(r.summary).toContain("github.approveTokenEnv");
    expect(server.requests).toEqual([]);
  });

  it("refuses input with a field it does not know or a head that is not a full commit", async () => {
    const server = await fake();
    expect((await run(server, { event: "COMMENT" })).summary).toContain("event is not an input");
    expect((await run(server, { expectedHead: "abc123" })).status).toBe("failed");
  });
});
