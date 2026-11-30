// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The write executors (hub-archive, hub-purge, docker-remove): each re-verifies at the moment of the write,
 * refuses per item with a reason, never lets one item's refusal stop the rest, and is idempotent on retry.
 * The hub is a stateful fake that mirrors the real routes (testing/fakes.ts `fakeHubModel`); Docker is a
 * script on PATH that keeps containers and logs every call.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkExecutorInput, type ExecutorContext, type ExecutorDefinition } from "@graphloom/sdk";
import { executors } from "./executors.js";
import { HUB_SOCKET_ENV, HUB_STATE_ENV } from "./package.js";
import {
  fakeArchiveEntry, fakeHubModel, fakeSubmission, startFakeHub, writeFakeDocker, writeFakeDockerContainers,
  type FakeContainer, type FakeDocker, type FakeHub, type FakeHubData, type FakeHubModelOptions, type FakeHubReply, type FakeHubRequest,
} from "./testing/fakes.js";

const MAX_PAYLOAD_BYTES = 16 * 1024;
const OWN_RUN = "run-janitor";
const ctx: ExecutorContext = { runId: OWN_RUN, operationId: "op-1", generation: 1, worktreePath: "/nonexistent", artifactDir: "/nonexistent/.artifacts" };

interface Result {
  status: string;
  summary: string;
  evidence?: Array<{ kind: string; payload: { hubMaintenance: Record<string, any> } }>;
}

const id = (op: string) => `graphloom.hub-maintenance/${op}`;

function executor(op: string): ExecutorDefinition {
  const found = (executors as ExecutorDefinition[]).find((e) => e.id === id(op));
  if (found === undefined) throw new Error(`no executor ${op}`);
  return found;
}

async function run(op: string, input: unknown, timeoutMs?: number): Promise<Result> {
  const def = executor(op);
  const refusal = checkExecutorInput(def, input);
  if (refusal !== undefined) throw new Error(refusal);
  return (await def.execute(input, timeoutMs === undefined ? ctx : { ...ctx, timeoutMs })) as Result;
}

function payload(result: Result): Record<string, any> {
  expect(result.status).toBe("ok");
  expect(result.evidence).toHaveLength(1);
  const hubMaintenance = result.evidence![0]!.payload.hubMaintenance;
  expect(Buffer.byteLength(JSON.stringify(result.evidence![0]!.payload))).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
  return hubMaintenance;
}

const outcomes = (out: Record<string, any>): Record<string, string> => Object.fromEntries(out["items"].map((item: any) => [item.id, item.outcome]));
const reasonOf = (out: Record<string, any>, itemId: string): string => out["items"].find((item: any) => item.id === itemId).reason;

const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.stubEnv(HUB_SOCKET_ENV, undefined);
  vi.stubEnv(HUB_STATE_ENV, undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

async function hub(handler: (request: FakeHubRequest) => FakeHubReply): Promise<FakeHub> {
  const fake = await startFakeHub(handler);
  cleanups.push(() => fake.close());
  vi.stubEnv(HUB_SOCKET_ENV, fake.socket);
  return fake;
}

async function modelHub(data: FakeHubData, options?: FakeHubModelOptions, wrap?: (request: FakeHubRequest, next: () => FakeHubReply) => FakeHubReply | undefined): Promise<FakeHub> {
  const model = fakeHubModel(data, options);
  return hub((request) => wrap?.(request, () => model(request)) ?? model(request));
}

async function dockerContainers(containers: FakeContainer[]): Promise<FakeDocker> {
  const fake = await writeFakeDockerContainers(containers);
  cleanups.push(() => fake.close());
  vi.stubEnv("PATH", `${fake.dir}:${process.env.PATH}`);
  return fake;
}

async function docker(body: string): Promise<FakeDocker> {
  const fake = await writeFakeDocker(body);
  cleanups.push(() => fake.close());
  vi.stubEnv("PATH", `${fake.dir}:${process.env.PATH}`);
  return fake;
}

async function calls(fake: FakeDocker): Promise<string[]> {
  return (await readFile(fake.calls, "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
}

const T0 = "2026-11-01T10:00:00.000Z";
const T1 = "2026-11-02T10:00:00.000Z";
const sub = (name: string, state = "succeeded", extra: Record<string, unknown> = {}) => fakeSubmission({ id: name, state, updatedAt: T0, ...extra });
const item = (name: string, state = "succeeded", updatedAt = T0) => ({ id: name, expectState: state, expectUpdatedAt: updatedAt });
const data = (submissions: Record<string, any>[] = [], archive: Record<string, any>[] = []): FakeHubData => ({ submissions, archive });

// ---------------------------------------------------------------------------

describe("package declaration of the write executors", () => {
  it("serves hub-archive, hub-purge and docker-remove as WRITE executors and every other id as read", () => {
    const writes = executors.filter((e) => e.effect === "write").map((e) => e.id).sort();
    expect(writes).toEqual([id("docker-remove"), id("hub-archive"), id("hub-purge")]);
    for (const e of executors.filter((e) => e.effect !== "write")) expect(e.effect).toBe("read");
    for (const e of executors) {
      expect(e.inputShape?.schema["additionalProperties"]).toBe(false);
      expect(e.inputProblem).toBeTypeOf("function");
    }
  });
});

describe("input validation of the write executors", () => {
  const refused = (op: string, input: unknown) => checkExecutorInput(executor(op), input);
  const archiveItems = (n: number) => Array.from({ length: n }, (_, i) => item(`s-${i}`));

  it("hub-archive: 1..50 distinct items with a safe id, a terminal expectState and an ISO UTC expectUpdatedAt", () => {
    expect(refused("hub-archive", { items: archiveItems(1) })).toBeUndefined();
    expect(refused("hub-archive", { items: archiveItems(50) })).toBeUndefined();
    expect(refused("hub-archive", { items: archiveItems(51) })).toMatch(/schema validation/);
    expect(refused("hub-archive", { items: [] })).toMatch(/schema validation/);
    expect(refused("hub-archive", {})).toMatch(/items/);
    for (const bad of [{ ...item("s-1"), expectState: "running" }, { ...item("s-1"), expectState: "queued" }, { ...item("s-1"), expectUpdatedAt: "yesterday" }, { ...item("s-1"), expectUpdatedAt: "2026-02-30T00:00:00Z" }, { ...item("s-1"), id: "a/b" }, { ...item("s-1"), id: "" }, { id: "s-1", expectState: "succeeded" }]) {
      expect(refused("hub-archive", { items: [bad] }), JSON.stringify(bad)).toBeDefined();
    }
    expect(refused("hub-archive", { items: [item("s-1"), item("s-1")] })).toMatch(/distinct/);
    expect(refused("hub-archive", { items: [{ ...item("s-1"), force: true }] })).toMatch(/force/);
    expect(refused("hub-archive", { items: archiveItems(1), extra: 1 })).toMatch(/extra/);
    expect(refused("hub-archive", [])).toMatch(/schema validation/);
  });

  it("hub-purge: 1..20 distinct items; neither an item nor the input may carry force (or dryRun)", () => {
    const one = { id: "s-1", archivedBefore: "2026-11-01T00:00:00Z" };
    expect(refused("hub-purge", { items: [one] })).toBeUndefined();
    expect(refused("hub-purge", { items: Array.from({ length: 20 }, (_, i) => ({ ...one, id: `s-${i}` })) })).toBeUndefined();
    expect(refused("hub-purge", { items: Array.from({ length: 21 }, (_, i) => ({ ...one, id: `s-${i}` })) })).toMatch(/schema validation/);
    expect(refused("hub-purge", { items: [] })).toMatch(/schema validation/);
    expect(refused("hub-purge", { items: [{ ...one, force: true }] })).toMatch(/force/);
    expect(refused("hub-purge", { items: [{ ...one, force: false }] })).toMatch(/force/);
    expect(refused("hub-purge", { items: [one], force: true })).toMatch(/force/);
    expect(refused("hub-purge", { items: [{ ...one, dryRun: true }] })).toMatch(/dryRun/);
    expect(refused("hub-purge", { items: [{ ...one, archivedBefore: "soon" }] })).toBeDefined();
    expect(refused("hub-purge", { items: [{ id: "s-1" }] })).toBeDefined();
    expect(refused("hub-purge", { items: [one, one] })).toMatch(/distinct/);
  });

  it("docker-remove: 1..50 distinct container ids or names, never an option, a path or shell syntax", () => {
    expect(refused("docker-remove", { ids: ["c1"] })).toBeUndefined();
    expect(refused("docker-remove", { ids: ["gl_run-1.a", "0123456789ab"] })).toBeUndefined();
    expect(refused("docker-remove", { ids: Array.from({ length: 50 }, (_, i) => `c${i}`) })).toBeUndefined();
    expect(refused("docker-remove", { ids: Array.from({ length: 51 }, (_, i) => `c${i}`) })).toMatch(/schema validation/);
    expect(refused("docker-remove", { ids: [] })).toMatch(/schema validation/);
    for (const bad of ["", "-f", "--all", "-v", "a b", "a;rm", "$(id)", "`id`", "a|b", "a&b", "a\nb", "../x", "/etc/passwd", "a/b", "x".repeat(129), "*", "a=b", 5, null]) {
      expect(refused("docker-remove", { ids: [bad] }), String(bad)).toMatch(/schema validation/);
    }
    expect(refused("docker-remove", { ids: ["c1", "c1"] })).toMatch(/distinct/);
    expect(refused("docker-remove", { ids: ["c1"], force: true })).toMatch(/force/);
  });

  it("refuses a malformed input that reached execute anyway, as a failed result", async () => {
    for (const op of ["hub-archive", "hub-purge", "docker-remove"]) {
      const result = (await executor(op).execute({ items: "x", ids: 3, force: true }, ctx)) as Result;
      expect(result.status, op).toBe("failed");
    }
  });
});

// ---------------------------------------------------------------------------

describe("hub-archive", () => {
  it("re-reads each submission from the hub's detail route, then archives it with POST /archive and an empty body", async () => {
    const model = data([sub("s-1"), sub("s-2", "failed"), sub("s-3", "canceled")]);
    const fake = await modelHub(model);
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2", "failed"), item("s-3", "canceled")] }));
    expect(outcomes(out)).toEqual({ "s-1": "archived", "s-2": "archived", "s-3": "archived" });
    expect(out["counts"]).toEqual({ archived: 3, already: 0, refused: 0, timedOut: 0, failed: 0, notAttempted: 0 });
    expect(out["operation"]).toBe("hub-archive");
    expect(out["hub"]).toEqual({ reachable: true });
    expect(fake.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /v1/submissions/s-1", "POST /v1/submissions/s-1/archive",
      "GET /v1/submissions/s-2", "POST /v1/submissions/s-2/archive",
      "GET /v1/submissions/s-3", "POST /v1/submissions/s-3/archive",
    ]);
    for (const request of fake.requests.filter((r) => r.method === "POST")) expect(request.body).toEqual({});
    expect(model.submissions).toEqual([]);
    expect(model.archive.map((e) => e.id)).toEqual(["s-1", "s-2", "s-3"]);
  });

  it("accepts expectUpdatedAt as the same instant in another notation", async () => {
    await modelHub(data([sub("s-1")]));
    const out = payload(await run("hub-archive", { items: [item("s-1", "succeeded", "2026-11-01T10:00:00Z")] }));
    expect(outcomes(out)).toEqual({ "s-1": "archived" });
  });

  it("refuses a submission that changed since the plan (updatedAt differs: it was resumed) and does NOT archive it", async () => {
    const model = data([sub("s-1", "succeeded", { updatedAt: T1 })]);
    const fake = await modelHub(model);
    const out = payload(await run("hub-archive", { items: [item("s-1", "succeeded", T0)] }));
    expect(outcomes(out)).toEqual({ "s-1": "refused" });
    expect(reasonOf(out, "s-1")).toMatch(/changed since the plan/);
    expect(fake.requests.map((r) => r.method)).toEqual(["GET"]);
    expect(model.submissions).toHaveLength(1);
    expect(model.archive).toEqual([]);
  });

  it("refuses a resumed submission (no longer terminal), a state other than expectState, and a live launch", async () => {
    const model = data([sub("s-run", "running"), sub("s-wait", "waiting"), sub("s-other", "failed"), sub("s-launch", "succeeded", { launch: { id: "l-1" } })]);
    const fake = await modelHub(model);
    const out = payload(await run("hub-archive", { items: [item("s-run"), item("s-wait", "failed"), item("s-other", "succeeded"), item("s-launch")] }));
    expect(outcomes(out)).toEqual({ "s-run": "refused", "s-wait": "refused", "s-other": "refused", "s-launch": "refused" });
    expect(reasonOf(out, "s-run")).toMatch(/not terminal/);
    expect(reasonOf(out, "s-wait")).toMatch(/not terminal/);
    expect(reasonOf(out, "s-other")).toMatch(/expected succeeded/);
    expect(reasonOf(out, "s-launch")).toMatch(/launch.*not drained/);
    expect(fake.requests.every((r) => r.method === "GET")).toBe(true);
    expect(model.archive).toEqual([]);
  });

  it("refuses an unknown id", async () => {
    const fake = await modelHub(data());
    const out = payload(await run("hub-archive", { items: [item("s-ghost")] }));
    expect(outcomes(out)).toEqual({ "s-ghost": "refused" });
    expect(reasonOf(out, "s-ghost")).toMatch(/not found|unknown/);
    // Nothing was archived: the only write attempted answered 404.
    expect(fake.requests.filter((r) => r.method === "POST").every((r) => r.url === "/v1/submissions/s-ghost/archive")).toBe(true);
  });

  it("refuses to archive the run it is itself running in (ctx.runId is the janitor's own run id)", async () => {
    const model = data([sub("s-own", "succeeded", { runId: OWN_RUN }), sub("s-1")]);
    const fake = await modelHub(model);
    const out = payload(await run("hub-archive", { items: [item("s-own"), item("s-1")] }));
    expect(outcomes(out)).toEqual({ "s-own": "refused", "s-1": "archived" });
    expect(reasonOf(out, "s-own")).toMatch(/own run/);
    expect(fake.requests.some((r) => r.url === "/v1/submissions/s-own/archive")).toBe(false);
  });

  it("refuses a run id given where a submission id is expected (the hub resolves both)", async () => {
    const model = data([sub("s-1")]);
    const fake = await modelHub(model);
    const out = payload(await run("hub-archive", { items: [item("run-s-1")] }));
    expect(outcomes(out)).toEqual({ "run-s-1": "refused" });
    expect(reasonOf(out, "run-s-1")).toMatch(/submission id/);
    expect(fake.requests.every((r) => r.method === "GET")).toBe(true);
    expect(model.archive).toEqual([]);
  });

  it("a retry archives once: the second call finds it archived and reports `already`", async () => {
    const model = data([sub("s-1")]);
    await modelHub(model);
    const first = payload(await run("hub-archive", { items: [item("s-1")] }));
    expect(outcomes(first)).toEqual({ "s-1": "archived" });
    const second = payload(await run("hub-archive", { items: [item("s-1")] }));
    expect(outcomes(second)).toEqual({ "s-1": "already" });
    expect(second["counts"]).toMatchObject({ archived: 0, already: 1 });
    expect(model.archive).toHaveLength(1);
  });

  it("a mixed batch: one item's refusal never stops the rest, and the counts add up", async () => {
    const model = data([sub("s-ok"), sub("s-stale", "succeeded", { updatedAt: T1 }), sub("s-live", "running"), sub("s-ok2", "failed")], [fakeArchiveEntry({ id: "s-old", state: "succeeded", archivedAt: T0 })]);
    await modelHub(model);
    const out = payload(await run("hub-archive", { items: [item("s-ok"), item("s-stale"), item("s-live"), item("s-ghost"), item("s-old"), item("s-ok2", "failed")] }));
    expect(outcomes(out)).toEqual({ "s-ok": "archived", "s-stale": "refused", "s-live": "refused", "s-ghost": "refused", "s-old": "already", "s-ok2": "archived" });
    expect(out["counts"]).toEqual({ archived: 2, already: 1, refused: 3, timedOut: 0, failed: 0, notAttempted: 0 });
    expect(model.archive.map((e) => e.id).sort()).toEqual(["s-ok", "s-ok2", "s-old"]);
  });

  it("a hub that refuses the archive at the moment of the write (the submission got a launch after it was read) is a refusal with the hub's reason", async () => {
    const model = data([sub("s-1"), sub("s-2")]);
    await modelHub(model, undefined, (request, next) => {
      if (request.method === "POST" && request.url.endsWith("/s-1/archive")) model.submissions.find((s) => s.id === "s-1")!["launch"] = { id: "l-9" };
      return next();
    });
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2")] }));
    expect(outcomes(out)).toEqual({ "s-1": "refused", "s-2": "archived" });
    expect(reasonOf(out, "s-1")).toMatch(/only terminal drained submissions can be archived/);
  });

  it("a transport fault mid-batch stops the batch: the item is failed, the rest are notAttempted, and none is archived afterwards", async () => {
    const model = data([sub("s-1"), sub("s-2"), sub("s-3"), sub("s-4")]);
    // Requests 1-2 archive s-1; the hub then answers 503 for everything.
    await modelHub(model, { unavailableAfter: { requests: 2 } });
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2"), item("s-3"), item("s-4")] }));
    expect(outcomes(out)).toEqual({ "s-1": "archived", "s-2": "failed", "s-3": "notAttempted", "s-4": "notAttempted" });
    expect(out["counts"]).toEqual({ archived: 1, already: 0, refused: 0, timedOut: 0, failed: 1, notAttempted: 2 });
    expect(out["hub"]).toMatchObject({ reachable: true, problem: expect.stringContaining("503") });
    expect(model.archive.map((e) => e.id)).toEqual(["s-1"]);
  });

  it("an unreachable hub or an unset socket variable attempts nothing", async () => {
    let out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2")] }));
    expect(out["hub"]).toEqual({ reachable: false, problem: expect.stringContaining(HUB_SOCKET_ENV) });
    expect(out["counts"]).toEqual({ archived: 0, already: 0, refused: 0, timedOut: 0, failed: 0, notAttempted: 2 });
    vi.stubEnv(HUB_SOCKET_ENV, path.join(os.tmpdir(), "hm-nonexistent-w.sock"));
    out = payload(await run("hub-archive", { items: [item("s-1")] }));
    expect(out["hub"].reachable).toBe(false);
    expect(outcomes(out)).toEqual({ "s-1": "failed" });
  });

  it("a hub that never answers ends the batch within the job's wall clock, with the rest notAttempted", async () => {
    await hub(() => ({ hang: true }));
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2")] }, 400));
    expect(outcomes(out)).toEqual({ "s-1": "notAttempted", "s-2": "notAttempted" });
    expect(out["hub"].problem).toMatch(/timed out/);
  }, 20_000);

  it("bounds its evidence to 16 KiB for a full batch of refusals", async () => {
    await modelHub(data());
    const items = Array.from({ length: 50 }, (_, i) => item(`s-${String(i).padStart(3, "0")}-${"x".repeat(100)}`));
    const out = payload(await run("hub-archive", { items }));
    expect(out["counts"].refused).toBe(50);
  });
});

// ---------------------------------------------------------------------------

describe("hub-purge", () => {
  const CUTOFF = "2026-11-10T00:00:00.000Z";
  const entry = (name: string, extra: Record<string, unknown> = {}) => fakeArchiveEntry({ id: name, state: "succeeded", archivedAt: "2026-11-05T00:00:00.000Z", ...extra });
  const purgeItem = (name: string, archivedBefore = CUTOFF) => ({ id: name, archivedBefore });
  const purges = (fake: FakeHub) => fake.requests.filter((r) => r.method === "POST");

  it("looks each id up in the archive index, then purges with the body {} (never force, never dryRun)", async () => {
    const model = data([], [entry("s-1"), entry("s-2")]);
    const fake = await modelHub(model, { purgeBytes: { "s-1": 1000, "s-2": 2000 } });
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2")] }));
    expect(outcomes(out)).toEqual({ "s-1": "purged", "s-2": "purged" });
    expect(out["counts"]).toEqual({ purged: 2, already: 0, refused: 0, inProgress: 0, timedOut: 0, failed: 0, notAttempted: 0 });
    expect(out["bytesFreed"]).toBe(3000);
    expect(out["items"][0]).toMatchObject({ id: "s-1", bytes: 1000, purgedAt: expect.any(String) });
    expect(fake.requests[0]!.method).toBe("GET");
    expect(fake.requests[0]!.url).toMatch(/^\/v1\/submissions\?/);
    expect(new URL(`http://h${fake.requests[0]!.url}`).searchParams.get("archived")).toBe("true");
    expect(purges(fake).map((r) => r.url)).toEqual(["/v1/submissions/s-1/purge", "/v1/submissions/s-2/purge"]);
    expect(model.archive.every((e) => e.purgedAt !== undefined)).toBe(true);
  });

  it("the request body sent to the hub is exactly {} and never contains force or dryRun, for every item", async () => {
    const fake = await modelHub(data([], [entry("s-1"), entry("s-2"), entry("s-3", { purgedAt: T0 })]), { purgeRefusals: { "s-2": "cannot delete run run-s-2: its worktree has uncommitted changes (a.txt); pass force to discard them" } });
    await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2"), purgeItem("s-3")] });
    expect(purges(fake)).toHaveLength(2);
    for (const request of purges(fake)) {
      expect(request.body).toEqual({});
      expect(JSON.stringify(request.body)).not.toMatch(/force|dryRun/);
    }
    for (const request of fake.requests) expect(JSON.stringify(request.body ?? null)).not.toContain("force");
  });

  it("refuses an input carrying force before it reaches the hub", async () => {
    const fake = await modelHub(data([], [entry("s-1")]));
    await expect(run("hub-purge", { items: [{ ...purgeItem("s-1"), force: true }] })).rejects.toThrow(/force/);
    await expect(run("hub-purge", { items: [purgeItem("s-1")], force: true })).rejects.toThrow(/force/);
    // And an executor reached without the host's check still refuses and sends nothing.
    const result = (await executor("hub-purge").execute({ items: [{ ...purgeItem("s-1"), force: true }] }, ctx)) as Result;
    expect(result.status).toBe("failed");
    expect(fake.requests).toEqual([]);
  });

  it("refuses an id that is live, unknown, not in the archive index, or archived but evicted", async () => {
    const model = data([sub("s-live")], [entry("s-1")]);
    const fake = await modelHub(model);
    const out = payload(await run("hub-purge", { items: [purgeItem("s-live"), purgeItem("s-ghost"), purgeItem("s-1")] }));
    expect(outcomes(out)).toEqual({ "s-live": "refused", "s-ghost": "refused", "s-1": "purged" });
    expect(reasonOf(out, "s-live")).toMatch(/not an archived entry/);
    expect(reasonOf(out, "s-ghost")).toMatch(/not an archived entry/);
    expect(purges(fake).map((r) => r.url)).toEqual(["/v1/submissions/s-1/purge"]);
  });

  it("an entry the hub already marked purged is `already`, without asking the hub to purge again", async () => {
    const fake = await modelHub(data([], [entry("s-1", { purgedAt: T0 })]));
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1")] }));
    expect(outcomes(out)).toEqual({ "s-1": "already" });
    expect(purges(fake)).toEqual([]);
    expect(out["counts"]).toMatchObject({ already: 1, purged: 0 });
  });

  it("a retry purges once: the second call is `already`", async () => {
    const model = data([], [entry("s-1")]);
    const fake = await modelHub(model);
    expect(outcomes(payload(await run("hub-purge", { items: [purgeItem("s-1")] })))).toEqual({ "s-1": "purged" });
    expect(outcomes(payload(await run("hub-purge", { items: [purgeItem("s-1")] })))).toEqual({ "s-1": "already" });
    expect(purges(fake)).toHaveLength(1);
  });

  it("when the hub says the run files are already gone (alreadyPurged) the item is `already`", async () => {
    await modelHub(data([], [entry("s-1")]), undefined, (request, next) =>
      request.method === "POST" ? { body: { id: "s-1", runId: "run-s-1", stateDir: "/x", bytes: 0, alreadyPurged: true, purgedAt: T0 } } : next());
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1")] }));
    expect(outcomes(out)).toEqual({ "s-1": "already" });
  });

  it("a first purge of an entry with no files on disk is `purged` (this call sets purgedAt), noted as having no files; a repeat is `already`", async () => {
    const model = data([], [entry("s-1")]);
    await modelHub(model, { purgeNoFiles: ["s-1"] });
    const first = payload(await run("hub-purge", { items: [purgeItem("s-1")] }));
    expect(outcomes(first)).toEqual({ "s-1": "purged" });
    expect(reasonOf(first, "s-1")).toMatch(/no files on disk/);
    expect(first["counts"]).toMatchObject({ purged: 1, already: 0 });
    expect(first["acted"]).toEqual(["s-1"]);
    expect(model.archive[0]!["purgedAt"]).toBeTypeOf("string");
    const second = payload(await run("hub-purge", { items: [purgeItem("s-1")] }));
    expect(outcomes(second)).toEqual({ "s-1": "already" });
  });

  it("a reply that carries a purgedAt older than this request is `already`, even though the index read showed none", async () => {
    await modelHub(data([], [entry("s-1")]), undefined, (request, next) =>
      request.method === "POST" ? { body: { id: "s-1", runId: "run-s-1", stateDir: "/x", bytes: 0, alreadyPurged: true, purgedAt: T0 } } : next());
    expect(outcomes(payload(await run("hub-purge", { items: [purgeItem("s-1")] })))).toEqual({ "s-1": "already" });
  });

  it("archivedBefore is exclusive: an entry archived AT the cutoff, or after it, is refused and never purged", async () => {
    const model = data([], [entry("s-before", { archivedAt: "2026-11-09T23:59:59.999Z" }), entry("s-at", { archivedAt: CUTOFF }), entry("s-after", { archivedAt: "2026-11-10T00:00:00.001Z" })]);
    const fake = await modelHub(model);
    const out = payload(await run("hub-purge", { items: [purgeItem("s-before"), purgeItem("s-at"), purgeItem("s-after")] }));
    expect(outcomes(out)).toEqual({ "s-before": "purged", "s-at": "refused", "s-after": "refused" });
    expect(reasonOf(out, "s-at")).toMatch(/not before/);
    expect(purges(fake).map((r) => r.url)).toEqual(["/v1/submissions/s-before/purge"]);
    expect(model.archive.find((e) => e.id === "s-at")!["purgedAt"]).toBeUndefined();
  });

  it("each item carries its own cutoff", async () => {
    const model = data([], [entry("s-1"), entry("s-2")]);
    await modelHub(model);
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1", "2026-11-01T00:00:00Z"), purgeItem("s-2", "2026-11-06T00:00:00Z")] }));
    expect(outcomes(out)).toEqual({ "s-1": "refused", "s-2": "purged" });
  });

  it("surfaces the hub's own refusals as normal per-item outcomes and carries on", async () => {
    const dirty = "cannot delete run run-s-1: its worktree has uncommitted changes (notes.txt); pass force to discard them";
    const extra = "cannot delete run run-s-2: branch graphloom/run-s-2 has 2 commits beyond the pinned head; pass force to discard them";
    const model = data([], [entry("s-1"), entry("s-2"), entry("s-3")]);
    await modelHub(model, { purgeRefusals: { "s-1": dirty, "s-2": extra } });
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2"), purgeItem("s-3")] }));
    expect(outcomes(out)).toEqual({ "s-1": "refused", "s-2": "refused", "s-3": "purged" });
    expect(reasonOf(out, "s-1")).toContain("uncommitted changes");
    expect(reasonOf(out, "s-2")).toContain("commits beyond");
    expect(out["items"].find((r: any) => r.id === "s-1")).toMatchObject({ status: 409 });
    expect(out["counts"]).toEqual({ purged: 1, already: 0, refused: 2, inProgress: 0, timedOut: 0, failed: 0, notAttempted: 0 });
    expect(model.archive.find((e) => e.id === "s-1")!["purgedAt"]).toBeUndefined();
  });

  it("a purge that outlives its own time budget is `timedOut` for that id, and the rest are still asked", async () => {
    const model = data([], [entry("s-1"), entry("s-2")]);
    await modelHub(model, undefined, (request, next) => (request.method === "POST" && request.url.includes("/s-1/") ? { hang: true } : next()));
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2")] }, 1600));
    expect(outcomes(out)).toEqual({ "s-1": "timedOut", "s-2": "purged" });
    expect(out["counts"]).toMatchObject({ timedOut: 1, purged: 1 });
  }, 20_000);

  it("a hub that goes away mid-batch stops it: the item is failed, the rest notAttempted", async () => {
    const model = data([], [entry("s-1"), entry("s-2"), entry("s-3")]);
    // 1 = the index read, 2 = purge s-1; then the hub answers 503.
    await modelHub(model, { unavailableAfter: { requests: 2 } });
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2"), purgeItem("s-3")] }));
    expect(outcomes(out)).toEqual({ "s-1": "purged", "s-2": "failed", "s-3": "notAttempted" });
    expect(out["hub"]).toMatchObject({ problem: expect.stringContaining("503") });
  });

  it("an unset or unreachable hub attempts nothing", async () => {
    let out = payload(await run("hub-purge", { items: [purgeItem("s-1")] }));
    expect(out["hub"]).toEqual({ reachable: false, problem: expect.stringContaining(HUB_SOCKET_ENV) });
    expect(out["counts"]).toMatchObject({ notAttempted: 1 });
    vi.stubEnv(HUB_SOCKET_ENV, path.join(os.tmpdir(), "hm-nonexistent-p.sock"));
    out = payload(await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2")] }));
    expect(out["hub"].reachable).toBe(false);
    expect(out["counts"]).toMatchObject({ notAttempted: 2 });
  });

  it("says when the hub's window may hide the entry it could not find", async () => {
    await modelHub(data(), undefined, (request, next) => {
      const reply = next();
      if (request.method === "GET" && "body" in reply) (reply.body as Record<string, unknown>)["matched"] = 20_000;
      return reply;
    });
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1")] }));
    expect(outcomes(out)).toEqual({ "s-1": "refused" });
    expect(reasonOf(out, "s-1")).toMatch(/window/);
  });
});

// ---------------------------------------------------------------------------

describe("run-lookup", () => {
  const lookup = async (runIds: string[], timeoutMs?: number) => payload(await run("run-lookup", { runIds }, timeoutMs));
  const states = (out: Record<string, any>): Record<string, string> => Object.fromEntries(out["items"].map((i: any) => [i.runId, i.state]));
  const world = () =>
    data(
      [sub("s-drained", "succeeded"), sub("s-failed", "failed"), sub("s-running", "running"), sub("s-launch", "succeeded", { launch: { id: "l-1" } })],
      [fakeArchiveEntry({ id: "s-arch", state: "succeeded", archivedAt: T0 }), fakeArchiveEntry({ id: "s-purged", state: "canceled", archivedAt: T0, purgedAt: T1 })],
    );

  it("reports each run's state as the hub's detail route and archive index say it", async () => {
    const fake = await modelHub(world());
    const out = await lookup(["run-s-drained", "run-s-failed", "run-s-running", "run-s-launch", "run-s-arch", "run-s-purged", "run-nobody"]);
    expect(states(out)).toEqual({
      "run-s-drained": "live-terminal-drained", "run-s-failed": "live-terminal-drained", "run-s-running": "live-nonterminal", "run-s-launch": "live-terminal-undrained",
      "run-s-arch": "archived", "run-s-purged": "purged", "run-nobody": "unknown",
    });
    expect(out["items"].map((i: any) => [i.runId, i.known])).toEqual([
      ["run-s-drained", true], ["run-s-failed", true], ["run-s-running", true], ["run-s-launch", true], ["run-s-arch", true], ["run-s-purged", true], ["run-nobody", false],
    ]);
    expect(out["counts"]).toEqual({ "live-terminal-drained": 2, "live-terminal-undrained": 1, "live-nonterminal": 1, archived: 1, purged: 1, unknown: 1 });
    expect(out["hub"]).toEqual({ reachable: true });
    // Read only: GETs, and the archive index at most once for the whole call.
    expect(fake.requests.every((r) => r.method === "GET")).toBe(true);
    expect(fake.requests.filter((r) => r.url.startsWith("/v1/submissions?"))).toHaveLength(1);
  });

  it("does not read the archive index when no run needs it", async () => {
    const fake = await modelHub(world());
    await lookup(["run-s-drained", "run-s-purged"]);
    expect(fake.requests.filter((r) => r.url.startsWith("/v1/submissions?"))).toEqual([]);
  });

  it("a run the hub's window may hide is unknown, with the reason", async () => {
    await modelHub(world(), undefined, (request, next) => {
      const reply = next();
      if (request.method === "GET" && request.url.startsWith("/v1/submissions?") && "body" in reply) (reply.body as Record<string, unknown>)["matched"] = 20_000;
      return reply;
    });
    const out = await lookup(["run-nobody"]);
    expect(states(out)).toEqual({ "run-nobody": "unknown" });
    expect(out["items"][0].reason).toMatch(/window/);
  });

  it("agrees with docker-remove: the states it calls known are the runs docker-remove accepts, and no others", async () => {
    const model = world();
    await modelHub(model);
    const ids = ["run-s-drained", "run-s-running", "run-s-launch", "run-s-arch", "run-s-purged", "run-nobody"];
    const looked = states(await lookup(ids));
    const containers = ids.map((runId, n): FakeContainer => ({ id: `c${n}`.padEnd(12, "0"), name: `gl-${n}`, status: "exited", labels: { "graphloom.run": runId, "graphloom.op": "op" } }));
    await dockerContainers(containers);
    const removed = payload(await run("docker-remove", { ids: containers.map((c) => c.name) }));
    for (const [n, runId] of ids.entries()) {
      const removable = ["live-terminal-drained", "archived", "purged"].includes(looked[runId]!);
      expect(outcomes(removed)[`gl-${n}`], runId).toBe(removable ? "removed" : "refused");
    }
  });

  it("a hub that does not answer is a finding, the lookups not made are notAttempted", async () => {
    vi.stubEnv(HUB_SOCKET_ENV, "/nonexistent/hub.sock");
    const out = await lookup(["run-a", "run-b"]);
    expect(out["hub"].reachable).toBe(false);
    expect(out["items"]).toEqual([]);
    expect(out["notAttempted"]).toBe(2);
  });

  it("without GRAPHLOOM_HUB_SOCKET says so", async () => {
    const out = await lookup(["run-a"]);
    expect(out["hub"].problem).toMatch(new RegExp(HUB_SOCKET_ENV));
    expect(out["notAttempted"]).toBe(1);
  });

  it("a hub that dies partway keeps what it answered and reports the rest notAttempted", async () => {
    await modelHub(world(), { unavailableAfter: { requests: 1 } });
    const out = await lookup(["run-s-drained", "run-s-failed", "run-s-arch"]);
    expect(states(out)).toEqual({ "run-s-drained": "live-terminal-drained" });
    expect(out["hub"].problem).toMatch(/shutting down/);
    expect(out["notAttempted"]).toBe(2);
  });

  it("a hub that never answers ends within the job's clock", async () => {
    await hub(() => ({ hang: true }));
    const out = await lookup(["run-a", "run-b"], 400);
    expect(out["hub"].problem).toMatch(/timed out/);
    expect(out["notAttempted"]).toBe(2);
  }, 20_000);

  it("a reply that is not this run's is unknown, never a state", async () => {
    await modelHub(world(), undefined, (request, next) => (request.url === "/v1/submissions/run-s-drained" ? { body: { id: "s-x", runId: "run-other", state: "succeeded" } } : next()));
    const out = await lookup(["run-s-drained"]);
    expect(states(out)).toEqual({ "run-s-drained": "unknown" });
    expect(out["items"][0].reason).toMatch(/unexpected shape/);
  });

  it("takes 1..50 safe, distinct run ids and no other property; its evidence stays bounded for 50 long ids", async () => {
    const refused = (input: unknown) => checkExecutorInput(executor("run-lookup"), input);
    expect(refused({ runIds: ["run-1"] })).toBeUndefined();
    expect(refused({ runIds: Array.from({ length: 50 }, (_, i) => `r-${i}`) })).toBeUndefined();
    expect(refused({ runIds: Array.from({ length: 51 }, (_, i) => `r-${i}`) })).toMatch(/schema validation/);
    expect(refused({ runIds: [] })).toMatch(/schema validation/);
    expect(refused({})).toMatch(/runIds/);
    for (const bad of ["", "a/b", "a b", "x".repeat(129), "../x", 5]) expect(refused({ runIds: [bad] }), String(bad)).toMatch(/schema validation/);
    expect(refused({ runIds: ["r-1", "r-1"] })).toMatch(/distinct|duplicate/);
    expect(refused({ runIds: ["r-1"], force: true })).toMatch(/force/);
    expect(executor("run-lookup").effect).toBe("read");
    await modelHub(world());
    const out = await lookup(Array.from({ length: 50 }, (_, i) => `run-${String(i).padStart(3, "0")}-${"x".repeat(110)}`));
    expect(out["counts"].unknown).toBe(50);
  });
});

// ---------------------------------------------------------------------------

describe("docker-remove", () => {
  const label = (run: string) => ({ "graphloom.run": run, "graphloom.op": "op" });
  const box = (n: string, run: string | undefined, status: FakeContainer["status"] = "exited"): FakeContainer => ({
    id: `c${n}`.padEnd(12, "0"), name: `gl-${n}`, status, ...(run !== undefined ? { labels: label(run) } : {}),
  });
  const removals = async (fake: FakeDocker) => (await calls(fake)).filter((line) => line.startsWith("rm "));

  it("removes an exited container whose run the hub holds as terminal: live or archived, with `docker rm -v <id>` and no -f", async () => {
    const containers = [box("1", "run-s-live"), box("2", "run-s-arch"), box("3", "run-s-purged")];
    const model = data([sub("s-live", "failed")], [fakeArchiveEntry({ id: "s-arch", state: "succeeded", archivedAt: T0 }), fakeArchiveEntry({ id: "s-purged", state: "canceled", archivedAt: T0, purgedAt: T1 })]);
    await modelHub(model);
    const fake = await dockerContainers(containers);
    const out = payload(await run("docker-remove", { ids: ["gl-1", containers[1]!.id, "gl-3"] }));
    expect(outcomes(out)).toEqual({ "gl-1": "removed", [containers[1]!.id]: "removed", "gl-3": "removed" });
    expect(out["counts"]).toEqual({ removed: 3, already: 0, refused: 0, timedOut: 0, failed: 0, notAttempted: 0 });
    const log = await calls(fake);
    expect(log.filter((line) => line.startsWith("inspect"))).toHaveLength(3);
    expect(await removals(fake)).toEqual([`rm -v ${containers[0]!.id}`, `rm -v ${containers[1]!.id}`, `rm -v ${containers[2]!.id}`]);
    expect(log.join("\n")).not.toMatch(/ -f|--force|prune|\brmi\b|volume/);
  });

  it("refuses an unlabelled container, and never runs docker rm", async () => {
    await modelHub(data([sub("s-1")]));
    const fake = await dockerContainers([box("1", undefined), { ...box("2", ""), labels: { "graphloom.run": "" } }, { ...box("3", "x"), labels: { "graphloom.op": "op" } }]);
    const out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2", "gl-3"] }));
    expect(outcomes(out)).toEqual({ "gl-1": "refused", "gl-2": "refused", "gl-3": "refused" });
    expect(reasonOf(out, "gl-1")).toMatch(/graphloom\.run/);
    expect(await removals(fake)).toEqual([]);
  });

  it("refuses a running, restarting, paused or created-but-live container even when its run is terminal; created and dead are removable", async () => {
    await modelHub(data([sub("s-1")]));
    const fake = await dockerContainers([box("1", "run-s-1", "running"), box("2", "run-s-1", "restarting"), box("3", "run-s-1", "paused"), box("4", "run-s-1", "created"), box("5", "run-s-1", "dead")]);
    const out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2", "gl-3", "gl-4", "gl-5"] }));
    expect(outcomes(out)).toEqual({ "gl-1": "refused", "gl-2": "refused", "gl-3": "refused", "gl-4": "removed", "gl-5": "removed" });
    expect(reasonOf(out, "gl-1")).toMatch(/running/);
    expect(await removals(fake)).toHaveLength(2);
  });

  it("refuses a container whose run id the hub does not know (it could be another hub's)", async () => {
    await modelHub(data([sub("s-1")], [fakeArchiveEntry({ id: "s-a", state: "succeeded", archivedAt: T0 })]));
    const fake = await dockerContainers([box("1", "run-from-elsewhere")]);
    const out = payload(await run("docker-remove", { ids: ["gl-1"] }));
    expect(outcomes(out)).toEqual({ "gl-1": "refused" });
    expect(reasonOf(out, "gl-1")).toMatch(/not known to this hub/);
    expect(await removals(fake)).toEqual([]);
  });

  it("refuses a container whose run is not terminal, has a launch that is not drained, or is the janitor's own run", async () => {
    const model = data([sub("s-q", "queued"), sub("s-r", "running"), sub("s-b", "blocked"), sub("s-l", "succeeded", { launch: { id: "l" } }), sub("s-own", "running", { runId: OWN_RUN })]);
    await modelHub(model);
    const fake = await dockerContainers([box("1", "run-s-q"), box("2", "run-s-r"), box("3", "run-s-b"), box("4", "run-s-l"), box("5", OWN_RUN)]);
    const out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2", "gl-3", "gl-4", "gl-5"] }));
    expect(Object.values(outcomes(out))).toEqual(["refused", "refused", "refused", "refused", "refused"]);
    expect(reasonOf(out, "gl-1")).toMatch(/queued.*not terminal/);
    expect(reasonOf(out, "gl-4")).toMatch(/launch/);
    expect(reasonOf(out, "gl-5")).toMatch(/own run/);
    expect(await removals(fake)).toEqual([]);
  });

  it("a container that is already gone is `already` (a retry, or removed between inspect and rm)", async () => {
    await modelHub(data([sub("s-1")]));
    const fake = await dockerContainers([box("1", "run-s-1")]);
    const first = payload(await run("docker-remove", { ids: ["gl-1", "gl-missing"] }));
    expect(outcomes(first)).toEqual({ "gl-1": "removed", "gl-missing": "already" });
    const second = payload(await run("docker-remove", { ids: ["gl-1"] }));
    expect(outcomes(second)).toEqual({ "gl-1": "already" });
    expect(await removals(fake)).toHaveLength(1);

    // Removed by someone else between our inspect and our rm.
    const raced = await docker(`case "$1" in inspect) echo '[{"Id":"c9","Name":"/gl-9","State":{"Status":"exited","Running":false},"Config":{"Labels":{"graphloom.run":"run-s-1"}}}]' ;; rm) echo "Error response from daemon: No such container: c9" >&2; exit 1 ;; esac`);
    const again = payload(await run("docker-remove", { ids: ["gl-9"] }));
    expect(outcomes(again)).toEqual({ "gl-9": "already" });
    expect((await calls(raced)).some((line) => line.startsWith("rm -v c9"))).toBe(true);
  });

  it("removes by the full id inspect returned, so a name re-bound between inspect and rm is not removed instead", async () => {
    await modelHub(data([sub("s-1")]));
    const full = "a".repeat(64);
    const fake = await dockerContainers([{ id: full, name: "gl-1", status: "exited", labels: label("run-s-1") }]);
    payload(await run("docker-remove", { ids: ["gl-1"] }));
    expect(await removals(fake)).toEqual([`rm -v ${full}`]);
  });

  it("reports a removal docker refuses as failed with docker's words, and carries on", async () => {
    await modelHub(data([sub("s-1")]));
    await docker(`for last in "$@"; do :; done\ncase "$1" in inspect) echo '[{"Id":"'"$last"'","Name":"/n","State":{"Status":"exited","Running":false},"Config":{"Labels":{"graphloom.run":"run-s-1"}}}]' ;; rm) case "$last" in cbad) echo "Error response from daemon: removal of container cbad is already in progress" >&2; exit 1 ;; *) echo "$last" ;; esac ;; esac`);
    const out = payload(await run("docker-remove", { ids: ["cbad", "cgood"] }));
    expect(outcomes(out)).toEqual({ cbad: "failed", cgood: "removed" });
    expect(reasonOf(out, "cbad")).toContain("already in progress");
  });

  it("is a finding when docker is missing or its daemon is down: nothing attempted", async () => {
    await modelHub(data([sub("s-1")]));
    const empty = await mkdtemp(path.join(os.tmpdir(), "hme-"));
    cleanups.push(() => rm(empty, { recursive: true, force: true }));
    vi.stubEnv("PATH", empty);
    let out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2"] }));
    expect(out["docker"]).toEqual({ available: false, problem: expect.stringContaining("not found") });
    expect(out["counts"]).toMatchObject({ notAttempted: 2, removed: 0 });
    await docker(`echo "Cannot connect to the Docker daemon" >&2; exit 1`);
    out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2"] }));
    expect(out["docker"]).toMatchObject({ available: false, problem: expect.stringContaining("Cannot connect") });
    expect(outcomes(out)).toEqual({ "gl-1": "failed", "gl-2": "notAttempted" });
  });

  it("an unset hub socket refuses every removal (the run cannot be checked) and never runs docker rm", async () => {
    const fake = await dockerContainers([box("1", "run-s-1")]);
    const out = payload(await run("docker-remove", { ids: ["gl-1"] }));
    expect(out["hub"]).toEqual({ reachable: false, problem: expect.stringContaining(HUB_SOCKET_ENV) });
    expect(outcomes(out)).toEqual({ "gl-1": "notAttempted" });
    expect(await removals(fake)).toEqual([]);
  });

  it("a hub that cannot be reached for the run lookup stops the batch with the rest notAttempted", async () => {
    await modelHub(data([sub("s-1")]), { unavailableAfter: { requests: 0 } });
    const fake = await dockerContainers([box("1", "run-s-1"), box("2", "run-s-1")]);
    const out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2"] }));
    expect(outcomes(out)).toEqual({ "gl-1": "failed", "gl-2": "notAttempted" });
    expect(await removals(fake)).toEqual([]);
  });

  it("kills a docker that ignores SIGTERM once the wait is over; a hung inspect leaves the container notAttempted", async () => {
    await modelHub(data([sub("s-1")]));
    await docker(`trap '' TERM\nend=$(( $(date +%s) + 8 ))\nwhile [ "$(date +%s)" -lt "$end" ]; do :; done`);
    const started = Date.now();
    const out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2"] }, 400));
    expect(Date.now() - started).toBeLessThan(4000);
    expect(outcomes(out)["gl-1"]).toBe("notAttempted");
    expect(out["docker"].problem).toMatch(/timed out/);
  }, 20_000);

  it("never passes an injected id to a shell: an id the schema lets through is only ever an argument of inspect", async () => {
    // The schema refuses these (see input validation); a caller that skipped the host still cannot run anything.
    const fake = await dockerContainers([]);
    for (const bad of ["-f", "a;touch x", "$(id)"]) {
      const result = (await executor("docker-remove").execute({ ids: [bad] }, ctx)) as Result;
      expect(result.status).toBe("failed");
    }
    expect(await calls(fake)).toEqual([]);
  });

  it("the call log has only inspect and rm -v (no -f, prune, rmi or volume) for a mixed batch", async () => {
    await modelHub(data([sub("s-1")]));
    const fake = await dockerContainers([box("1", "run-s-1"), box("2", "run-s-1", "running"), box("3", undefined)]);
    await run("docker-remove", { ids: ["gl-1", "gl-2", "gl-3", "gl-4"] });
    for (const line of await calls(fake)) expect(line).toMatch(/^(inspect --type container \S+|rm -v \S+)$/);
  });
});

// ---------------------------------------------------------------------------
// Review findings: the evidence always names what was acted on and what is unknown.

describe("write evidence: acted and unknown ids are never cut", () => {
  const long = (prefix: string, i: number, length = 128) => `${prefix}${String(i).padStart(3, "0")}-`.padEnd(length, "x");
  const ACTED = ["archived", "purged", "removed"];
  const UNKNOWN = ["timedOut", "inProgress"];
  const rowIds = (out: Record<string, any>, outcome: string[]) => out["items"].filter((r: any) => outcome.includes(r.outcome)).map((r: any) => r.id);
  const sum = (out: Record<string, any>, names: string[]) => names.reduce((n, name) => n + (out["counts"][name] ?? 0), 0);

  it("hub-archive: 50 items of 128-character ids, 25 archived and 25 refused: every archived id is named", async () => {
    const subs = Array.from({ length: 25 }, (_, i) => sub(long("ok", i)));
    await modelHub(data(subs));
    const refusedIds = Array.from({ length: 25 }, (_, i) => long("no", i));
    const archivedIds = subs.map((s) => s["id"] as string);
    const out = payload(await run("hub-archive", { items: [...refusedIds, ...archivedIds].map((name) => item(name)) }));
    expect(out["counts"].archived).toBe(25);
    expect([...out["acted"]].sort()).toEqual([...archivedIds].sort());
    expect(out["unknown"]).toEqual([]);
    expect(out["acted"]).toHaveLength(out["counts"].archived);
  });

  it("hub-purge: 20 items, half purged and half refused with long reasons: every purged id is named", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => long("p", i));
    const refusals = Object.fromEntries(ids.slice(0, 10).map((name) => [name, `cannot delete run ${"r".repeat(280)}`]));
    await modelHub(data([], ids.map((name) => fakeArchiveEntry({ id: name, state: "succeeded", archivedAt: "2026-11-05T00:00:00.000Z" }))), { purgeRefusals: refusals });
    const out = payload(await run("hub-purge", { items: ids.map((name) => ({ id: name, archivedBefore: "2026-11-10T00:00:00.000Z" })) }));
    expect(out["counts"]).toMatchObject({ purged: 10, refused: 10 });
    expect([...out["acted"]].sort()).toEqual(ids.slice(10).sort());
    expect(out["unknown"]).toEqual([]);
  });

  it("docker-remove: 50 containers with ~117-character names and run labels, 25 removed: every removed ref is named though rows are cut", async () => {
    const subs: Record<string, any>[] = [];
    const containers: FakeContainer[] = [];
    for (let i = 0; i < 50; i++) {
      const runLabel = `hub-${String(i).padStart(4, "0")}-${"r".repeat(100)}`;
      if (i >= 25) subs.push(fakeSubmission({ id: `s-${i}`, runId: runLabel, state: "succeeded", updatedAt: T0 }));
      containers.push({ id: `${String(i).padStart(4, "0")}${"a".repeat(60)}`, name: `graphloom-hub-${String(i).padStart(4, "0")}-${"n".repeat(31)}-op-implement-attempt-2-${"o".repeat(40)}-0-a1b2c3`, status: "exited", labels: { "graphloom.run": runLabel } });
    }
    await modelHub(data(subs));
    await dockerContainers(containers);
    const out = payload(await run("docker-remove", { ids: containers.map((c) => c.name) }));
    expect(out["counts"].removed).toBe(25);
    expect(out["truncated"]).toBeDefined();
    expect([...out["acted"]].sort()).toEqual(containers.slice(25).map((c) => c.name).sort());
  });

  it("the id lists stay whole at the input caps: 50 ids of 128 characters, all acted, is under the evidence bound", async () => {
    const ids = Array.from({ length: 50 }, (_, i) => long("max", i));
    await modelHub(data(ids.map((name) => sub(name))));
    const out = payload(await run("hub-archive", { items: ids.map((name) => item(name)) }));
    expect(out["acted"]).toHaveLength(50);
    expect(out["unknown"]).toEqual([]);
  });

  it("a mixed batch: counts match the lists, unknown holds the timed-out id, and refused rows are the ones that give way", async () => {
    const model = data([sub("s-1"), sub("s-2", "succeeded", { updatedAt: T1 }), sub("s-3"), sub("s-4")]);
    await modelHub(model, undefined, (request, next) => (request.method === "POST" && request.url.includes("/s-3/") ? { hang: true } : next()));
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2"), item("s-3"), item("s-4")] }, 1600));
    expect(outcomes(out)).toEqual({ "s-1": "archived", "s-2": "refused", "s-3": "timedOut", "s-4": "notAttempted" });
    expect(out["acted"]).toEqual(["s-1"]);
    expect(out["unknown"]).toEqual(["s-3"]);
    expect(out["acted"]).toHaveLength(sum(out, ACTED));
    expect(rowIds(out, UNKNOWN)).toEqual(out["unknown"]);
  }, 20_000);

  it("both lists are present (and empty) when nothing was acted on", async () => {
    await modelHub(data());
    const out = payload(await run("hub-archive", { items: [item("s-1")] }));
    expect(out["acted"]).toEqual([]);
    expect(out["unknown"]).toEqual([]);
  });

  it("with no hub socket, nothing is acted on and both lists are empty", async () => {
    const out = payload(await run("docker-remove", { ids: ["gl-1"] }));
    expect(out["acted"]).toEqual([]);
    expect(out["unknown"]).toEqual([]);
  });
});

describe("write timeouts and unknown outcomes", () => {
  const T = 1600;
  const purgeItem = (name: string) => ({ id: name, archivedBefore: "2026-11-10T00:00:00.000Z" });
  const archived = (name: string, extra: Record<string, unknown> = {}) => fakeArchiveEntry({ id: name, state: "succeeded", archivedAt: "2026-11-05T00:00:00.000Z", ...extra });

  it("hub-archive: a timeout after the POST was sent is timedOut, says the archive may still have happened, and is in unknown", async () => {
    await modelHub(data([sub("s-1"), sub("s-2")]), undefined, (request, next) => (request.method === "POST" && request.url.includes("/s-1/") ? { hang: true } : next()));
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2")] }, T));
    expect(outcomes(out)["s-1"]).toBe("timedOut");
    expect(reasonOf(out, "s-1")).toMatch(/may still have happened/);
    expect(out["unknown"]).toEqual(["s-1"]);
    expect(out["counts"]).toMatchObject({ timedOut: 1 });
  }, 20_000);

  it("hub-archive: a timeout while waiting for the detail read (nothing sent that acts) is notAttempted and ends the batch", async () => {
    await hub(() => ({ hang: true }));
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2")] }, 400));
    expect(outcomes(out)).toEqual({ "s-1": "notAttempted", "s-2": "notAttempted" });
    expect(out["unknown"]).toEqual([]);
    expect(out["hub"]).toMatchObject({ reachable: false, problem: expect.stringMatching(/timed out/) });
  }, 20_000);

  it("hub-archive: a POST that fails with a 503 after the GET succeeded stops the batch: failed, unknown, the rest notAttempted and never posted", async () => {
    const model = data([sub("s-1"), sub("s-2"), sub("s-3")]);
    const fake = await modelHub(model, undefined, (request, next) => (request.method === "POST" && request.url.includes("/s-2/") ? { status: 503, body: { error: "hub is shutting down" } } : next()));
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2"), item("s-3")] }));
    expect(outcomes(out)).toEqual({ "s-1": "archived", "s-2": "failed", "s-3": "notAttempted" });
    expect(out["acted"]).toEqual(["s-1"]);
    expect(out["unknown"]).toEqual(["s-2"]);
    expect(out["hub"]).toMatchObject({ problem: expect.stringContaining("503") });
    expect(fake.requests.filter((r) => r.url.includes("/s-3"))).toEqual([]);
  });

  it("hub-archive: an archive reply of an unexpected shape is failed and unknown, and the batch carries on", async () => {
    const model = data([sub("s-1"), sub("s-2")]);
    await modelHub(model, undefined, (request, next) => (request.method === "POST" && request.url.includes("/s-1/") ? { body: { nonsense: true } } : next()));
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2")] }));
    expect(outcomes(out)).toEqual({ "s-1": "failed", "s-2": "archived" });
    expect(out["unknown"]).toEqual(["s-1"]);
    expect(out["acted"]).toEqual(["s-2"]);
  });

  it("hub-purge: a timeout is timedOut with the may-still-have-happened reason, and is in unknown", async () => {
    await modelHub(data([], [archived("s-1"), archived("s-2")]), undefined, (request, next) => (request.method === "POST" && request.url.includes("/s-1/") ? { hang: true } : next()));
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2")] }, T));
    expect(outcomes(out)).toEqual({ "s-1": "timedOut", "s-2": "purged" });
    expect(reasonOf(out, "s-1")).toMatch(/may still have happened/);
    expect(out["unknown"]).toEqual(["s-1"]);
    expect(out["acted"]).toEqual(["s-2"]);
  }, 20_000);

  it("hub-purge: a transport failure after the POST was sent is failed and unknown", async () => {
    await modelHub(data([], [archived("s-1"), archived("s-2")]), undefined, (request, next) => (request.method === "POST" && request.url.includes("/s-1/") ? { status: 503, body: { error: "hub is shutting down" } } : next()));
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2")] }));
    expect(outcomes(out)).toEqual({ "s-1": "failed", "s-2": "notAttempted" });
    expect(out["unknown"]).toEqual(["s-1"]);
  });

  it("docker-remove: a docker rm that outlives the wait is timedOut (the container may be gone), and is in unknown", async () => {
    await modelHub(data([sub("s-1")]));
    await docker(`case "$1" in inspect) echo '[{"Id":"c1","Name":"/n","State":{"Status":"exited","Running":false},"Config":{"Labels":{"graphloom.run":"run-s-1"}}}]' ;; rm) trap '' TERM; end=$(( $(date +%s) + 8 )); while [ "$(date +%s)" -lt "$end" ]; do :; done ;; esac`);
    const out = payload(await run("docker-remove", { ids: ["c1"] }, 1000));
    expect(outcomes(out)).toEqual({ c1: "timedOut" });
    expect(reasonOf(out, "c1")).toMatch(/may still have happened/);
    expect(out["unknown"]).toEqual(["c1"]);
    expect(out["acted"]).toEqual([]);
  }, 20_000);

  it("docker-remove: a docker rm that fails is failed and unknown (it may have partly happened)", async () => {
    await modelHub(data([sub("s-1")]));
    await docker(`case "$1" in inspect) echo '[{"Id":"c1","Name":"/n","State":{"Status":"exited","Running":false},"Config":{"Labels":{"graphloom.run":"run-s-1"}}}]' ;; rm) echo "Error response from daemon: removal of container c1 is already in progress" >&2; exit 1 ;; esac`);
    const out = payload(await run("docker-remove", { ids: ["c1"] }));
    expect(outcomes(out)).toEqual({ c1: "failed" });
    expect(out["unknown"]).toEqual(["c1"]);
  });

  it("docker-remove: a timeout while waiting for the run lookup (before any rm) is notAttempted", async () => {
    await hub(() => ({ hang: true }));
    const fake = await dockerContainers([{ id: "c1".padEnd(12, "0"), name: "gl-1", status: "exited", labels: { "graphloom.run": "run-s-1" } }]);
    const out = payload(await run("docker-remove", { ids: ["gl-1"] }, 400));
    expect(outcomes(out)).toEqual({ "gl-1": "notAttempted" });
    expect(out["unknown"]).toEqual([]);
    expect((await calls(fake)).filter((line) => line.startsWith("rm "))).toEqual([]);
  }, 20_000);

  it("docker-remove: a timeout while waiting for docker inspect (before any rm) is notAttempted, not failed", async () => {
    await modelHub(data([sub("s-1")]));
    await docker(`trap '' TERM\nend=$(( $(date +%s) + 8 ))\nwhile [ "$(date +%s)" -lt "$end" ]; do :; done`);
    const out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2"] }, 400));
    expect(outcomes(out)).toEqual({ "gl-1": "notAttempted", "gl-2": "notAttempted" });
    expect(out["docker"]).toMatchObject({ problem: expect.stringMatching(/timed out/) });
  }, 20_000);

  it("hub-purge: a 409 that says a purge is already running is inProgress (unknown), not refused", async () => {
    const model = data([], [archived("s-1"), archived("s-2")]);
    await modelHub(model, undefined, (request, next) => (request.method === "POST" && request.url.includes("/s-1/") ? { status: 409, body: { error: "a purge of submission s-1 is already running" } } : next()));
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2")] }));
    expect(outcomes(out)).toEqual({ "s-1": "inProgress", "s-2": "purged" });
    expect(reasonOf(out, "s-1")).toMatch(/re-read before concluding/);
    expect(out["unknown"]).toEqual(["s-1"]);
    expect(out["counts"]).toMatchObject({ inProgress: 1, purged: 1, refused: 0 });
  });

  it("hub-purge: the other 409s (live controller, dirty worktree, extra commits, not archived) stay refused", async () => {
    const texts = [
      "cannot delete run r1: it has a live controller (pid 4)",
      "cannot delete run r2: its worktree has uncommitted changes (a.txt)",
      "cannot delete run r3: branch b has 2 commit(s) beyond the pinned head",
    ];
    const model = data([sub("s-live")], [archived("s-1"), archived("s-2"), archived("s-3")]);
    await modelHub(model, { purgeRefusals: { "s-1": texts[0]!, "s-2": texts[1]!, "s-3": texts[2]! } });
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1"), purgeItem("s-2"), purgeItem("s-3"), purgeItem("s-live")] }));
    expect(Object.values(outcomes(out))).toEqual(["refused", "refused", "refused", "refused"]);
    expect(out["unknown"]).toEqual([]);
  });

  it("hub-purge: the hub's `pass force to discard them` is replaced by `the janitor never forces` in the reason", async () => {
    const text = "cannot delete run r1: its worktree has uncommitted changes (a.txt); Pass force to discard them";
    await modelHub(data([], [archived("s-1")]), { purgeRefusals: { "s-1": text } });
    const out = payload(await run("hub-purge", { items: [purgeItem("s-1")] }));
    expect(reasonOf(out, "s-1")).toContain("uncommitted changes (a.txt)");
    expect(reasonOf(out, "s-1")).toContain("the janitor never forces");
    expect(reasonOf(out, "s-1")).not.toMatch(/pass force/i);
  });
});

describe("docker-remove re-checks the run at the moment of each removal", () => {
  const box = (n: string, run: string, status: FakeContainer["status"] = "exited"): FakeContainer => ({ id: `c${n}`.padEnd(12, "0"), name: `gl-${n}`, status, labels: { "graphloom.run": run } });

  it("a run that turns non-terminal after the first container's lookup refuses the second container", async () => {
    const model = data([sub("s-1")]);
    let lookups = 0;
    await modelHub(model, undefined, (request, next) => {
      const reply = structuredClone(next());
      if (request.method === "GET" && request.url === "/v1/submissions/run-s-1") {
        lookups += 1;
        if (lookups === 1) model.submissions[0]!["state"] = "running";
      }
      return reply;
    });
    const fake = await dockerContainers([box("1", "run-s-1"), box("2", "run-s-1")]);
    const out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2"] }));
    expect(outcomes(out)).toEqual({ "gl-1": "removed", "gl-2": "refused" });
    expect(reasonOf(out, "gl-2")).toMatch(/running.*not terminal/);
    expect((await calls(fake)).filter((line) => line.startsWith("rm "))).toHaveLength(1);
  });
});

describe("guards of the write executors, each with its own test", () => {
  const box = (n: string, run: string, status: FakeContainer["status"] = "exited"): FakeContainer => ({ id: `c${n}`.padEnd(12, "0"), name: `gl-${n}`, status, labels: { "graphloom.run": run } });
  const removals = async (fake: FakeDocker) => (await calls(fake)).filter((line) => line.startsWith("rm "));

  it("docker-remove: State.Running true refuses even when the status string says exited", async () => {
    await modelHub(data([sub("s-1")]));
    const fake = await docker(`case "$1" in inspect) echo '[{"Id":"c1","Name":"/n","State":{"Status":"exited","Running":true},"Config":{"Labels":{"graphloom.run":"run-s-1"}}}]' ;; esac`);
    const out = payload(await run("docker-remove", { ids: ["c1"] }));
    expect(outcomes(out)).toEqual({ c1: "refused" });
    expect(await removals(fake)).toEqual([]);
  });

  it("docker-remove: a lookup reply for a different run id than the label's is refused", async () => {
    await modelHub(data([sub("s-1")]), undefined, (request, next) => (request.method === "GET" && request.url === "/v1/submissions/run-s-1" ? { body: sub("s-9") } : next()));
    const fake = await dockerContainers([box("1", "run-s-1")]);
    const out = payload(await run("docker-remove", { ids: ["gl-1"] }));
    expect(outcomes(out)).toEqual({ "gl-1": "refused" });
    expect(reasonOf(out, "gl-1")).toMatch(/unexpected shape/);
    expect(await removals(fake)).toEqual([]);
  });

  it("docker-remove: an archive index window that may hide the run counts as an unknown run, but a run seen in it is known", async () => {
    await modelHub(data([], [fakeArchiveEntry({ id: "s-a", state: "succeeded", archivedAt: T0 })]), undefined, (request, next) => {
      const reply = next();
      if (request.method === "GET" && request.url.startsWith("/v1/submissions?") && "body" in reply) (reply.body as Record<string, unknown>)["matched"] = 20_000;
      return reply;
    });
    const fake = await dockerContainers([box("1", "run-elsewhere"), box("2", "run-s-a")]);
    const out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2"] }));
    expect(outcomes(out)).toEqual({ "gl-1": "refused", "gl-2": "removed" });
    expect(reasonOf(out, "gl-1")).toMatch(/window/);
    expect(await removals(fake)).toEqual([`rm -v ${box("2", "x").id}`]);
  });

  it("docker-remove: a graphloom.run label that is not a run id is refused without asking the hub about it", async () => {
    const fake = await hub(() => ({ status: 500, body: { error: "must not be asked" } }));
    const dock = await dockerContainers([box("1", "bad run/../label"), box("2", "x".repeat(129))]);
    const out = payload(await run("docker-remove", { ids: ["gl-1", "gl-2"] }));
    expect(outcomes(out)).toEqual({ "gl-1": "refused", "gl-2": "refused" });
    expect(reasonOf(out, "gl-1")).toMatch(/not a run id/);
    expect(fake.requests).toEqual([]);
    expect(await removals(dock)).toEqual([]);
  });

  it("hub-archive: an archive reply that names another submission id is refused", async () => {
    const model = data([sub("s-1")]);
    await modelHub(model, undefined, (request, next) => (request.method === "POST" && request.url.endsWith("/s-1/archive") ? { status: 202, body: { archived: true, id: "s-other", runId: "run-s-other" } } : next()));
    const out = payload(await run("hub-archive", { items: [item("s-1")] }));
    expect(outcomes(out)).toEqual({ "s-1": "refused" });
    expect(reasonOf(out, "s-1")).toMatch(/s-other/);
    expect(out["acted"]).toEqual([]);
  });

  it("hub-archive: a 5xx on the detail read stops the item and the batch without posting /archive", async () => {
    const fake = await modelHub(data([sub("s-1"), sub("s-2")]), undefined, (request, next) => (request.method === "GET" && request.url === "/v1/submissions/s-1" ? { status: 503, body: { error: "hub is shutting down" } } : next()));
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2")] }));
    expect(outcomes(out)).toEqual({ "s-1": "failed", "s-2": "notAttempted" });
    expect(fake.requests.filter((r) => r.method === "POST")).toEqual([]);
    expect(out["unknown"]).toEqual([]);
  });

  it("hub-archive: a 4xx other than 404 or 410 on the detail read refuses that item without posting /archive, and the rest go on", async () => {
    const fake = await modelHub(data([sub("s-1"), sub("s-2")]), undefined, (request, next) => (request.method === "GET" && request.url === "/v1/submissions/s-1" ? { status: 400, body: { error: "bad id" } } : next()));
    const out = payload(await run("hub-archive", { items: [item("s-1"), item("s-2")] }));
    expect(outcomes(out)).toEqual({ "s-1": "refused", "s-2": "archived" });
    expect(fake.requests.filter((r) => r.method === "POST").map((r) => r.url)).toEqual(["/v1/submissions/s-2/archive"]);
  });
});
