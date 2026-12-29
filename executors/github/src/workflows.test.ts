// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors } from "./executors.js";
import { GITHUB_CREDENTIAL } from "./package.js";
import { startFakeGitHub, type FakeGitHub, type FakeWorkflowRun } from "./testing/fake-github.js";

const TOKEN = "ghp_fake_secret_token_value";
const HEAD = "1".repeat(40);
const OTHER = "2".repeat(40);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

interface Output {
  status: "ok" | "failed" | "conflict";
  summary: string;
  evidence?: { kind: string; payload: unknown }[];
  retryAfterMs?: number;
  effects?: "none";
}

async function fake(runs: FakeWorkflowRun[]): Promise<FakeGitHub> {
  const server = await startFakeGitHub({ workflowRuns: runs });
  cleanups.push(() => server.close());
  return server;
}

let opSeq = 0;
async function run(server: FakeGitHub, id: string, input: unknown, token: string | undefined = TOKEN): Promise<Output> {
  const def = executors.find((e) => e.id === `graphloom.github/${id}`) as ExecutorDefinition | undefined;
  if (!def) throw new Error(`no executor ${id}`);
  if (def.inputSchema && !def.inputSchema(input)) return { status: "failed", summary: `executor ${def.id}: input failed schema validation` };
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

const github = (result: Output): Record<string, any> => (result.evidence?.[0]?.payload as { github: Record<string, any> }).github;
const ci = (id: number, fields: Partial<FakeWorkflowRun> = {}): FakeWorkflowRun => ({ id, name: "CI", path: ".github/workflows/ci.yml", headSha: HEAD, ...fields });
const approve = (runId: number, expectedHead = HEAD) => ({ owner: "acme", repo: "app", runId, expectedHead, idempotencyKey: `approve-${runId}` });
const approvals = (server: FakeGitHub) => server.requests.filter((r) => r.method === "POST" && r.path.endsWith("/approve"));

describe("graphloom.github/list-workflow-runs", () => {
  it("lists one head's runs with event, status, conclusion, path, head and attempt, paged, saying whether it is complete", async () => {
    const server = await fake([ci(1), ci(2, { name: "Lint", path: ".github/workflows/lint.yml", event: "pull_request_target", conclusion: "success" }), ci(3, { headSha: OTHER })]);
    const r = await run(server, "list-workflow-runs", { owner: "acme", repo: "app", headSha: HEAD });
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({
      operation: "list-workflow-runs",
      items: [
        { id: 1, name: "CI", event: "pull_request", status: "completed", conclusion: "action_required", path: ".github/workflows/ci.yml", headSha: HEAD, runAttempt: 1 },
        { id: 2, event: "pull_request_target", conclusion: "success", path: ".github/workflows/lint.yml" },
      ],
      totalCount: 2,
      page: { complete: true },
    });
    expect(r.summary).toContain("1 awaiting approval");
    const partial = await run(server, "list-workflow-runs", { owner: "acme", repo: "app", headSha: HEAD, perPage: 1, maxPages: 1 });
    expect(github(partial).page).toMatchObject({ complete: false, nextCursor: "2" });
  });

  it("waitMs: reads again until the head's first run appears, then once more, and answers with the runs", async () => {
    const server = await fake([]);
    setTimeout(() => server.workflowRuns.push(ci(7)), 40);
    setTimeout(() => server.workflowRuns.push(ci(8)), 60);
    const r = await run(server, "list-workflow-runs", { owner: "acme", repo: "app", headSha: HEAD, waitMs: 5_000, pollMs: 25 });
    expect(r.status).toBe("ok");
    expect(github(r).items.map((i: { id: number }) => i.id)).toEqual([7, 8]);
    expect(github(r).waited).toMatchObject({ appeared: true });
    expect(github(r).waited.reads).toBeGreaterThan(2);
  });

  it("waitMs: a head with no run within the wait answers an empty complete list, and without waitMs it reads once", async () => {
    const server = await fake([ci(3, { headSha: OTHER })]);
    const started = Date.now();
    const r = await run(server, "list-workflow-runs", { owner: "acme", repo: "app", headSha: HEAD, waitMs: 120, pollMs: 20 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(github(r)).toMatchObject({ items: [], page: { complete: true }, waited: { appeared: false } });
    const before = server.requests.length;
    const plain = await run(server, "list-workflow-runs", { owner: "acme", repo: "app", headSha: HEAD });
    expect(github(plain).waited).toBeUndefined();
    expect(server.requests.length - before).toBe(1);
  });

  it("refuses a wait beyond its bounds", async () => {
    const server = await fake([]);
    expect((await run(server, "list-workflow-runs", { owner: "acme", repo: "app", headSha: HEAD, waitMs: 120_001 })).summary).toMatch(/schema validation/);
    expect((await run(server, "list-workflow-runs", { owner: "acme", repo: "app", headSha: HEAD, waitMs: 1000, pollMs: 0 })).summary).toMatch(/schema validation/);
  });

  it("refuses a short sha, and a rate limit is a definite failure with its retry time", async () => {
    const server = await fake([ci(1)]);
    expect((await run(server, "list-workflow-runs", { owner: "acme", repo: "app", headSha: "abc123" })).summary).toMatch(/schema validation/);
    server.rateLimitNext(1, 30);
    const limited = await run(server, "list-workflow-runs", { owner: "acme", repo: "app", headSha: HEAD });
    expect(limited).toMatchObject({ status: "failed", effects: "none" });
    expect(limited.retryAfterMs).toBeGreaterThan(0);
  });
});

describe("graphloom.github/list-commits", () => {
  it("lists a ref's commits touching a path since a time", async () => {
    const server = await startFakeGitHub({ branchCommits: [
      { sha: "c".repeat(40), paths: [".github/workflows/ci.yml"], date: "2026-12-10T00:00:00Z", message: "ci: hosted\n\nbody" },
      { sha: "d".repeat(40), paths: ["main.go"], date: "2026-12-11T00:00:00Z" },
      { sha: "e".repeat(40), paths: [".github/dependabot.yml"], date: "2026-11-01T00:00:00Z" },
    ] });
    cleanups.push(() => server.close());
    const r = await run(server, "list-commits", { owner: "acme", repo: "app", ref: "main", path: ".github", since: "2026-12-01T00:00:00Z" });
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ items: [{ sha: "c".repeat(40), committedDate: "2026-12-10T00:00:00Z", subject: "ci: hosted" }], page: { complete: true } });
    expect((await run(server, "list-commits", { owner: "acme", repo: "app", ref: "main", since: "yesterday" })).summary).toMatch(/schema validation/);
  });
});

describe("graphloom.github/approve-workflow-run", () => {
  it("approves a waiting run of the expected head", async () => {
    const server = await fake([ci(41)]);
    const r = await run(server, "approve-workflow-run", approve(41));
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ operation: "approve-workflow-run", outcome: "approved", target: { runId: 41, expectedHead: HEAD }, idempotencyKey: "approve-41", run: { id: 41 } });
    expect(approvals(server)).toHaveLength(1);
    expect(server.workflowRuns[0]).toMatchObject({ status: "queued", conclusion: null });
  });

  it("leaves a run of another head alone: superseded, nothing written", async () => {
    const server = await fake([ci(41, { headSha: OTHER })]);
    const r = await run(server, "approve-workflow-run", approve(41));
    expect(r).toMatchObject({ status: "ok" });
    expect(github(r).outcome).toBe("superseded");
    expect(approvals(server)).toHaveLength(0);
  });

  it("finds a run approved already reconciled, nothing written (a retry after a write that went through)", async () => {
    const server = await fake([ci(41, { status: "in_progress", conclusion: null })]);
    const r = await run(server, "approve-workflow-run", approve(41));
    expect(github(r).outcome).toBe("reconciled");
    expect(approvals(server)).toHaveLength(0);
  });

  it("a 403 or 422 is a definite refusal (effects none, outcome refused), unless a re-read shows the run approved meanwhile", async () => {
    const forbidden = await fake([ci(41, { approve: "forbidden" })]);
    const r = await run(forbidden, "approve-workflow-run", approve(41));
    expect(r).toMatchObject({ status: "failed", effects: "none" });
    expect(github(r)).toMatchObject({ outcome: "refused", error: expect.stringContaining("403") });

    const unprocessable = await fake([ci(42)]);
    unprocessable.refuseNext("POST", "/repos/acme/app/actions/runs/42/approve", 422, "Validation Failed");
    const u = await run(unprocessable, "approve-workflow-run", approve(42));
    expect(u).toMatchObject({ status: "failed", effects: "none" });
    expect(github(u).outcome).toBe("refused");

    // Somebody approved it between the read and the write: GitHub refuses, the re-read says it is approved.
    const raced = await fake([ci(43, { approve: "raced" })]);
    const late = await run(raced, "approve-workflow-run", approve(43));
    expect(late.status).toBe("ok");
    expect(github(late).outcome).toBe("reconciled");
  });

  it("a rate limit is a definite failure with its retry time; a 404 reading the run is a refusal", async () => {
    const server = await fake([ci(41)]);
    server.rateLimitNext(1, 30);
    const limited = await run(server, "approve-workflow-run", approve(41));
    expect(limited).toMatchObject({ status: "failed", effects: "none" });
    expect(github(limited).outcome).toBe("rate-limited");
    expect(limited.retryAfterMs).toBeGreaterThan(0);
    const missing = await run(server, "approve-workflow-run", approve(99));
    expect(missing).toMatchObject({ status: "failed", effects: "none" });
    expect(github(missing).outcome).toBe("refused");
    expect(approvals(server)).toHaveLength(0);
  });

  it("after an ambiguous failure re-reads the run: approved when it no longer waits; retried once while it still waits; unknown after that, with no effects declaration", async () => {
    const dropped = await fake([ci(41)]);
    dropped.dropAfterNextWrite();
    const confirmed = await run(dropped, "approve-workflow-run", approve(41));
    expect(confirmed.status).toBe("ok");
    expect(github(confirmed).outcome).toBe("approved");
    expect(confirmed.summary).toContain("confirmed by a re-read");

    const flaky = await fake([ci(42)]);
    flaky.refuseNext("POST", "/repos/acme/app/actions/runs/42/approve", 502, "Bad Gateway");
    const retried = await run(flaky, "approve-workflow-run", approve(42));
    expect(github(retried).outcome).toBe("approved");
    expect(approvals(flaky)).toHaveLength(2);

    const down = await fake([ci(43)]);
    down.refuseNext("POST", "/repos/acme/app/actions/runs/43/approve", 503, "Unavailable", 2);
    const unknown = await run(down, "approve-workflow-run", approve(43));
    expect(unknown.status).toBe("failed");
    expect(unknown.effects).toBeUndefined();
    expect(github(unknown).outcome).toBe("ambiguous");
    expect(approvals(down)).toHaveLength(2);
  });

  it("a refusal of the retry after an ambiguous attempt settles nothing: unknown, no effects declaration", async () => {
    const server = await fake([ci(44)]);
    server.refuseNext("POST", "/repos/acme/app/actions/runs/44/approve", 502, "Bad Gateway");
    server.refuseNext("POST", "/repos/acme/app/actions/runs/44/approve", 422, "Validation Failed");
    const r = await run(server, "approve-workflow-run", approve(44));
    expect(r.status).toBe("failed");
    expect(r.effects).toBeUndefined();
    expect(github(r).outcome).toBe("ambiguous");
  });

  it("refuses an input without the expected head or with extra fields, and needs the write credential", async () => {
    const server = await fake([ci(41)]);
    expect((await run(server, "approve-workflow-run", { owner: "acme", repo: "app", runId: 41, idempotencyKey: "k" })).summary).toMatch(/schema validation/);
    expect((await run(server, "approve-workflow-run", { ...approve(41), force: true })).summary).toMatch(/schema validation/);
    const anonymous = await run(server, "approve-workflow-run", approve(41), "");
    expect(anonymous).toMatchObject({ status: "failed" });
    expect(anonymous.summary).toMatch(/credential/);
    expect(server.requests).toHaveLength(0);
  });
});

describe("graphloom.github/rerun-failed-jobs", () => {
  const failedCi = (id: number, fields: Partial<FakeWorkflowRun> = {}): FakeWorkflowRun => ci(id, { conclusion: "failure", ...fields });
  const rerun = (runId: number, expectedHead = HEAD, expectedAttempt = 1) => ({ owner: "acme", repo: "app", runId, expectedHead, expectedAttempt, idempotencyKey: `rerun-${runId}` });
  const reruns = (server: FakeGitHub) => server.requests.filter((r) => r.method === "POST" && r.path.endsWith("/rerun-failed-jobs"));

  it("reruns the failed jobs of a failed run of the judged head and attempt", async () => {
    const server = await fake([failedCi(51)]);
    const r = await run(server, "rerun-failed-jobs", rerun(51));
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ operation: "rerun-failed-jobs", outcome: "rerun", target: { runId: 51, expectedHead: HEAD, expectedAttempt: 1 } });
    expect(reruns(server)).toHaveLength(1);
    expect(server.workflowRuns[0]).toMatchObject({ runAttempt: 2, status: "queued" });
  });

  it("writes nothing for another head, a later attempt (rerun already) or a run that did not fail", async () => {
    const server = await fake([failedCi(51, { headSha: OTHER }), failedCi(52, { runAttempt: 2 }), failedCi(53, { conclusion: "success" }), failedCi(54, { status: "in_progress", conclusion: null })]);
    expect(github(await run(server, "rerun-failed-jobs", rerun(51))).outcome).toBe("superseded");
    expect(github(await run(server, "rerun-failed-jobs", rerun(52))).outcome).toBe("reconciled");
    expect(github(await run(server, "rerun-failed-jobs", rerun(53))).outcome).toBe("not-failed");
    expect(github(await run(server, "rerun-failed-jobs", rerun(54))).outcome).toBe("not-failed");
    expect(reruns(server)).toHaveLength(0);
  });

  it("a refusal is definite (effects none); a dropped connection that did apply is confirmed by a re-read; an unknown one is ambiguous and not retried", async () => {
    const forbidden = await fake([failedCi(51, { approve: "forbidden" })]);
    const refused = await run(forbidden, "rerun-failed-jobs", rerun(51));
    expect(refused).toMatchObject({ status: "failed", effects: "none" });
    expect(github(refused).outcome).toBe("refused");

    const dropped = await fake([failedCi(52)]);
    dropped.dropAfterNextWrite();
    const confirmed = await run(dropped, "rerun-failed-jobs", rerun(52));
    expect(confirmed.status).toBe("ok");
    expect(github(confirmed).outcome).toBe("rerun");

    const down = await fake([failedCi(53)]);
    down.refuseNext("POST", "/repos/acme/app/actions/runs/53/rerun-failed-jobs", 503, "Unavailable");
    const unknown = await run(down, "rerun-failed-jobs", rerun(53));
    expect(unknown.status).toBe("failed");
    expect(unknown.effects).toBeUndefined();
    expect(github(unknown).outcome).toBe("ambiguous");
    expect(reruns(down)).toHaveLength(1);
  });

  it("refuses an input without the judged attempt or with extra fields, and needs the write credential", async () => {
    const server = await fake([failedCi(51)]);
    expect((await run(server, "rerun-failed-jobs", { owner: "acme", repo: "app", runId: 51, expectedHead: HEAD, idempotencyKey: "k" })).summary).toMatch(/schema validation/);
    expect((await run(server, "rerun-failed-jobs", { ...rerun(51), force: true })).summary).toMatch(/schema validation/);
    const anonymous = await run(server, "rerun-failed-jobs", rerun(51), "");
    expect(anonymous.summary).toMatch(/credential/);
    expect(server.requests).toHaveLength(0);
  });
});
