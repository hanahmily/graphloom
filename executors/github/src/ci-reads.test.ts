// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors } from "./executors.js";
import { LineScrubber, LogCollector, scrubLogText } from "./job-log.js";
import { GITHUB_CREDENTIAL } from "./package.js";
import { startFakeGitHub, type FakeGitHub, type FakeJob, type FakeWorkflowRun } from "./testing/fake-github.js";

const TOKEN = "ghp_fake_secret_token_value";
const HEAD = "1".repeat(40);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

interface Output {
  status: "ok" | "failed" | "conflict";
  summary: string;
  evidence?: { kind: string; payload: unknown }[];
  retryAfterMs?: number;
}

async function fake(seed: { runs?: FakeWorkflowRun[]; jobs?: FakeJob[]; logs?: Record<number, string> }): Promise<FakeGitHub> {
  const server = await startFakeGitHub({ workflowRuns: seed.runs ?? [], jobs: seed.jobs ?? [], jobLogs: seed.logs ?? {} });
  cleanups.push(() => server.close());
  return server;
}

let opSeq = 0;
async function run(server: FakeGitHub, id: string, input: unknown): Promise<Output> {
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
    credentials: { get: async (name) => (name === GITHUB_CREDENTIAL ? TOKEN : undefined) },
  })) as Output;
}
const github = (result: Output): Record<string, any> => (result.evidence?.[0]?.payload as { github: Record<string, any> }).github;
const repo = { owner: "acme", repo: "app" };
const wf = (id: number, createdAt: string, fields: Partial<FakeWorkflowRun> = {}): FakeWorkflowRun => ({ id, name: "CI", path: ".github/workflows/ci.yml", headSha: HEAD, conclusion: "failure", createdAt, ...fields });

describe("graphloom.github/list-workflow-runs, window filters", () => {
  const runs = [
    wf(1, "2026-12-28T13:59:59Z"),
    wf(2, "2026-12-28T14:00:00Z", { actor: "alice", pullNumbers: [77] }),
    wf(3, "2026-12-28T14:30:00Z", { conclusion: "timed_out", event: "schedule", branch: "main" }),
    wf(4, "2026-12-28T14:59:59Z", { conclusion: "success", event: "push" }),
    wf(5, "2026-12-28T15:00:00Z"),
    wf(6, "2026-12-28T14:40:00Z", { name: "Nightly", path: ".github/workflows/nightly.yml", event: "schedule", branch: "release" }),
    wf(7, "2026-12-28T14:41:00Z", { status: "in_progress", conclusion: null }),
  ];
  const ids = (r: Output) => github(r).items.map((i: { id: number }) => i.id);

  it("lists a created window half-open: a run created exactly at the end is not in it", async () => {
    const server = await fake({ runs });
    const r = await run(server, "list-workflow-runs", { ...repo, createdFrom: "2026-12-28T14:00:00Z", createdBefore: "2026-12-28T15:00:00Z" });
    expect(r.status).toBe("ok");
    expect(ids(r)).toEqual([2, 3, 4, 6, 7]);
    expect(github(r).filteredOut).toBe(1);
    expect(github(r).items[0]).toMatchObject({ createdAt: "2026-12-28T14:00:00Z", updatedAt: "2026-12-28T14:00:00Z", headBranch: "main", actor: "alice", pullNumbers: [77] });
    expect(github(r).items[1]).toMatchObject({ actor: "octocat", pullNumbers: [] });
  });

  it("filters by conclusion, status, event and branch, and asks GitHub to do it", async () => {
    const server = await fake({ runs });
    const window = { createdFrom: "2026-12-28T00:00:00Z", createdBefore: "2026-12-29T00:00:00Z" };
    expect(ids(await run(server, "list-workflow-runs", { ...repo, ...window, conclusion: "failure" }))).toEqual([1, 2, 5, 6]);
    expect(ids(await run(server, "list-workflow-runs", { ...repo, ...window, conclusion: "timed_out" }))).toEqual([3]);
    expect(ids(await run(server, "list-workflow-runs", { ...repo, ...window, status: "completed", event: "schedule" }))).toEqual([3, 6]);
    expect(ids(await run(server, "list-workflow-runs", { ...repo, ...window, status: "in_progress" }))).toEqual([7]);
    expect(ids(await run(server, "list-workflow-runs", { ...repo, ...window, branch: "release" }))).toEqual([6]);
    const asked = server.requests.map((q) => decodeURIComponent(q.path));
    expect(asked.every((p) => p.startsWith("/repos/acme/app/actions/runs?"))).toBe(true);
    expect(asked[0]).toContain("created=2026-12-28T00:00:00Z..2026-12-29T00:00:00Z");
    expect(asked[0]).toContain("status=failure");
    expect(asked[3]).toContain("status=in_progress");
  });

  it("reads one workflow through its own endpoint, by file name or path", async () => {
    const server = await fake({ runs });
    const window = { createdFrom: "2026-12-28T00:00:00Z" };
    expect(ids(await run(server, "list-workflow-runs", { ...repo, ...window, workflow: "nightly.yml" }))).toEqual([6]);
    expect(ids(await run(server, "list-workflow-runs", { ...repo, ...window, workflow: ".github/workflows/ci.yml" }))).toEqual([1, 2, 3, 4, 5, 7]);
    expect(server.requests.some((q) => q.path.startsWith("/repos/acme/app/actions/workflows/nightly.yml/runs?"))).toBe(true);
  });

  it("keeps the head listing as it was, and says when the page is partial", async () => {
    const server = await fake({ runs });
    const head = await run(server, "list-workflow-runs", { ...repo, headSha: HEAD });
    expect(github(head).items).toHaveLength(7);
    const partial = await run(server, "list-workflow-runs", { ...repo, createdFrom: "2026-12-28T00:00:00Z", perPage: 2, maxPages: 1 });
    expect(github(partial).page).toMatchObject({ complete: false, nextCursor: "2" });
    expect(github(partial).totalCount).toBe(7);
  });

  it("refuses an unbounded listing, a bad window, a conclusion with an unfinished status, a bad workflow and waitMs without a head", async () => {
    const server = await fake({ runs });
    const bad = [
      {},
      { createdFrom: "yesterday" },
      { createdFrom: "2026-12-28T15:00:00Z", createdBefore: "2026-12-28T14:00:00Z" },
      { createdFrom: "2026-12-28T14:00:00Z", status: "in_progress", conclusion: "failure" },
      { createdFrom: "2026-12-28T14:00:00Z", workflow: "../x" },
      { createdFrom: "2026-12-28T14:00:00Z", event: "Push; DROP" },
      { createdFrom: "2026-12-28T14:00:00Z", waitMs: 1000 },
    ];
    for (const input of bad) expect((await run(server, "list-workflow-runs", { ...repo, ...input })).summary, JSON.stringify(input)).toMatch(/schema validation/);
    expect(server.requests).toEqual([]);
  });

  it("declares its input shape for whoever composes a job, and reports problems in words", () => {
    const def = executors.find((e) => e.id === "graphloom.github/list-workflow-runs")!;
    expect(def.inputShape?.example).toMatchObject({ createdFrom: expect.any(String), conclusion: "failure" });
    expect(def.inputProblem?.({ ...repo })).toMatch(/unbounded/);
    expect(def.inputProblem?.({ ...repo, createdFrom: "2026-12-28T14:00:00Z" })).toBeUndefined();
  });
});

describe("graphloom.github/list-jobs", () => {
  const jobs: FakeJob[] = [
    { id: 11, runId: 5, attempt: 1, name: "unit (ubuntu)", conclusion: "failure", startedAt: "2026-12-28T14:01:00Z", completedAt: "2026-12-28T14:10:00Z", steps: [{ number: 1, name: "Checkout" }, { number: 2, name: "Test", conclusion: "failure" }] },
    { id: 12, runId: 5, attempt: 1, name: "lint", conclusion: "success" },
    { id: 21, runId: 5, attempt: 2, name: "unit (ubuntu)", conclusion: "success", runnerName: "runner-9" },
    { id: 31, runId: 6, name: "other", conclusion: "timed_out" },
  ];

  it("lists the latest attempt's jobs with times, runner and steps", async () => {
    const server = await fake({ jobs });
    const r = await run(server, "list-jobs", { ...repo, runId: 5 });
    expect(r.status).toBe("ok");
    expect(github(r).items.map((j: { id: number }) => j.id)).toEqual([21]);
    expect(github(r).items[0]).toMatchObject({ runId: 5, runAttempt: 2, conclusion: "success", runnerName: "runner-9" });
    expect(github(r).page.complete).toBe(true);
    expect(server.requests[0]!.path.split("?")[0]).toBe("/repos/acme/app/actions/runs/5/jobs");
  });

  it("lists one attempt's jobs, the failed step and completion time that put a job in a window", async () => {
    const server = await fake({ jobs });
    const r = await run(server, "list-jobs", { ...repo, runId: 5, attempt: 1 });
    expect(github(r).items.map((j: { id: number }) => j.id)).toEqual([11, 12]);
    expect(github(r).items[0]).toMatchObject({ name: "unit (ubuntu)", startedAt: "2026-12-28T14:01:00Z", completedAt: "2026-12-28T14:10:00Z", stepsTruncated: false });
    expect(github(r).items[0].steps.map((s: { conclusion: string }) => s.conclusion)).toEqual(["success", "failure"]);
    expect(r.summary).toMatch(/1 failed/);
    expect(server.requests[0]!.path.split("?")[0]).toBe("/repos/acme/app/actions/runs/5/attempts/1/jobs");
  });

  it("pages, bounds a job's steps, and refuses a bad run id", async () => {
    const many: FakeJob = { id: 99, runId: 8, name: "big", conclusion: "failure", steps: Array.from({ length: 130 }, (_, i) => ({ number: i + 1, name: `s${i}` })) };
    const server = await fake({ jobs: [many, { id: 100, runId: 8, name: "b", conclusion: "success" }] });
    const first = await run(server, "list-jobs", { ...repo, runId: 8, perPage: 1, maxPages: 1 });
    expect(github(first).page).toMatchObject({ complete: false, nextCursor: "2" });
    expect(github(first).items[0].steps).toHaveLength(100);
    expect(github(first).items[0].stepsTruncated).toBe(true);
    const second = await run(server, "list-jobs", { ...repo, runId: 8, perPage: 1, maxPages: 1, cursor: "2" });
    expect(github(second).items[0].id).toBe(100);
    expect((await run(server, "list-jobs", { ...repo, runId: 0 })).summary).toMatch(/schema validation/);
    expect((await run(server, "list-jobs", { ...repo, runId: 8, attempt: 0 })).summary).toMatch(/schema validation/);
  });
});

const stamp = (i: number) => `2026-12-28T14:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.1234567Z`;
const logOf = (lines: string[]) => lines.map((l, i) => `${stamp(i)} ${l}`).join("\n");

describe("graphloom.github/get-job-log", () => {
  it("returns a small log whole, scrubbed", async () => {
    const text = logOf(["##[group]Run go test", "ok  \tpkg/a\t0.1s", "--- FAIL: TestX (0.00s)", "##[error]Process completed with exit code 1."]);
    const server = await fake({ logs: { 7: text } });
    const r = await run(server, "get-job-log", { ...repo, jobId: 7 });
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ jobId: 7, expired: false, whole: true, truncated: false, totalLines: 4, markers: 2 });
    expect(github(r).text).toBe(text);
    expect(server.requests.map((q) => q.path)).toEqual(["/repos/acme/app/actions/jobs/7/logs", "/_storage/logs/7"]);
    // The token goes to the API only: the redirect to storage carries none.
    expect(server.requests[0]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("bounds a long log to a head, a tail and windows around the first errors, saying what it cut", async () => {
    const lines = Array.from({ length: 6000 }, (_, i) => `line ${i + 1} ${"x".repeat(40)}`);
    lines[2999] = "--- FAIL: TestDeep (0.20s)";
    lines[3000] = "    deep_test.go:42: boom";
    lines[4499] = "##[error]Process completed with exit code 1.";
    const server = await fake({ logs: { 8: logOf(lines) } });
    const r = await run(server, "get-job-log", { ...repo, jobId: 8, maxBytes: 16_384, beforeLines: 3, afterLines: 2 });
    const g = github(r);
    expect(g).toMatchObject({ whole: false, truncated: true, scanTruncated: false, totalLines: 6000, markers: 2 });
    expect(g.text).toBeUndefined();
    expect(g.head.startLine).toBe(1);
    expect(g.tail.endLine).toBe(6000);
    const kept = [g.head, g.tail, ...g.windows].reduce((n: number, s: { text: string }) => n + Buffer.byteLength(s.text), 0);
    expect(kept).toBeLessThanOrEqual(16_384);
    expect(g.windows).toHaveLength(2);
    expect(g.windows[0]).toMatchObject({ startLine: 2997, endLine: 3002 });
    expect(g.windows[0].text).toContain("--- FAIL: TestDeep");
    expect(g.windows[0].text).toContain("deep_test.go:42: boom");
    expect(g.windows[1].text).toContain("##[error]Process completed");
  });

  it("scrubs token shapes before anything leaves the executor", async () => {
    const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const AWS = "AKIA" + "ABCDEFGHIJKLMNOP";
    const server = await fake({
      logs: {
        9: logOf([
          `curl -H "Authorization: Bearer abcdefghijklmnop" https://x`,
          `cloning https://user:hunter2@github.com/acme/app.git`,
          `token is ${secret} ok`,
          `AWS_KEY ${AWS} end`,
          "GITHUB_TOKEN: ***",
          "FOO_PASSWORD=hunter2",
          "HOME=/home/runner",
          "npm_config__auth=dXNlcjpwYXNz",
          "_AUTH=zzzzzzzz",
          "x-session-id: abc123xyz",
          "-----BEGIN RSA PRIVATE KEY-----",
          "MIIEpAIBAAKCAQEA",
          "-----END RSA PRIVATE KEY-----",
          "plain line stays",
        ]),
      },
    });
    const text = github(await run(server, "get-job-log", { ...repo, jobId: 9 })).text as string;
    for (const leaked of [secret, "abcdefghijklmnop", "hunter2", AWS, "/home/runner", "MIIEpAIBAAKCAQEA", "dXNlcjpwYXNz", "zzzzzzzz", "abc123xyz"]) expect(text, leaked).not.toContain(leaked);
    expect(text).toContain("plain line stays");
    expect(text).toContain("https://[scrubbed]@github.com/acme/app.git");
    expect(text.match(/\[scrubbed\]/g)!.length).toBeGreaterThanOrEqual(11);
  });

  it("drops the rest of a line cut at the bound instead of passing it on as a line of its own", async () => {
    const long = `CUSTOM_SECRET=${"a".repeat(300_000)}CONTINUATION-LEAK${"b".repeat(100)}`;
    const server = await fake({ logs: { 13: `${long}\nafter\n` } });
    const g = github(await run(server, "get-job-log", { ...repo, jobId: 13 }));
    expect(g.text).not.toContain("CONTINUATION-LEAK");
    expect(g.text).not.toContain("aaaa");
    expect(g.text.split("\n")).toEqual(["[scrubbed][line cut]", "after"]);
    expect(g).toMatchObject({ linesCut: 1, truncated: true });
    expect(g.totalBytes).toBe(14 + 300_000 + 17 + 100 + 1 + 6);
  });

  it("answers an expired log as a result, and a job with no log as a failure", async () => {
    const server = await startFakeGitHub({ jobLogs: { 10: "expired" } });
    cleanups.push(() => server.close());
    const gone = await run(server, "get-job-log", { ...repo, jobId: 10 });
    expect(gone.status).toBe("ok");
    expect(github(gone)).toMatchObject({ expired: true, truncated: false });
    expect(gone.summary).toMatch(/expired/);
    const missing = await run(server, "get-job-log", { ...repo, jobId: 11 });
    expect(missing.status).toBe("failed");
    expect(missing.summary).toMatch(/404/);
  });

  it("surfaces a rate limit with its retry timing", async () => {
    const server = await fake({ logs: { 12: "a" } });
    server.rateLimitNext(1, 30);
    const r = await run(server, "get-job-log", { ...repo, jobId: 12 });
    expect(r.status).toBe("failed");
    expect(r.retryAfterMs).toBeGreaterThan(0);
  });

  it("refuses limits out of range", async () => {
    const server = await fake({});
    for (const input of [{ jobId: 0 }, { jobId: 1, maxBytes: 10 }, { jobId: 1, maxBytes: 2_000_000 }, { jobId: 1, errorWindows: 21 }, { jobId: 1, afterLines: 0 }]) {
      expect((await run(server, "get-job-log", { ...repo, ...input })).summary, JSON.stringify(input)).toMatch(/schema validation/);
    }
  });
});

describe("the log collector and scrubber", () => {
  const limits = { maxBytes: 4096, errorWindows: 2, beforeLines: 2, afterLines: 1 };

  it("merges markers that fall inside one window and counts markers that got none", () => {
    const c = new LogCollector(limits);
    const lines = Array.from({ length: 2000 }, (_, i) => `l${i + 1} ${"y".repeat(30)}`);
    lines[500] = "##[error]one";
    lines[501] = "##[error]two";
    lines[900] = "panic: three";
    lines[1200] = "level=fatal four";
    for (const l of lines) c.push(l);
    const v = c.finish();
    expect(v.markers).toBe(4);
    expect(v.windows).toHaveLength(2);
    expect(v.windows[0]!.text).toContain("##[error]two");
    expect(v.markersWithoutWindow).toBe(1);
  });

  it("repeats nothing the head or tail shows, cuts a long line, and a marker in the head makes no extra window", () => {
    const c = new LogCollector({ ...limits, maxBytes: 1024 });
    for (let i = 1; i <= 400; i++) c.push(i === 2 ? "##[error]early" : i === 399 ? "FAIL\tpkg/x 0.1s" : i === 200 ? "z".repeat(5000) : `r${i}`);
    const v = c.finish();
    expect(v.head!.text).toContain("##[error]early");
    expect(v.tail!.text).toContain("FAIL\tpkg/x");
    expect(v.windows).toEqual([]);
    expect(v.tail!.startLine).toBeGreaterThan(v.head!.endLine);
    const whole = new LogCollector({ ...limits, maxBytes: 9000 });
    whole.push("z".repeat(5000));
    expect(whole.finish().text).toContain("[line cut]");
  });

  it("keeps the marker in its window when the context before it fills the share, and never exceeds maxBytes in all", () => {
    const run = (maxBytes: number, errorWindows: number, width: number, markerAt: number[]) => {
      const c = new LogCollector({ maxBytes, errorWindows, beforeLines: 40, afterLines: 20 });
      for (let i = 1; i <= 3000; i++) c.push(markerAt.includes(i) ? `##[error]${"e".repeat(150)}` : `ctx ${i} ${"c".repeat(width)}`);
      return c.finish();
    };
    const v = run(16_384, 5, 100, [1500]);
    expect(v.windows).toHaveLength(1);
    expect(v.windows[0]!.text).toContain("##[error]");
    const size = (x: ReturnType<typeof run>) => [x.head, x.tail, ...x.windows].reduce((n, seg) => n + (seg === null ? 0 : Buffer.byteLength(seg.text) + 1), 0);
    expect(size(v)).toBeLessThanOrEqual(16_384);
    const small = run(1024, 20, 170, [200, 400, 600, 800, 1000, 1200, 1400]);
    expect(size(small)).toBeLessThanOrEqual(1024);
    expect(small.windows.every((w) => w.text.includes("##[error]") || w.text.includes("ctx"))).toBe(true);
    const long = new LogCollector({ maxBytes: 1024, errorWindows: 1, beforeLines: 1, afterLines: 1 });
    for (let i = 1; i <= 50; i++) long.push(i === 25 ? `##[error]${"z".repeat(1900)}` : i === 50 ? "q".repeat(1900) : `n${i}`);
    expect(size(long.finish())).toBeLessThanOrEqual(1024);
  });

  it("gives a marker the full window could not take a window of its own", () => {
    const c = new LogCollector({ maxBytes: 1024, errorWindows: 2, beforeLines: 1, afterLines: 3 });
    for (let i = 1; i <= 400; i++) c.push(i === 200 || i === 201 ? `##[error]${String(i).repeat(1)}${"m".repeat(210)}` : `n${i}`);
    const v = c.finish();
    expect(v.windows).toHaveLength(2);
    expect(v.windows.map((w) => w.text.includes("##[error]"))).toEqual([true, true]);
    expect(v.markersWithoutWindow).toBe(0);
  });

  it("reports a long line cut at the line bound: not a whole, untruncated log", () => {
    const c = new LogCollector({ maxBytes: 4096, errorWindows: 1, beforeLines: 1, afterLines: 1 });
    c.push("w".repeat(10_000));
    const v = c.finish();
    expect(v).toMatchObject({ whole: true, linesCut: 1, totalBytes: 10_001 });
  });

  it("keeps timestamps, scrubs a multi-line key block, and leaves ordinary Go output alone", () => {
    const s = new LineScrubber();
    expect(s.scrub("2026-12-28T14:00:00.1Z export API_KEY=abcdef")).toBe("2026-12-28T14:00:00.1Z [scrubbed]");
    expect(scrubLogText("ok  \tgithub.com/acme/app/pkg\t0.012s\n    foo_test.go:12: expected 3, got 4")).toBe("ok  \tgithub.com/acme/app/pkg\t0.012s\n    foo_test.go:12: expected 3, got 4");
  });
});
