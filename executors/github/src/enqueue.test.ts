// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutorDefinition } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";
import { executors as mainExecutors } from "./executors.js";
import { executors } from "./merge.js";
import { GITHUB_EXECUTOR_IDS, GITHUB_MERGE_CREDENTIAL, GITHUB_MERGE_EXECUTOR_IDS } from "./package.js";
import { startFakeGitHub, type FakeGitHub, type FakePull, type FakeQueueEvent } from "./testing/fake-github.js";

const TOKEN = "ghp_merge_secret_token_value";
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

interface Output {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: string; payload: { github: Record<string, unknown> } }[];
  retryAfterMs?: number;
  effects?: string;
}

/** #7 at HEAD, its checks passed, on a `main` with a merge queue; #8 beside it. */
async function fake(pull: Partial<FakePull> = {}, mergeQueues: string[] = ["main"]): Promise<FakeGitHub> {
  const base = { state: "open", base: "main", body: "", checkSuites: [{ status: "completed", conclusion: "success" }] } as const;
  const server = await startFakeGitHub({
    mergeQueues,
    pulls: [
      { ...base, checkSuites: [...base.checkSuites], number: 7, title: "x", head: "bob:fix", headSha: HEAD, ...pull },
      { ...base, checkSuites: [...base.checkSuites], number: 8, title: "y", head: "eve:fix", headSha: OTHER },
    ],
  });
  cleanups.push(() => server.close());
  return server;
}

const enqueue = executors.find((e) => e.id === "graphloom.github/enqueue-pull-request") as ExecutorDefinition;
const history = mainExecutors.find((e) => e.id === "graphloom.github/list-queue-history") as ExecutorDefinition;

async function run(server: FakeGitHub, input: Record<string, unknown> = {}, token: string | null = TOKEN): Promise<Output> {
  const full = { owner: "acme", repo: "demo", number: 7, expectedHead: HEAD, lastAddition: null, idempotencyKey: "enqueue-7", ...input };
  if (!enqueue.inputSchema!(full)) return { status: "failed", summary: `input failed schema validation: ${enqueue.inputProblem?.(full)}` };
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await enqueue.execute(full, {
    runId: "run-1",
    operationId: "op-1",
    generation: 1,
    worktreePath: os.tmpdir(),
    artifactDir: os.tmpdir(),
    credentials: { get: async (name) => (name === GITHUB_MERGE_CREDENTIAL && token !== null ? token : undefined) },
  })) as Output;
}

async function read(server: FakeGitHub, input: Record<string, unknown>): Promise<Output> {
  const full = { owner: "acme", repo: "demo", ...input };
  if (!history.inputSchema!(full)) return { status: "failed", summary: `input failed schema validation: ${history.inputProblem?.(full)}` };
  process.env[GITHUB_API_URL_ENV] = server.baseUrl;
  return (await history.execute(full, { runId: "run-1", operationId: "op-1", generation: 1, worktreePath: os.tmpdir(), artifactDir: os.tmpdir(), credentials: { get: async () => undefined } })) as Output;
}

const github = (o: Output): Record<string, any> => o.evidence?.[0]?.payload.github ?? {};
const newest = (server: FakeGitHub, number = 7): string => server.queueEvents.get(number)!.filter((e) => e.event === "added").at(-1)!.id;

/** Runs `act` just before the fake answers its n-th GraphQL request (1 is the executor's first read, 2 its mutation). */
function atRequest(server: FakeGitHub, n: number, act: () => void): void {
  let seen = 0;
  server.onRequest = (r) => {
    if (r.path === "/graphql" && ++seen === n) act();
  };
}

describe("enqueue-pull-request", () => {
  it("is served by the merge package alone, as a write", () => {
    expect(GITHUB_MERGE_EXECUTOR_IDS).toEqual(executors.map((e) => e.id));
    expect(GITHUB_EXECUTOR_IDS).not.toContain("graphloom.github/enqueue-pull-request");
    expect(enqueue.effect).toBe("write");
  });

  it("adds the pull request at the judged head and returns its place, writing nothing else", async () => {
    const server = await fake();
    server.queueAdd(8, "eve");
    const r = await run(server);
    expect(r.status).toBe("ok");
    expect(github(r)).toMatchObject({ outcome: "enqueued", expectedHead: HEAD, base: "main", entry: { state: "awaiting_checks", position: 2, enqueuer: "graphloom-bot" } });
    expect(server.enqueues).toEqual([{ number: 7, head: HEAD, enqueuer: "graphloom-bot" }]);
    expect(server.merges).toEqual([]);
    expect(server.requests.every((q) => q.path === "/graphql")).toBe(true);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it("already queued at that head, whoever added it, or already merged, is reconciled", async () => {
    const queued = await fake();
    queued.queueAdd(7, "maintainer");
    expect(github(await run(queued))).toMatchObject({ outcome: "reconciled", merged: false, entry: { position: 1, enqueuer: "maintainer", atHead: true } });
    const merged = await fake({ merged: true, state: "closed" });
    expect(github(await run(merged))).toMatchObject({ outcome: "reconciled", merged: true });
    expect([...queued.enqueues, ...merged.enqueues]).toEqual([]);
  });

  it("a moved, closed or draft pull request, or a base with no queue, is settled with nothing written", async () => {
    for (const [pull, queues, outcome] of [
      [{ headSha: OTHER }, ["main"], "superseded"],
      [{ state: "closed" }, ["main"], "refused"],
      [{ draft: true }, ["main"], "refused"],
      [{}, [], "no-queue"],
      [{}, ["release"], "no-queue"],
    ] as [Partial<FakePull>, string[], string][]) {
      const server = await fake(pull, queues);
      const r = await run(server);
      expect(r.status).toBe("ok");
      expect(github(r)).toMatchObject({ outcome });
      expect(server.enqueues).toEqual([]);
      expect(server.merges).toEqual([]);
    }
    expect(github(await run(await fake(), { number: 99 }))).toMatchObject({ outcome: "refused" });
  });

  it("an entry added before the head was pushed is not taken for this head's: a push leaves the old one in the queue", async () => {
    const server = await fake({ headSha: OTHER });
    server.queueAdd(7, "maintainer");
    server.pushHead(7, HEAD);
    const r = await run(server, { lastAddition: newest(server) });
    expect(github(r)).toMatchObject({ outcome: "stale-entry", entry: { atHead: false } });
    expect(r.summary).toContain("GitHub merges the head that was queued");
    expect(server.enqueues).toEqual([]);
  });

  it("an addition the caller did not judge stops the write: a removal since is judged first", async () => {
    const server = await fake();
    server.queueAdd(7);
    server.queueRemove(7, "failed_checks");
    expect(github(await run(server, { lastAddition: null }))).toMatchObject({ outcome: "superseded", newestAddition: newest(server) });
    expect(server.enqueues).toEqual([]);
    // Judged with it, the pull request is added again.
    expect(github(await run(server, { lastAddition: newest(server) }))).toMatchObject({ outcome: "enqueued" });
  });

  it("GitHub's refusals are settled: a missing permission is named, unmet requirements say why, a head moved at the write is superseded", async () => {
    const forbidden = await run(await fake({ enqueueResult: "forbidden" }));
    expect(forbidden.status).toBe("ok");
    expect(github(forbidden)).toMatchObject({ outcome: "refused", permission: true });
    expect(forbidden.summary).toContain("github.mergeTokenEnv");
    const unmet = await run(await fake({ enqueueResult: "unprocessable" }));
    expect(github(unmet)).toMatchObject({ outcome: "refused" });
    expect(github(unmet)).not.toHaveProperty("permission");
    expect(github(unmet).error).toContain("does not meet the requirements");
    expect(github(await run(await fake({ enqueueResult: "moved" })))).toMatchObject({ outcome: "superseded" });
    const http = await fake();
    atRequest(http, 2, () => http.refuseNext("POST", "/graphql", 403, "Resource protected by organization SAML enforcement"));
    expect(github(await run(http))).toMatchObject({ outcome: "refused", permission: true });
  });

  it("somebody queueing it between the read and the write is reconciled", async () => {
    const server = await fake();
    atRequest(server, 2, () => server.queueAdd(7, "maintainer"));
    expect(github(await run(server))).toMatchObject({ outcome: "reconciled", entry: { enqueuer: "maintainer" } });
    expect(server.enqueues).toEqual([]);
  });

  it("a rate limit keeps its retry time and is known to have written nothing", async () => {
    for (const n of [1, 2]) {
      const server = await fake();
      atRequest(server, n, () => server.rateLimitNext(1, 90));
      const r = await run(server);
      expect(r).toMatchObject({ status: "failed", effects: "none" });
      expect(github(r)).toMatchObject({ outcome: "rate-limited" });
      expect(r.retryAfterMs).toBeGreaterThan(0);
      expect(server.enqueues).toEqual([]);
    }
  });

  it("an interrupted write that went through is read back as enqueued, never added twice", async () => {
    const server = await fake();
    server.dropAfterNextWrite();
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "enqueued", entry: { position: 1 } });
    expect(server.enqueues).toHaveLength(1);
  });

  it("an interrupted write that went through, whose entry the queue already removed, is not repeated", async () => {
    const server = await fake();
    server.dropAfterNextWrite();
    atRequest(server, 3, () => server.queueRemove(7, "merge_conflict"));
    const r = await run(server);
    expect(github(r)).toMatchObject({ outcome: "enqueued", entry: null });
    expect(r.summary).toContain("removed it again");
    expect(server.enqueues).toHaveLength(1);
  });

  it("an interrupted write that went through is still reported when the pull request was closed or pushed to right after", async () => {
    const closed = await fake();
    closed.dropAfterNextWrite();
    atRequest(closed, 3, () => { closed.queueRemove(7, "manual"); closed.pulls.find((p) => p.number === 7)!.state = "closed"; });
    const r = await run(closed);
    expect(github(r)).toMatchObject({ outcome: "enqueued" });
    expect(r.summary).toContain("closed now");
    expect(r.summary).not.toContain("nothing was written");
    const pushed = await fake();
    pushed.dropAfterNextWrite();
    atRequest(pushed, 3, () => pushed.pushHead(7, OTHER));
    const moved = await run(pushed);
    expect(github(moved)).toMatchObject({ outcome: "enqueued", entry: { atHead: false } });
    expect(moved.summary).toContain(`it is at ${OTHER.slice(0, 12)} now`);
    expect([...closed.enqueues, ...pushed.enqueues]).toHaveLength(2);
    // One that did not go through, on a pull request that moved meanwhile, is not claimed.
    const not = await fake();
    atRequest(not, 2, () => { not.refuseNext("POST", "/graphql", 502); not.pushHead(7, OTHER); });
    expect(github(await run(not))).toMatchObject({ outcome: "superseded" });
    expect(not.enqueues).toEqual([]);
  });

  it("a failed write that did not go through is tried once more, then left as ambiguous", async () => {
    const once = await fake();
    atRequest(once, 2, () => once.refuseNext("POST", "/graphql", 502));
    expect(github(await run(once))).toMatchObject({ outcome: "enqueued" });
    expect(once.enqueues).toHaveLength(1);
    // An untyped GraphQL error says as little as a 502; requests 2 and 4 are the two writes, 3 and 5 the reads after them.
    const twice = await fake();
    let seen = 0;
    twice.onRequest = () => { seen += 1; if (seen === 2 || seen === 4) twice.graphqlErrorNext(1); };
    const r = await run(twice);
    expect(r.status).toBe("failed");
    expect(r.effects).toBeUndefined();
    expect(github(r)).toMatchObject({ outcome: "ambiguous" });
    expect(seen).toBe(5);
    expect(twice.enqueues).toEqual([]);
  });

  it("a write whose outcome cannot be read back is ambiguous, not repeated", async () => {
    const server = await fake();
    server.dropAfterNextWrite();
    atRequest(server, 3, () => server.refuseNext("POST", "/graphql", 502));
    expect(github(await run(server))).toMatchObject({ outcome: "ambiguous" });
    expect(server.enqueues).toHaveLength(1);
  });

  it("without the merge credential it fails before reading anything, and refuses input it does not know", async () => {
    const server = await fake();
    const r = await run(server, {}, null);
    expect(r).toMatchObject({ status: "failed", effects: "none" });
    expect(r.summary).toContain("github.mergeTokenEnv");
    expect((await run(server, { jump: true })).summary).toContain("jump is not an input");
    expect((await run(server, { lastAddition: undefined })).summary).toContain("lastAddition: required");
    expect((await run(server, { lastAddition: 3 })).summary).toContain("lastAddition: must be a string or null");
    expect(server.requests).toEqual([]);
  });
});

describe("list-queue-history", () => {
  it("lists a pull request's additions and removals, oldest first, with the reason as GitHub spells it and the queue's commit", async () => {
    // The shape of apache/arrow-rs#12806: three failures at one unchanged head, each time queued again by hand, then a person's removal.
    const server = await fake();
    const group: string[] = [];
    for (const by of ["alamb", "Rich-T-kid", "alamb"]) {
      group.push(server.queueAdd(7, by).groupSha);
      server.queueRemove(7, "failed_checks");
    }
    server.queueAdd(7, "Rich-T-kid");
    server.queueRemove(7, "manual", { by: "Jefffrey" });
    const r = await read(server, { numbers: [7, 8] });
    expect(r.status).toBe("ok");
    const g = github(r);
    expect(g.page).toEqual({ pagesFetched: 1, complete: true });
    expect(g).not.toHaveProperty("queue");
    const [item, other] = g.items;
    expect(item).toMatchObject({ number: 7, state: "open", draft: false, headSha: HEAD, baseRef: "main", mergeQueueEnabled: true, queueEntry: null, headSince: "2026-09-01T00:00:00Z", headSetAt: "2026-09-01T00:00:00Z", complete: true });
    expect(item.events.map((e: FakeQueueEvent) => [e.event, e.actor, e.reason])).toEqual([
      ["added", "alamb", undefined],
      ["removed", "github-merge-queue", "failed_checks"],
      ["added", "Rich-T-kid", undefined],
      ["removed", "github-merge-queue", "failed_checks"],
      ["added", "alamb", undefined],
      ["removed", "github-merge-queue", "failed_checks"],
      ["added", "Rich-T-kid", undefined],
      ["removed", "Jefffrey", "manual"],
    ]);
    expect(item.events.filter((e: FakeQueueEvent) => e.reason === "failed_checks").map((e: FakeQueueEvent) => e.beforeCommit)).toEqual(group);
    expect(item.events.every((e: FakeQueueEvent) => e.id !== "" && Date.parse(e.createdAt) > Date.parse(item.headSince))).toBe(true);
    expect(other).toMatchObject({ number: 8, events: [], queueEntry: null });
    expect(item).not.toHaveProperty("nodeId");
  });

  it("tells the entries of the current head from an older one's by when the head appeared", async () => {
    const server = await fake({ headSha: OTHER });
    server.queueAdd(7, "maintainer");
    server.queueRemove(7, "merge_conflict");
    server.queueAdd(7, "maintainer");
    server.pushHead(7, HEAD);
    const item = async () => github(await read(server, { numbers: [7] })).items[0];
    const stale = await item();
    expect(stale.queueEntry).toMatchObject({ position: 1, atHead: false });
    expect(stale.events.every((e: FakeQueueEvent) => Date.parse(e.createdAt) < Date.parse(stale.headSince))).toBe(true);
    expect(stale.events[1]).toMatchObject({ reason: "merge_conflict", beforeCommit: null });
    server.queueRemove(7, "manual", { by: "maintainer" });
    server.queueAdd(7, "maintainer");
    expect((await item()).queueEntry).toMatchObject({ atHead: true });
    // Pushed away and back: the head was first seen before, and set again now.
    server.queueRemove(7, "manual", { by: "maintainer" });
    server.pushHead(7, "c".repeat(40));
    server.pushHead(7, HEAD);
    const back = await item();
    expect(back.headSince).toBe(stale.headSince);
    expect(Date.parse(back.headSetAt)).toBeGreaterThan(Date.parse(back.headSince));
    // The first head has no push of its own; pushed away and back, the branch had it earlier than its second push says.
    const first = await fake({ checkSuites: [] });
    first.queueAdd(7);
    first.queueRemove(7, "manual", { by: "maintainer" });
    first.pushHead(7, OTHER);
    first.pushHead(7, HEAD);
    const returned = github(await read(first, { numbers: [7] })).items[0];
    expect(returned.headSince).toBeNull();
    expect(returned.headSetAt).not.toBeNull();
    // A commit checked on another branch first (a stacked pull request): when this branch got it is not known.
    const stacked = await fake({ checkSuites: [{ status: "completed", conclusion: "success", branch: "stack-2" }] });
    stacked.queueAdd(7);
    expect(github(await read(stacked, { numbers: [7] })).items[0]).toMatchObject({ headSince: "2026-09-01T00:00:00Z", headSetAt: null, queueEntry: { atHead: null } });
    // No check suite and no force push: GitHub does not say when the head appeared.
    const bare = await fake({ checkSuites: [] });
    bare.queueAdd(7);
    expect(github(await read(bare, { numbers: [7] })).items[0]).toMatchObject({ headSince: null, headSetAt: null, queueEntry: { atHead: null } });
  });

  it("returns the branch's queue in order when asked, and says when it has none", async () => {
    const server = await fake();
    server.queueAdd(8, "eve");
    server.queueAdd(7);
    expect(github(await read(server, { numbers: [7], base: "main" })).queue).toMatchObject({ base: "main", enabled: true, total: 2, complete: true, entries: [{ number: 8, position: 1, enqueuer: "eve" }, { number: 7, position: 2, enqueuer: "graphloom-bot" }] });
    expect(github(await read(server, { numbers: [7], base: "release" })).queue).toEqual({ base: "release", enabled: false, entries: [], total: 0, complete: true });
  });

  it("reads older events within maxPages queries and says when some were left out", async () => {
    const server = await fake();
    server.queueEvents.set(7, Array.from({ length: 250 }, (_, i): FakeQueueEvent => ({ id: `E${i}`, event: i % 2 === 0 ? "added" : "removed", createdAt: new Date(Date.parse("2026-09-02T00:00:00Z") + i * 1000).toISOString(), actor: "m", ...(i % 2 === 0 ? {} : { reason: "failed_checks" }) })));
    const one = github(await read(server, { numbers: [7, 8] }));
    expect(one.items[0]).toMatchObject({ complete: false });
    expect(one.items[1]).toMatchObject({ complete: true });
    expect(one.items[0].events.map((e: FakeQueueEvent) => e.id)).toEqual(Array.from({ length: 100 }, (_, i) => `E${150 + i}`));
    expect(one.page).toEqual({ pagesFetched: 1, complete: false });
    const all = github(await read(server, { numbers: [7, 8], maxPages: 5 }));
    expect(all.items[0].events.map((e: FakeQueueEvent) => e.id)).toEqual(Array.from({ length: 250 }, (_, i) => `E${i}`));
    expect(all.page).toEqual({ pagesFetched: 3, complete: true });
  });

  it("a pull request that does not exist fails the read, and so does input it does not take", async () => {
    const server = await fake();
    expect((await read(server, { numbers: [7, 99] })).status).toBe("failed");
    const requests = server.requests.length;
    for (const input of [{ numbers: [] }, { numbers: [7, 7] }, { numbers: Array.from({ length: 51 }, (_, i) => i + 1) }, { numbers: [7], base: "a..b" }, { numbers: [7], maxPages: 99 }]) expect((await read(server, input)).status).toBe("failed");
    expect(server.requests).toHaveLength(requests);
  });
});

describe("the merge queue in the other reads and writes", () => {
  it("list-pull-states returns the queue and each pull request's entry in its one query, without the queue history's cost", async () => {
    const server = await fake();
    server.queueAdd(8, "eve[bot]");
    const list = mainExecutors.find((e) => e.id === "graphloom.github/list-pull-states") as ExecutorDefinition;
    process.env[GITHUB_API_URL_ENV] = server.baseUrl;
    const r = (await list.execute({ owner: "acme", repo: "demo" }, { runId: "r", operationId: "o", generation: 1, worktreePath: os.tmpdir(), artifactDir: os.tmpdir(), credentials: { get: async () => undefined } })) as Output;
    expect(github(r).items).toMatchObject([
      { number: 7, mergeQueueEnabled: true, queueEntry: null },
      { number: 8, mergeQueueEnabled: true, queueEntry: { state: "awaiting_checks", position: 1, enqueuer: "eve" } },
    ]);
    expect(server.requests).toHaveLength(1);
  });

  it("a direct merge on a base with a queue is GitHub's to refuse", async () => {
    const server = await fake();
    const merge = executors.find((e) => e.id === "graphloom.github/merge-pull-request") as ExecutorDefinition;
    process.env[GITHUB_API_URL_ENV] = server.baseUrl;
    const input = { owner: "acme", repo: "demo", number: 7, expectedHead: HEAD, commitTitle: "x (#7)", commitMessage: "", idempotencyKey: "merge-7" };
    const r = (await merge.execute(input, { runId: "r", operationId: "o", generation: 1, worktreePath: os.tmpdir(), artifactDir: os.tmpdir(), credentials: { get: async () => TOKEN } })) as Output;
    expect(github(r)).toMatchObject({ outcome: "refused", status: 405 });
    expect(server.merges).toEqual([]);
  });
});
