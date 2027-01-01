// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors, GITHUB_EXECUTOR_VERSION } from "./executors.js";
import { GITHUB_CREDENTIAL, GITHUB_EXECUTOR_IDS, githubBinding, githubExecutorPackage } from "./package.js";
import { FAKE_VIEWER, startFakeGitHub, type FakeGitHub, type FakeIssue, type FakeTimelineEvent } from "./testing/fake-github.js";

// Executors are exercised through the SDK contract only. Process isolation,
// effect grants, and credential redaction belong to the host and are tested there.

const TOKEN = "ghp_fake_secret_token_value";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

async function fake(seed?: Parameters<typeof startFakeGitHub>[0]): Promise<FakeGitHub> {
  const server = await startFakeGitHub(seed);
  cleanups.push(() => server.close());
  return server;
}

interface Harness {
  baseUrl: string;
  token?: string;
  /** Abort in-flight requests after this long, as if the executor process died. */
  abortAfterMs?: number;
}

function runner(server: FakeGitHub, opts: { token?: string; abortAfterMs?: number } = {}): Harness {
  return { baseUrl: server.baseUrl, ...opts };
}

interface Output {
  status: "ok" | "failed" | "conflict";
  summary: string;
  evidence?: { kind: string; payload: unknown }[];
}

let opSeq = 0;
async function run(h: Harness, id: string, input: unknown, opts: { runId?: string } = {}): Promise<Output> {
  const def = executors.find((e) => e.id === `graphloom.github/${id}`) as ExecutorDefinition | undefined;
  if (!def) throw new Error(`no executor ${id}`);
  if (def.inputSchema && !def.inputSchema(input)) {
    return { status: "failed", summary: `executor ${def.id}: input failed schema validation` };
  }
  opSeq += 1;
  process.env[GITHUB_API_URL_ENV] = h.baseUrl;
  return (await def.execute(input, {
    runId: opts.runId ?? "run-1",
    operationId: `op-${opSeq}`,
    generation: 1,
    worktreePath: os.tmpdir(),
    artifactDir: os.tmpdir(),
    credentials: { get: async (name) => (name === GITHUB_CREDENTIAL ? h.token : undefined) },
    ...(h.abortAfterMs !== undefined ? { signal: AbortSignal.timeout(h.abortAfterMs) } : {}),
  })) as Output;
}

function github(result: Output): Record<string, unknown> {
  return (result.evidence?.[0]?.payload as { github: Record<string, unknown> }).github;
}

describe("package manifest", () => {
  it("declares exactly the executors the entry module serves", () => {
    expect([...GITHUB_EXECUTOR_IDS].sort()).toEqual(executors.map((e) => e.id).sort());
    expect(new Set(executors.map((e) => e.version))).toEqual(new Set([GITHUB_EXECUTOR_VERSION]));
    expect(githubExecutorPackage.entryModule).toMatch(/executors\.js$/);
  });

  it("binds reads by default and writes only when asked", () => {
    expect(githubBinding()).toEqual({ allowedEffects: ["read"] });
    expect(githubBinding({ token: "t", allowWrites: true, baseUrl: "http://gh" })).toEqual({
      allowedEffects: ["read", "write"],
      credentials: { github: "t" },
      env: { [GITHUB_API_URL_ENV]: "http://gh" },
    });
  });
});

const issues: FakeIssue[] = [
  ...Array.from({ length: 7 }, (_, i) => ({
    number: i + 1,
    title: `issue ${i + 1}`,
    state: "open" as const,
    labels: i % 2 === 0 ? ["bug"] : ["docs"],
  })),
  { number: 8, title: "a pull request", state: "open", labels: ["bug"], pullRequest: true },
];

describe("graphloom.github reads", () => {
  it("returns bounded pages with cursors and never presents a page as complete", async () => {
    const server = await fake({ issues });
    const r = runner(server);

    const first = await run(r, "list-issues", { owner: "acme", repo: "app", perPage: 2, maxPages: 2 });
    expect(first.status).toBe("ok");
    const firstPage = github(first);
    expect((firstPage.items as { number: number }[]).map((i) => i.number)).toEqual([1, 2, 3, 4]);
    expect(firstPage.page).toEqual({
      startCursor: "1",
      nextCursor: "3",
      pagesFetched: 2,
      perPage: 2,
      complete: false,
      excludedPullRequests: 0,
    });
    expect(firstPage.query).toEqual({ owner: "acme", repo: "app", state: "open", labels: [], perPage: 2 });
    expect(typeof firstPage.retrievedAt).toBe("string");
    expect(first.summary).toMatch(/more after cursor 3/);

    const rest = await run(r, "list-issues", {
      owner: "acme",
      repo: "app",
      perPage: 2,
      cursor: "3",
      maxPages: 10,
    });
    const restPage = github(rest);
    expect((restPage.items as { number: number }[]).map((i) => i.number)).toEqual([5, 6, 7]);
    expect(restPage.page).toMatchObject({ nextCursor: null, pagesFetched: 2, complete: true, excludedPullRequests: 1 });
    expect(server.requests.filter((q) => q.method === "GET")).toHaveLength(4);
  });

  it("surfaces rate limits with retry timing instead of retrying", async () => {
    const server = await fake({ issues });
    server.rateLimitNext(1, 120);
    const result = await run(runner(server), "list-issues", { owner: "acme", repo: "app" });
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/GitHub rate limited GET \/repos\/acme\/app\/issues; retry after 1[12][0-9]s, limit resets at /);
    expect(github(result)).toMatchObject({ outcome: "rate-limited", rateLimit: { limit: 60, remaining: 0 } });
    expect(server.requests).toHaveLength(1);
  });

  it("rejects malformed input in the executor process before any request", async () => {
    const server = await fake({ issues });
    const result = await run(runner(server), "list-issues", { owner: "acme", repo: "../etc", maxPages: 50 });
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/input failed schema validation/);
    expect(server.requests).toHaveLength(0);
  });

  it("sends the bound token to GitHub as a bearer credential", async () => {
    const server = await fake({ issues });
    const result = await run(runner(server, { token: TOKEN }), "get-issue", { owner: "acme", repo: "app", number: 1 });
    expect(result.status).toBe("ok");
    expect(server.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });
});

describe("graphloom.github/list-issues assignee", () => {
  const assigned: FakeIssue[] = [
    { number: 1, title: "mine", state: "open", labels: [], assignee: "hanahmily" },
    { number: 2, title: "theirs", state: "open", labels: [], assignee: "other" },
    { number: 3, title: "nobody", state: "open", labels: [] },
    { number: 4, title: "a pull", state: "open", labels: [], assignee: "hanahmily", pullRequest: true },
  ];
  const numbers = (r: Output) => (github(r).items as { number: number }[]).map((i) => i.number);

  it("matches the labels filter case-insensitively, like GitHub", async () => {
    const server = await fake({ issues: [{ number: 1, title: "x", state: "open", labels: ["Bug"] }, { number: 2, title: "y", state: "open", labels: ["docs"] }] });
    expect(numbers(await run(runner(server), "list-issues", { owner: "acme", repo: "app", labels: ["bUG"] }))).toEqual([1]);
  });

  it("sends the login as GitHub's assignee filter and records it in the query", async () => {
    const server = await fake({ issues: assigned });
    const r = await run(runner(server), "list-issues", { owner: "acme", repo: "app", assignee: "hanahmily" });
    expect(r.status).toBe("ok");
    expect(numbers(r)).toEqual([1]);
    expect(github(r).query).toMatchObject({ assignee: "hanahmily" });
    expect(server.requests[0]?.path).toContain("assignee=hanahmily");
  });

  it("passes none and * through, and sends no filter when absent", async () => {
    const server = await fake({ issues: assigned });
    expect(numbers(await run(runner(server), "list-issues", { owner: "acme", repo: "app", assignee: "none" }))).toEqual([3]);
    expect(numbers(await run(runner(server), "list-issues", { owner: "acme", repo: "app", assignee: "*" }))).toEqual([1, 2]);
    const all = await run(runner(server), "list-issues", { owner: "acme", repo: "app" });
    expect(numbers(all)).toEqual([1, 2, 3]);
    expect(github(all).query).not.toHaveProperty("assignee");
    expect(server.requests.at(-1)?.path).not.toContain("assignee");
  });

  it("rejects a malformed assignee before any request", async () => {
    const server = await fake({ issues: assigned });
    for (const assignee of ["", "a b", "-x", "x/y", "a&labels=b", "x".repeat(40), 7]) {
      const r = await run(runner(server), "list-issues", { owner: "acme", repo: "app", assignee });
      expect(r.summary, String(assignee)).toMatch(/input failed schema validation/);
    }
    const def = executors.find((e) => e.id === "graphloom.github/list-issues") as ExecutorDefinition;
    expect(def.inputProblem!({ owner: "o", repo: "r", assignee: "a b" })).toMatch(/^assignee: /);
    expect(def.inputProblem!({ owner: "o", repo: "r", assignee: "dependabot[bot]" })).toBeUndefined();
    expect(server.requests).toHaveLength(0);
  });
});

describe("graphloom.github/list-issue-closing-pulls", () => {
  it("lists the pull requests GitHub records as closing the issue, with their state and head branch", async () => {
    const server = await fake({ issues });
    server.closingPulls.set(1, [
      { number: 30, state: "MERGED", url: "https://github.com/acme/app/pull/30", headRefName: "fix/1", repository: { nameWithOwner: "acme/app" } },
      { number: 31, state: "OPEN", headRefName: "topic", repository: { nameWithOwner: "other/app" } },
      { number: 32, state: "CLOSED" },
    ]);
    const r = await run(runner(server), "list-issue-closing-pulls", { owner: "acme", repo: "app", number: 1, perPage: 2, maxPages: 5 });
    expect(r.status).toBe("ok");
    expect(github(r).items).toEqual([
      { number: 30, repository: "acme/app", url: "https://github.com/acme/app/pull/30", state: "merged", headRef: "fix/1" },
      { number: 31, repository: "other/app", url: null, state: "open", headRef: "topic" },
      { number: 32, repository: null, url: null, state: "closed", headRef: null },
    ]);
    expect(github(r).page).toMatchObject({ complete: true, pagesFetched: 2, nextCursor: null });
    expect(server.requests.map((q) => q.path)).toEqual(["/graphql", "/graphql"]);
  });

  it("is incomplete when its pages run out, and fails on an unknown issue", async () => {
    const server = await fake({ issues });
    server.closingPulls.set(1, [{ number: 30, state: "OPEN" }, { number: 31, state: "OPEN" }]);
    const first = await run(runner(server), "list-issue-closing-pulls", { owner: "acme", repo: "app", number: 1, perPage: 1, maxPages: 1 });
    expect(github(first).page).toMatchObject({ complete: false });
    const missing = await run(runner(server), "list-issue-closing-pulls", { owner: "acme", repo: "app", number: 99 });
    expect(missing.status).toBe("failed");
  });
});

describe("graphloom.github/list-issue-relations", () => {
  const seed = {
    milestones: [{ number: 1, title: "M1", state: "open" as const, dueOn: "2026-12-08T00:00:00Z" }],
    issues: [
      { number: 10, title: "blocked", state: "open" as const, labels: [], milestone: 1, createdAt: "2026-10-01T00:00:00Z", blockedBy: [20, 21] },
      { number: 11, title: "umbrella", state: "open" as const, labels: [], subIssues: [12, 13, 14] },
      { number: 20, title: "open blocker", state: "open" as const, labels: [] },
      { number: 21, title: "closed blocker", state: "closed" as const, labels: [] },
    ],
  };

  it("reads each issue's state, creation time, milestone, blockers and sub-issue count in one GraphQL query, in the given order", async () => {
    const server = await fake(seed);
    const r = await run(runner(server), "list-issue-relations", { owner: "acme", repo: "app", numbers: [11, 10] });
    expect(r.status).toBe("ok");
    expect(github(r).items).toEqual([
      { number: 11, state: "open", createdAt: "2026-09-01T00:00:00Z", milestone: null, blockedBy: { total: 0, items: [] }, subIssues: { total: 3 } },
      { number: 10, state: "open", createdAt: "2026-10-01T00:00:00Z", milestone: { number: 1, title: "M1", dueOn: "2026-12-08T00:00:00Z" }, blockedBy: { total: 2, items: [{ number: 20, repository: "acme/app", state: "open" }, { number: 21, repository: "acme/app", state: "closed" }] }, subIssues: { total: 0 } },
    ]);
    expect(github(r).query).toEqual({ owner: "acme", repo: "app", numbers: [11, 10] });
    expect(server.requests.map((q) => q.path)).toEqual(["/graphql"]);
  });

  it("fails on an unknown issue rather than answering in part, and refuses a malformed list of numbers", async () => {
    const server = await fake(seed);
    const missing = await run(runner(server), "list-issue-relations", { owner: "acme", repo: "app", numbers: [10, 99] });
    expect(missing.status).toBe("failed");
    expect(missing.summary).toMatch(/99/);
    for (const numbers of [[], [0], [1, 1], Array.from({ length: 101 }, (_, i) => i + 1), "10"]) {
      expect((await run(runner(server), "list-issue-relations", { owner: "acme", repo: "app", numbers })).summary, JSON.stringify(numbers)).toMatch(/schema validation/);
    }
    expect(server.requests).toHaveLength(1);
  });
});

describe("graphloom.github/list-milestone-open-issues", () => {
  const seed = {
    milestones: [
      { number: 1, title: "M1", state: "open" as const, dueOn: "2026-12-08T00:00:00Z" },
      { number: 2, title: "M2", state: "closed" as const },
      { number: 3, title: "M3", state: "open" as const, dueOn: null },
    ],
    issues: [
      { number: 5, title: "b", state: "open" as const, labels: [], milestone: 1, createdAt: "2026-10-02T00:00:00Z" },
      { number: 6, title: "a", state: "open" as const, labels: [], milestone: 1, createdAt: "2026-10-01T00:00:00Z" },
      { number: 7, title: "c", state: "closed" as const, labels: [], milestone: 1 },
      { number: 8, title: "d", state: "open" as const, labels: [], milestone: 1, createdAt: "2026-10-03T00:00:00Z" },
      { number: 9, title: "e", state: "open" as const, labels: [], milestone: 2 },
      { number: 15, title: "pr", state: "open" as const, labels: [], milestone: 1, pullRequest: true },
    ],
  };

  it("lists every milestone with its due date, its open issues' count (pull requests not counted) and the oldest few", async () => {
    const server = await fake(seed);
    const r = await run(runner(server), "list-milestone-open-issues", { owner: "acme", repo: "app", sample: 2, perPage: 2, maxPages: 3 });
    expect(r.status).toBe("ok");
    expect(github(r).items).toEqual([
      { number: 1, title: "M1", state: "open", dueOn: "2026-12-08T00:00:00Z", openIssues: { total: 3, sample: [6, 5] } },
      { number: 2, title: "M2", state: "closed", dueOn: null, openIssues: { total: 1, sample: [9] } },
      { number: 3, title: "M3", state: "open", dueOn: null, openIssues: { total: 0, sample: [] } },
    ]);
    expect(github(r).page).toMatchObject({ complete: true, pagesFetched: 2 });
    const open = await run(runner(server), "list-milestone-open-issues", { owner: "acme", repo: "app", state: "open" });
    expect((github(open).items as Array<{ number: number }>).map((m) => m.number)).toEqual([1, 3]);
  });

  it("is incomplete when its pages run out, and refuses a cursor or an oversized sample", async () => {
    const server = await fake(seed);
    const r = await run(runner(server), "list-milestone-open-issues", { owner: "acme", repo: "app", perPage: 1, maxPages: 1 });
    expect(github(r).page).toMatchObject({ complete: false });
    expect((await run(runner(server), "list-milestone-open-issues", { owner: "acme", repo: "app", cursor: "2" })).summary).toMatch(/schema validation/);
    expect((await run(runner(server), "list-milestone-open-issues", { owner: "acme", repo: "app", sample: 11 })).summary).toMatch(/schema validation/);
  });
});

describe("graphloom.github/list-issue-timeline", () => {
  const crossRef = (n: number, state: string, extra: Record<string, unknown> = {}) => ({
    event: "cross-referenced",
    created_at: "2026-09-02T00:00:00Z",
    actor: { login: "octo" },
    source: { type: "issue", issue: { number: n, state, html_url: `https://github.com/acme/app/pull/${n}`, repository: { full_name: "acme/app" }, ...extra } },
  });
  const events: FakeTimelineEvent[] = [
    { event: "labeled", created_at: "2026-09-01T00:00:00Z" },
    crossRef(10, "open", { pull_request: { merged_at: null } }),
    crossRef(11, "closed", { pull_request: { merged_at: "2026-09-03T00:00:00Z" } }),
    crossRef(12, "open"),
    { event: "commented", created_at: "2026-09-03T00:00:00Z" },
    { event: "closed", created_at: "2026-09-04T00:00:00Z", actor: { login: "octo" }, commit_id: "abc", state_reason: "completed" },
  ];

  it("returns only cross-reference and closed events, bounded to what a caller decides on", async () => {
    const server = await fake({ issues });
    server.timeline.set(1, events);
    const r = await run(runner(server), "list-issue-timeline", { owner: "acme", repo: "app", number: 1 });
    expect(r.status).toBe("ok");
    const out = github(r);
    expect(out.items).toEqual([
      { event: "cross-referenced", createdAt: "2026-09-02T00:00:00Z", actor: "octo", source: { number: 10, repository: "acme/app", url: "https://github.com/acme/app/pull/10", state: "open", pullRequest: { merged: false, headRef: null, title: null, titleTruncated: false, closes: [] } } },
      { event: "cross-referenced", createdAt: "2026-09-02T00:00:00Z", actor: "octo", source: { number: 11, repository: "acme/app", url: "https://github.com/acme/app/pull/11", state: "closed", pullRequest: { merged: true, headRef: null, title: null, titleTruncated: false, closes: [] } } },
      { event: "cross-referenced", createdAt: "2026-09-02T00:00:00Z", actor: "octo", source: { number: 12, repository: "acme/app", url: "https://github.com/acme/app/pull/12", state: "open", pullRequest: null } },
      { event: "closed", createdAt: "2026-09-04T00:00:00Z", actor: "octo", commitId: "abc", stateReason: "completed" },
    ]);
    expect(out.page).toMatchObject({ complete: true, nextCursor: null, excludedEvents: 2 });
    expect(out.query).toEqual({ owner: "acme", repo: "app", number: 1, perPage: 30 });
    expect(server.requests[0]?.path).toMatch(/^\/repos\/acme\/app\/issues\/1\/timeline\?/);
  });

  it("reports the issues a pull request's title and body close, and nothing for a mention", async () => {
    const server = await fake({ issues });
    const long = `${"x".repeat(10_000)}\nFixes #1`;
    server.timeline.set(1, [
      crossRef(20, "closed", { pull_request: { merged_at: "2026-09-03T00:00:00Z" }, title: "Split from #1", body: "Follow-ups: #1 and acme/app#2 are left for later." }),
      crossRef(21, "open", { pull_request: { merged_at: null }, title: "RESOLVES acme/app#1", body: null }),
      crossRef(22, "open", { pull_request: { merged_at: null }, title: "t", body: long }),
      crossRef(23, "open", { pull_request: { merged_at: null }, title: "t", body: "closes: #3, fixes other/repo#1" }),
      // No repository named: a bare #N is the pull request's own repository's, from its URL, never the timeline's.
      crossRef(24, "open", { pull_request: { merged_at: null }, title: "t", body: "Fixes #1", repository: null, html_url: "https://github.com/fork/app/pull/24" }),
      crossRef(25, "open", { pull_request: { merged_at: null }, title: "t", body: "Fixes #1", repository: null, html_url: null }),
    ]);
    const r = await run(runner(server), "list-issue-timeline", { owner: "acme", repo: "app", number: 1 });
    const closes = (github(r).items as Array<{ source: { number: number; pullRequest: { closes: string[]; title: string | null } } }>).map((i) => [i.source.number, i.source.pullRequest.closes]);
    expect(closes).toEqual([
      [20, []],
      [21, ["acme/app#1"]],
      [22, ["acme/app#1"]],
      [23, ["acme/app#3", "other/repo#1"]],
      [24, ["fork/app#1"]],
      [25, []],
    ]);
  });

  it("pages with cursors and reports the next one", async () => {
    const server = await fake({ issues });
    server.timeline.set(1, events);
    const first = await run(runner(server), "list-issue-timeline", { owner: "acme", repo: "app", number: 1, perPage: 2, maxPages: 1 });
    expect(github(first).page).toMatchObject({ complete: false, nextCursor: "2", pagesFetched: 1, perPage: 2 });
    expect((github(first).items as unknown[]).length).toBe(1);
    const rest = await run(runner(server), "list-issue-timeline", { owner: "acme", repo: "app", number: 1, perPage: 2, cursor: "2", maxPages: 10 });
    expect(github(rest).page).toMatchObject({ complete: true });
    expect((github(rest).items as unknown[]).length).toBe(3);
  });

  it("fails on an unknown issue, surfaces rate limits, and rejects malformed input", async () => {
    const server = await fake({ issues });
    const missing = await run(runner(server), "list-issue-timeline", { owner: "acme", repo: "app", number: 99 });
    expect(missing.status).toBe("failed");
    server.rateLimitNext(1, 120);
    const limited = await run(runner(server), "list-issue-timeline", { owner: "acme", repo: "app", number: 1 });
    expect(github(limited)).toMatchObject({ outcome: "rate-limited" });
    const before = server.requests.length;
    for (const input of [{ owner: "acme", repo: "app" }, { owner: "acme", repo: "app", number: "1" }, { owner: "acme", repo: "app", number: 0 }]) {
      expect((await run(runner(server), "list-issue-timeline", input)).summary).toMatch(/input failed schema validation/);
    }
    expect(server.requests).toHaveLength(before);
  });

  it("reports a timeline title it cut", async () => {
    const server = await fake({ issues });
    server.timeline.set(1, [crossRef(30, "open", { pull_request: { merged_at: null }, title: "t".repeat(250), body: "" })]);
    const r = await run(runner(server), "list-issue-timeline", { owner: "acme", repo: "app", number: 1 });
    const pull = (github(r).items as Array<{ source: { pullRequest: { title: string; titleTruncated: boolean } } }>)[0]!.source.pullRequest;
    expect(pull).toMatchObject({ titleTruncated: true });
    expect(pull.title).toHaveLength(201);
  });
});

/**
 * Bodies a graph decides scope from (apache/skywalking#14296: a 5,640-character issue whose last section, at character
 * 4,728, assigned required scope, was cut at 4,000 with no flag). A read returns a body whole up to GitHub's own maximum,
 * and says, beside the text, when it cut one and how long the whole was.
 */
describe("graphloom.github bodies", () => {
  const LAST_SECTION = "## BydbQL streaming delivery\n\nThe query path must stream results.";
  const longIssue = `${"Background paragraph. ".repeat(250)}\n\n${LAST_SECTION}`;
  const huge = "z".repeat(70_000);

  it("returns a long issue body whole, its last section past character 4,000 included", async () => {
    expect(longIssue.indexOf("BydbQL")).toBeGreaterThan(4_700);
    const server = await fake({ issues: [{ number: 1, title: "long", state: "open", labels: [], body: longIssue }] });
    const item = github(await run(runner(server), "get-issue", { owner: "acme", repo: "app", number: 1 })).item as Record<string, unknown>;
    expect(item).toMatchObject({ body: longIssue, bodyTruncated: false, bodyLength: longIssue.length });
    expect(String(item.body)).toContain(LAST_SECTION);
  });

  it("returns a body at GitHub's maximum whole and flags one past it with its length", async () => {
    const atMax = "m".repeat(65_536);
    const server = await fake({ issues: [{ number: 1, title: "max", state: "open", labels: [], body: atMax }, { number: 2, title: "past", state: "open", labels: [], body: huge }] });
    const whole = github(await run(runner(server), "get-issue", { owner: "acme", repo: "app", number: 1 })).item as Record<string, unknown>;
    expect(whole).toMatchObject({ bodyTruncated: false, bodyLength: 65_536 });
    expect(whole.body).toBe(atMax);
    const cut = github(await run(runner(server), "get-issue", { owner: "acme", repo: "app", number: 2 })).item as Record<string, unknown>;
    expect(cut).toMatchObject({ bodyTruncated: true, bodyLength: 70_000 });
    expect(String(cut.body)).toHaveLength(65_537);
    expect(String(cut.body).endsWith("…")).toBe(true);
  });

  it("reports an empty body as complete", async () => {
    const server = await fake({ issues: [{ number: 1, title: "x", state: "open", labels: [], body: "" }] });
    expect(github(await run(runner(server), "get-issue", { owner: "acme", repo: "app", number: 1 })).item).toMatchObject({ body: "", bodyTruncated: false, bodyLength: 0 });
  });

  it("returns a long pull request body whole, and flags one past the maximum", async () => {
    const server = await fake({
      pulls: [
        { number: 7, title: "long", state: "open", head: "fix/7", base: "main", body: longIssue },
        { number: 8, title: "huge", state: "open", head: "fix/8", base: "main", body: huge },
      ],
    });
    expect(github(await run(runner(server), "get-pull", { owner: "acme", repo: "app", number: 7 })).item).toMatchObject({ body: longIssue, bodyTruncated: false, bodyLength: longIssue.length });
    expect(github(await run(runner(server), "get-pull", { owner: "acme", repo: "app", number: 8 })).item).toMatchObject({ bodyTruncated: true, bodyLength: 70_000 });
  });

  it("returns issue comments whole and flags one past the maximum", async () => {
    const server = await fake({ issues: [{ number: 1, title: "x", state: "open", labels: [] }] });
    server.comments.set(1, [{ id: 1, body: longIssue }, { id: 2, body: huge }]);
    const items = github(await run(runner(server), "list-issue-comments", { owner: "acme", repo: "app", number: 1 })).items as Record<string, unknown>[];
    expect(items[0]).toMatchObject({ body: longIssue, bodyTruncated: false, bodyLength: longIssue.length });
    expect(items[1]).toMatchObject({ bodyTruncated: true, bodyLength: 70_000 });
  });
});

describe("graphloom.github/get-file", () => {
  const doc = "# Design\n\nA bounded join, 93% of it.\n";
  const files = [
    { repo: "acme/private", path: "docs/design.md", ref: "main", content: doc },
    { repo: "acme/private", path: "docs/design.md", ref: "next", content: "# Next\n" },
    { repo: "acme/private", path: "docs/binary.bin", content: Buffer.from([0xff, 0xfe, 0x00, 0x80]) },
    { repo: "acme/private", path: "docs/huge.md", content: "x", size: 2_000_000 },
  ];
  const read = (server: FakeGitHub, input: Record<string, unknown>) => run(runner(server, { token: TOKEN }), "get-file", { owner: "acme", repo: "private", ...input });

  it("returns the text whole with its blob sha and size, read-only", async () => {
    const server = await fake({ files });
    const result = await read(server, { path: "docs/design.md" });
    expect(result.status).toBe("ok");
    const item = github(result).item as Record<string, unknown>;
    // The blob sha is git's: sha1 of "blob <bytes>\0<content>".
    expect(item).toEqual({ found: true, path: "docs/design.md", ref: null, sha: createHash("sha1").update(`blob ${Buffer.byteLength(doc)}\0${doc}`).digest("hex"), size: Buffer.byteLength(doc), text: doc });
    expect(github(result).query).toEqual({ owner: "acme", repo: "private", path: "docs/design.md", ref: null });
    expect(server.requests.map((r) => r.method)).toEqual(["GET"]);
    expect(server.requests[0]!.path).toBe("/repos/acme/private/contents/docs/design.md");
    expect(server.requests[0]!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("reads at a ref", async () => {
    const server = await fake({ files });
    const result = await read(server, { path: "docs/design.md", ref: "next" });
    expect((github(result).item as { text: string }).text).toBe("# Next\n");
    expect(server.requests[0]!.path).toBe("/repos/acme/private/contents/docs/design.md?ref=next");
  });

  it("answers a path that is not readable text as found: false with the reason, not as a failed job", async () => {
    const server = await fake({ files });
    const reason = async (input: Record<string, unknown>) => {
      const result = await read(server, input);
      expect(result.status).toBe("ok");
      return github(result).item;
    };
    expect(await reason({ path: "docs/missing.md" })).toMatchObject({ found: false, reason: "not-found" });
    expect(await reason({ path: "docs/design.md", ref: "gone" })).toMatchObject({ found: false, reason: "not-found" });
    expect(await reason({ path: "docs" })).toMatchObject({ found: false, reason: "not-a-file" });
    expect(await reason({ path: "docs/binary.bin" })).toMatchObject({ found: false, reason: "not-text" });
    expect(await reason({ path: "docs/huge.md" })).toMatchObject({ found: false, reason: "too-large" });
  });

  it("refuses a path that escapes the repository, and names the failing field", async () => {
    const server = await fake({ files });
    const def = executors.find((e) => e.id === "graphloom.github/get-file") as ExecutorDefinition;
    for (const bad of ["../x", "/etc/passwd", "a//b", "a/./b", ""]) {
      expect((await read(server, { path: bad })).summary, bad).toMatch(/input failed schema validation/);
    }
    expect(def.inputProblem!({ owner: "o", repo: "r" })).toBe("path: required");
    expect(def.inputProblem!({ owner: "o", repo: "r", path: 7 })).toBe("path: must be a string");
    expect(server.requests).toHaveLength(0);
  });

  it("fails a rate limit with retry timing like the other reads", async () => {
    const server = await fake({ files });
    server.rateLimitNext(1, 30);
    const result = await read(server, { path: "docs/design.md" });
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/rate limited/);
  });
});

describe("graphloom.github writes", () => {
  const comment = { owner: "acme", repo: "app", issueNumber: 3, body: "Triage: needs repro", idempotencyKey: "triage-3" };

  it("requires a credential binding for writes", async () => {
    const server = await fake({ issues });
    const result = await run(runner(server), "create-issue-comment", comment);
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/require the "github" credential binding/);
    expect(server.requests).toHaveLength(0);
  });

  it("reconciles a comment after the executor dies mid-POST instead of duplicating it", async () => {
    const server = await fake({ issues });
    server.hangAfterNextWrite();
    const crashed = await run(runner(server, { token: TOKEN, abortAfterMs: 500 }), "create-issue-comment", comment);
    expect(crashed.status).toBe("failed");
    expect(crashed.summary).toMatch(/comment outcome unknown/);
    expect(server.comments.get(3)).toHaveLength(1);

    // A new attempt (new operation id) for the same idempotency key.
    const retried = await run(runner(server, { token: TOKEN }), "create-issue-comment", comment);
    expect(retried.status).toBe("ok");
    expect(github(retried)).toMatchObject({
      operation: "create-issue-comment",
      outcome: "reconciled",
      idempotencyKey: "triage-3",
      target: { owner: "acme", repo: "app", issueNumber: 3 },
    });
    expect(server.comments.get(3)).toHaveLength(1);
    expect(server.comments.get(3)?.[0]?.body).toContain("<!-- graphloom-op: run-1/triage-3 -->");
    expect(server.requests.filter((q) => q.method === "POST")).toHaveLength(1);
  });

  it("confirms an interrupted POST by its marker within the same attempt", async () => {
    const server = await fake({ issues });
    server.dropAfterNextWrite();
    const result = await run(runner(server, { token: TOKEN }), "create-issue-comment", comment);
    expect(result.status).toBe("ok");
    expect(github(result)).toMatchObject({ outcome: "reconciled" });
    expect(server.comments.get(3)).toHaveLength(1);
  });

  it("keys reconciliation to the run so another run posts its own comment", async () => {
    const server = await fake({ issues });
    const r = runner(server, { token: TOKEN });
    await run(r, "create-issue-comment", comment, { runId: "run-a" });
    const second = await run(r, "create-issue-comment", comment, { runId: "run-b" });
    expect(github(second)).toMatchObject({ outcome: "created" });
    expect(server.comments.get(3)).toHaveLength(2);
  });

  it("creates a pull request once and refuses to shadow a foreign open one", async () => {
    const server = await fake({
      pulls: [{ number: 1, title: "manual", state: "open", head: "acme:manual", base: "main", body: "by hand" }],
    });
    const r = runner(server, { token: TOKEN });
    const pull = { owner: "acme", repo: "app", base: "main", title: "Fix greeting", idempotencyKey: "fix-1" };

    const foreign = await run(r, "create-pull", { ...pull, head: "manual" });
    expect(foreign.status).toBe("conflict");
    expect((foreign as { effects?: string }).effects).toBe("none");
    expect(foreign.summary).toMatch(/open pull request #1 .* lacks this operation's marker/);

    const created = await run(r, "create-pull", { ...pull, head: "graphloom/fix-1" });
    expect(created.status).toBe("ok");
    expect(github(created)).toMatchObject({ outcome: "created", target: { head: "acme:graphloom/fix-1", base: "main" } });

    const again = await run(r, "create-pull", { ...pull, head: "graphloom/fix-1" });
    expect(github(again)).toMatchObject({ outcome: "reconciled" });
    expect(server.pulls).toHaveLength(2);
    expect(server.requests.filter((q) => q.method === "POST")).toHaveLength(1);
  });

  it("finds its marked pull request past the first page of a reused branch", async () => {
    const reused = Array.from({ length: 150 }, (_, i) => ({
      number: i + 1,
      title: `old ${i + 1}`,
      state: "closed" as const,
      head: "acme:reuse",
      base: "main",
      body: "earlier attempt",
    }));
    const server = await fake({
      pulls: [
        ...reused,
        { number: 151, title: "ours", state: "open", head: "acme:reuse", base: "main", body: "x\n\n<!-- graphloom-op: run-1/fix-2 -->" },
      ],
    });
    const result = await run(runner(server, { token: TOKEN }), "create-pull", {
      owner: "acme",
      repo: "app",
      head: "reuse",
      base: "main",
      title: "Fix",
      idempotencyKey: "fix-2",
    });
    expect(github(result)).toMatchObject({ outcome: "reconciled", pull: { number: 151 } });
    expect(server.requests.filter((q) => q.method === "GET")).toHaveLength(2);
    expect(server.requests.filter((q) => q.method === "POST")).toHaveLength(0);
  });

  it("reports a definite 422 with GitHub's reason instead of an unknown outcome", async () => {
    const server = await fake();
    const result = await run(runner(server, { token: TOKEN }), "create-pull", {
      owner: "acme",
      repo: "app",
      head: "empty",
      base: "main",
      title: "Nothing",
      idempotencyKey: "fix-3",
    });
    expect(result.status).toBe("failed");
    expect(result.summary).toBe(
      "GitHub POST /repos/acme/app/pulls returned 422: Validation Failed (No commits between main and empty)",
    );
  });
});

describe("graphloom.github reviews", () => {
  const pulls = [
    { number: 20, title: "Add greeting", state: "open" as const, head: "octo:greet", base: "main", body: "", author: "octo" },
    { number: 21, title: "Ours", state: "open" as const, head: "acme:ours", base: "main", body: "", author: FAKE_VIEWER },
  ];
  const review = {
    owner: "acme",
    repo: "app",
    number: 20,
    event: "REQUEST_CHANGES",
    body: "Please handle the empty-name case.",
    comments: [{ path: "src/greet.ts", line: 12, body: "Guard against an empty name here." }],
    idempotencyKey: "review-20",
  };

  it("requests changes with inline comments once, and reconciles the retry", async () => {
    const server = await fake({ pulls });
    const r = runner(server, { token: TOKEN });

    const first = await run(r, "create-pull-review", review);
    expect(first.status, first.summary).toBe("ok");
    expect(github(first)).toMatchObject({
      operation: "create-pull-review",
      outcome: "created",
      review: { state: "CHANGES_REQUESTED" },
      target: { owner: "acme", repo: "app", number: 20, event: "REQUEST_CHANGES" },
    });
    const posted = server.reviews.get(20)!;
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toContain("<!-- graphloom-op: run-1/review-20 -->");
    expect(posted[0]!.comments).toEqual([{ path: "src/greet.ts", line: 12, side: "RIGHT", body: "Guard against an empty name here." }]);

    const again = await run(r, "create-pull-review", review);
    expect(github(again)).toMatchObject({ outcome: "reconciled" });
    expect(server.reviews.get(20)).toHaveLength(1);
  });

  it("confirms an interrupted review POST by its marker", async () => {
    const server = await fake({ pulls });
    server.dropAfterNextWrite();
    const result = await run(runner(server, { token: TOKEN }), "create-pull-review", review);
    expect(result.status, result.summary).toBe("ok");
    expect(github(result)).toMatchObject({ outcome: "reconciled" });
    expect(server.reviews.get(20)).toHaveLength(1);
  });

  it("reports GitHub's reason when it refuses the review", async () => {
    const server = await fake({ pulls });
    const result = await run(runner(server, { token: TOKEN }), "create-pull-review", {
      ...review,
      number: 21,
    });
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/422: Unprocessable Entity \(Can not request changes on your own pull request\)/);
    expect(server.reviews.get(21)).toBeUndefined();
  });

  it("rejects reviews without a body or with malformed inline comments", async () => {
    const server = await fake({ pulls });
    const r = runner(server, { token: TOKEN });
    const noBody = await run(r, "create-pull-review", { ...review, body: " " });
    const badLine = await run(r, "create-pull-review", { ...review, comments: [{ path: "a.ts", line: 0, body: "x" }] });
    const badEvent = await run(r, "create-pull-review", { ...review, event: "DISMISS" });
    for (const result of [noBody, badLine, badEvent]) {
      expect(result.summary).toMatch(/input failed schema validation/);
    }
    expect(server.requests).toHaveLength(0);
  });
});

describe("graphloom.github labels and edits", () => {
  const seed = () => ({
    issues: [{ number: 5, title: "Crash on start", state: "open" as const, labels: ["bug"], body: "It crashes." }],
    pulls: [{ number: 30, title: "wip", state: "open" as const, head: "acme:fix", base: "main", body: "draft notes" }],
    labels: ["bug", "needs-fix", "p1"],
    milestones: [
      { number: 1, title: "v0.1", state: "open" as const },
      { number: 2, title: "v0.2", state: "closed" as const },
    ],
  });

  it("lists labels and milestones for the supervisor to choose from", async () => {
    const server = await fake(seed());
    const r = runner(server);
    const labels = await run(r, "list-labels", { owner: "acme", repo: "app" });
    expect((github(labels).items as { name: string }[]).map((l) => l.name)).toEqual(["bug", "needs-fix", "p1"]);
    const open = await run(r, "list-milestones", { owner: "acme", repo: "app" });
    expect(github(open).items).toEqual([expect.objectContaining({ number: 1, title: "v0.1", state: "open" })]);
    const all = await run(r, "list-milestones", { owner: "acme", repo: "app", state: "all" });
    expect(github(all).items).toHaveLength(2);
  });

  it("adds only missing labels to issues and pull requests, and treats present labels as done", async () => {
    const server = await fake(seed());
    const r = runner(server, { token: TOKEN });

    const issue = await run(r, "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["bug", "p1"], idempotencyKey: "label-5" });
    expect(issue.status, issue.summary).toBe("ok");
    expect(github(issue)).toMatchObject({ outcome: "updated", added: ["p1"], labels: ["bug", "p1"] });
    expect(server.issues[0]!.labels).toEqual(["bug", "p1"]);

    const pull = await run(r, "add-labels", { owner: "acme", repo: "app", number: 30, labels: ["needs-fix"], idempotencyKey: "label-30" });
    expect(github(pull)).toMatchObject({ outcome: "updated", added: ["needs-fix"] });
    expect(server.pulls[0]!.labels).toEqual(["needs-fix"]);

    const posts = server.requests.filter((q) => q.method === "POST").length;
    const again = await run(r, "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["p1"], idempotencyKey: "label-5" });
    expect(github(again)).toMatchObject({ outcome: "reconciled", added: [] });
    expect(server.requests.filter((q) => q.method === "POST")).toHaveLength(posts);
  });

  it("declares a failure definite (effects none) only when nothing was written: a read's, a refused write's, a write before writing", async () => {
    const server = await fake(seed());
    const r = runner(server, { token: TOKEN });
    const effects = (o: Output) => (o as Output & { effects?: string }).effects;

    // A refused POST (422, 403): GitHub applied nothing.
    server.refuseNext("POST", "/repos/acme/app/issues/5/labels", 422, "Validation Failed");
    const refused = await run(r, "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["p1"], idempotencyKey: "l-1" });
    expect(refused).toMatchObject({ status: "failed", effects: "none" });
    expect(refused.summary).toContain("Validation Failed");
    expect(server.issues[0]!.labels).toEqual(["bug"]);
    server.refuseNext("PATCH", "/repos/acme/app/issues/5", 403, "Resource not accessible by integration");
    const forbidden = await run(r, "update-issue", { owner: "acme", repo: "app", number: 5, milestone: 1, idempotencyKey: "m-1" });
    expect(forbidden).toMatchObject({ status: "failed", effects: "none" });
    // Failing before the write (the read of the issue), or refusing an unknown label: nothing written.
    server.refuseNext("GET", "/repos/acme/app/issues/5", 404, "Not Found");
    expect(await run(r, "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["p1"], idempotencyKey: "l-2" })).toMatchObject({ status: "failed", effects: "none" });
    expect(await run(r, "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["bgu"], idempotencyKey: "l-3" })).toMatchObject({ status: "failed", effects: "none" });
    // A read's failure, even a 5xx: a read changes nothing.
    server.refuseNext("GET", "/repos/acme/app/labels", 502, "Bad Gateway");
    expect(await run(r, "list-labels", { owner: "acme", repo: "app" })).toMatchObject({ status: "failed", effects: "none" });

    // An unknown outcome is never definite: a 5xx on the write, which the re-read does not settle.
    server.refuseNext("POST", "/repos/acme/app/issues/5/labels", 502, "Bad Gateway");
    const unknown = await run(r, "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["p1"], idempotencyKey: "l-4" });
    expect(unknown.status).toBe("failed");
    expect(unknown.summary).toMatch(/label outcome unknown/);
    expect(effects(unknown)).toBeUndefined();
    server.refuseNext("PATCH", "/repos/acme/app/issues/5", 500, "Server Error");
    const edit = await run(r, "update-issue", { owner: "acme", repo: "app", number: 5, milestone: 1, idempotencyKey: "m-2" });
    expect(edit.summary).toMatch(/edit outcome unknown/);
    expect(effects(edit)).toBeUndefined();
    // Nor is a failure after a write: a label createMissing created before the POST was refused.
    server.refuseNext("POST", "/repos/acme/app/issues/5/labels", 422, "Validation Failed");
    const partial = await run(r, "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["triaged"], createMissing: true, idempotencyKey: "l-5" });
    expect(partial.status).toBe("failed");
    expect(server.labels).toContain("triaged");
    expect(effects(partial)).toBeUndefined();
    // Nor a write GitHub applied whose answer could not be read (a 200 with a body that is not JSON).
    server.garbleNext("POST", "/repos/acme/app/issues/5/labels");
    const garbledLabels = await run(r, "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["p1"], idempotencyKey: "l-7" });
    expect(garbledLabels.status).toBe("failed");
    expect(server.issues[0]!.labels).toContain("p1");
    expect(effects(garbledLabels)).toBeUndefined();
    server.garbleNext("PATCH", "/repos/acme/app/issues/5");
    const garbledEdit = await run(r, "update-issue", { owner: "acme", repo: "app", number: 5, title: "Renamed", idempotencyKey: "m-3" });
    expect(garbledEdit.status).toBe("failed");
    expect(server.issues[0]!.title).toBe("Renamed");
    expect(effects(garbledEdit)).toBeUndefined();
    // Nor a missing write credential: not the job's own result.
    const noToken = await run(runner(server), "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["p1"], idempotencyKey: "l-6" });
    expect(noToken.status).toBe("failed");
    expect(effects(noToken)).toBeUndefined();
  });

  it("removes only labels that are present, from issues and pull requests", async () => {
    const server = await fake(seed());
    server.issues[0]!.labels = ["bug", "needs-fix", "p1"];
    server.pulls[0]!.labels = ["needs-fix"];
    const r = runner(server, { token: TOKEN });

    const issue = await run(r, "remove-labels", {
      owner: "acme",
      repo: "app",
      number: 5,
      labels: ["Needs-Fix", "p1", "wontfix"],
      idempotencyKey: "unlabel-5",
    });
    expect(issue.status, issue.summary).toBe("ok");
    expect(github(issue)).toMatchObject({
      operation: "remove-labels",
      outcome: "updated",
      removed: ["needs-fix", "p1"],
      labels: ["bug"],
    });
    expect(server.issues[0]!.labels).toEqual(["bug"]);

    const pull = await run(r, "remove-labels", { owner: "acme", repo: "app", number: 30, labels: ["needs-fix"], idempotencyKey: "unlabel-30" });
    expect(github(pull)).toMatchObject({ outcome: "updated", removed: ["needs-fix"], labels: [] });

    const deletes = server.requests.filter((q) => q.method === "DELETE").length;
    const again = await run(r, "remove-labels", { owner: "acme", repo: "app", number: 5, labels: ["p1"], idempotencyKey: "unlabel-5" });
    expect(github(again)).toMatchObject({ outcome: "reconciled", removed: [] });
    expect(server.requests.filter((q) => q.method === "DELETE")).toHaveLength(deletes);
  });

  it("finishes a label removal interrupted by an executor crash", async () => {
    const server = await fake(seed());
    server.issues[0]!.labels = ["bug", "needs-fix", "p1"];
    server.hangAfterNextWrite();
    const unlabel = { owner: "acme", repo: "app", number: 5, labels: ["needs-fix", "p1"], idempotencyKey: "unlabel-5" };
    const crashed = await run(runner(server, { token: TOKEN, abortAfterMs: 500 }), "remove-labels", unlabel);
    expect(crashed.summary).toMatch(/label removal outcome unknown/);
    expect(server.issues[0]!.labels).toEqual(["bug", "p1"]);

    const retried = await run(runner(server, { token: TOKEN }), "remove-labels", unlabel);
    expect(github(retried)).toMatchObject({ outcome: "updated", removed: ["p1"], labels: ["bug"] });
    expect(server.requests.filter((q) => q.method === "DELETE")).toHaveLength(2);
  });

  it("treats removing an absent milestone as done", async () => {
    const server = await fake(seed());
    const result = await run(runner(server, { token: TOKEN }), "update-issue", {
      owner: "acme",
      repo: "app",
      number: 5,
      milestone: null,
      idempotencyKey: "clear-5",
    });
    expect(github(result)).toMatchObject({ outcome: "reconciled", changed: [] });
    expect(server.requests.filter((q) => q.method === "PATCH")).toHaveLength(0);
  });

  it("refuses unknown labels unless creation is requested", async () => {
    const server = await fake(seed());
    const r = runner(server, { token: TOKEN });
    const typo = await run(r, "add-labels", { owner: "acme", repo: "app", number: 5, labels: ["bgu"], idempotencyKey: "l" });
    expect(typo.status).toBe("failed");
    expect(typo.summary).toBe('label "bgu" does not exist in acme/app; set createMissing to create it');
    expect(server.labels).not.toContain("bgu");

    const created = await run(r, "add-labels", {
      owner: "acme",
      repo: "app",
      number: 5,
      labels: ["triaged"],
      createMissing: true,
      idempotencyKey: "l",
    });
    expect(created.status, created.summary).toBe("ok");
    expect(github(created)).toMatchObject({ added: ["triaged"], createdLabels: ["triaged"] });
    expect(server.requests.filter((q) => q.method === "POST").map((q) => q.path)).toEqual([
      "/repos/acme/app/labels",
      "/repos/acme/app/issues/5/labels",
    ]);
    expect(server.issues[0]!.labels).toContain("triaged");
  });

  it("edits title, body, and milestone on issues and pull requests, recording prior values", async () => {
    const server = await fake(seed());
    const r = runner(server, { token: TOKEN });

    const issue = await run(r, "update-issue", {
      owner: "acme",
      repo: "app",
      number: 5,
      title: "Crash on start with empty config",
      body: "Steps: run with an empty config.",
      milestone: 1,
      idempotencyKey: "edit-5",
    });
    expect(issue.status, issue.summary).toBe("ok");
    expect(github(issue)).toMatchObject({
      outcome: "updated",
      changed: ["title", "body", "milestone"],
      previous: { title: "Crash on start", body: "It crashes.", milestone: null },
      item: { title: "Crash on start with empty config", milestone: { number: 1, title: "v0.1" } },
    });
    expect(server.issues[0]).toMatchObject({ title: "Crash on start with empty config", milestone: 1 });

    const pull = await run(r, "update-issue", {
      owner: "acme",
      repo: "app",
      number: 30,
      title: "Fix startup crash",
      body: "Fixes #5.",
      milestone: 1,
      idempotencyKey: "edit-30",
    });
    expect(github(pull)).toMatchObject({ outcome: "updated", changed: ["title", "body", "milestone"] });
    expect(server.pulls[0]).toMatchObject({ title: "Fix startup crash", body: "Fixes #5.", milestone: 1 });

    const cleared = await run(r, "update-issue", { owner: "acme", repo: "app", number: 30, milestone: null, idempotencyKey: "clear-30" });
    expect(github(cleared)).toMatchObject({ outcome: "updated", changed: ["milestone"], previous: { milestone: 1 } });
    expect(server.pulls[0]!.milestone).toBeNull();

    // expectedMilestone: fill in a missing milestone, never replace one somebody set meanwhile.
    const filled = await run(r, "update-issue", { owner: "acme", repo: "app", number: 30, milestone: 1, expectedMilestone: null, idempotencyKey: "fill-30" });
    expect(github(filled)).toMatchObject({ outcome: "updated", changed: ["milestone"] });
    const kept = await run(r, "update-issue", { owner: "acme", repo: "app", number: 30, milestone: 2, expectedMilestone: null, idempotencyKey: "fill-30b" });
    expect(kept.status, kept.summary).toBe("ok");
    expect(github(kept)).toMatchObject({ outcome: "skipped", changed: [], skipped: ["milestone"] });
    expect(server.pulls[0]!.milestone).toBe(1);
  });

  it("treats an already-applied edit as done, even after the executor died mid-PATCH", async () => {
    const server = await fake(seed());
    server.hangAfterNextWrite();
    const edit = { owner: "acme", repo: "app", number: 5, title: "Renamed", idempotencyKey: "edit-5" };
    const crashed = await run(runner(server, { token: TOKEN, abortAfterMs: 500 }), "update-issue", edit);
    expect(crashed.summary).toMatch(/edit outcome unknown/);
    expect(server.issues[0]!.title).toBe("Renamed");

    const retried = await run(runner(server, { token: TOKEN }), "update-issue", edit);
    expect(github(retried)).toMatchObject({ outcome: "reconciled", changed: [] });
    expect(server.requests.filter((q) => q.method === "PATCH")).toHaveLength(1);
  });

  it("refuses to overwrite an edit made after the supervisor read the issue", async () => {
    const server = await fake(seed());
    const r = runner(server, { token: TOKEN });
    const read = await run(r, "get-issue", { owner: "acme", repo: "app", number: 5 });
    const seenAt = (github(read).item as { updatedAt: string }).updatedAt;
    server.issues[0]!.body = "Edited by a human.";
    server.issues[0]!.updatedAt = "2026-09-10T00:00:00Z";

    const result = await run(r, "update-issue", {
      owner: "acme",
      repo: "app",
      number: 5,
      body: "Supervisor rewrite.",
      expectedUpdatedAt: seenAt,
      idempotencyKey: "edit-5",
    });
    expect(result.status).toBe("conflict");
    expect(result.summary).toBe(
      `#5 changed at 2026-09-10T00:00:00Z after the expected ${seenAt}; re-read it before editing`,
    );
    expect(server.issues[0]!.body).toBe("Edited by a human.");
    expect(server.requests.filter((q) => q.method === "PATCH")).toHaveLength(0);
  });

  it("surfaces an unknown milestone as GitHub's validation failure", async () => {
    const server = await fake(seed());
    const result = await run(runner(server, { token: TOKEN }), "update-issue", {
      owner: "acme",
      repo: "app",
      number: 5,
      milestone: 99,
      idempotencyKey: "edit-5",
    });
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/422: Validation Failed \(milestone invalid\)/);
  });

  it("requires at least one field to change", async () => {
    const server = await fake(seed());
    const result = await run(runner(server, { token: TOKEN }), "update-issue", {
      owner: "acme",
      repo: "app",
      number: 5,
      idempotencyKey: "edit-5",
    });
    expect(result.summary).toMatch(/input failed schema validation/);
    expect(server.requests).toHaveLength(0);
  });
});
describe("read executors declare their input shape", () => {
  const reads = executors.filter((e) => e.effect === "read") as ExecutorDefinition[];

  it("declares a shape, with an example its predicate accepts, for every read", () => {
    expect(reads).toHaveLength(31);
    for (const def of reads) {
      expect(def.inputShape?.schema, def.id).toBeDefined();
      expect(def.inputSchema!(def.inputShape!.example), def.id).toBe(true);
      expect(def.inputProblem!(def.inputShape!.example), def.id).toBeUndefined();
    }
  });

  it("names the failing field of a refused input", () => {
    const get = reads.find((e) => e.id === "graphloom.github/get-issue")!;
    expect(get.inputProblem!({ owner: "o", repo: "r", number: "7" })).toBe("number: must be an integer");
    expect(get.inputProblem!({ owner: "o" })).toBe("repo: required");
    const list = reads.find((e) => e.id === "graphloom.github/list-issues")!;
    expect(list.inputProblem!({ owner: "o", repo: "r", state: "merged" })).toBe('state: must be one of "open", "closed", "all"');
    expect(list.inputProblem!({ owner: "o", repo: "r", labels: ["a", 1] })).toBe("labels[1]: must be a string");
  });
});
