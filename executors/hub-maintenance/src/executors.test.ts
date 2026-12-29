// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkExecutorInput, type ExecutorContext, type ExecutorDefinition } from "@graphloom/sdk";
import { executors } from "./executors.js";
import {
  HUB_MAINTENANCE_EXECUTOR_IDS,
  HUB_MAINTENANCE_READ_EXECUTOR_IDS,
  HUB_MAINTENANCE_WRITE_EXECUTOR_IDS,
  HUB_SOCKET_ENV,
  HUB_STATE_ENV,
  hubMaintenanceBinding,
  hubMaintenanceExecutorPackage,
} from "./package.js";
import { hubListReply, startFakeHub, writeFakeDocker, type FakeDocker, type FakeHubData, type FakeHub, type FakeHubReply, type FakeHubRequest } from "./testing/fakes.js";

const MAX_PAYLOAD_BYTES = 16 * 1024;
const ctx: ExecutorContext = { runId: "r1", operationId: "op-1", generation: 1, worktreePath: "/nonexistent", artifactDir: "/nonexistent/.artifacts" };

interface Result {
  status: string;
  summary: string;
  evidence?: Array<{ kind: string; payload: { hubMaintenance: Record<string, any> } }>;
}

const id = (op: string) => `graphloom.hub-maintenance/${op}`;

function executor(op: string) {
  const found = (executors as ExecutorDefinition[]).find((e) => e.id === id(op));
  if (found === undefined) throw new Error(`no executor ${op}`);
  return found;
}

/** The input as the host admits it (the schema check first), then the executor's result. */
async function run(op: string, input: unknown = {}, timeoutMs?: number): Promise<Result> {
  const def = executor(op);
  const refusal = checkExecutorInput(def, input);
  if (refusal !== undefined) throw new Error(refusal);
  return (await def.execute(input, timeoutMs === undefined ? ctx : { ...ctx, timeoutMs })) as Result;
}

function payload(result: Result): Record<string, any> {
  expect(result.status).toBe("ok");
  expect(result.evidence).toHaveLength(1);
  expect(result.evidence![0]!.kind).toBe("other");
  const hubMaintenance = result.evidence![0]!.payload.hubMaintenance;
  expect(Buffer.byteLength(JSON.stringify(result.evidence![0]!.payload))).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
  return hubMaintenance;
}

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

async function docker(body: string): Promise<FakeDocker> {
  const fake = await writeFakeDocker(body);
  cleanups.push(() => fake.close());
  vi.stubEnv("PATH", `${fake.dir}:${process.env.PATH}`);
  return fake;
}

async function noDocker(): Promise<void> {
  const empty = await mkdtemp(path.join(os.tmpdir(), "hme-"));
  cleanups.push(() => rm(empty, { recursive: true, force: true }));
  vi.stubEnv("PATH", empty);
}

describe("package declaration", () => {
  it("serves exactly the declared operations: the read ids as read executors, the write ids as write executors, all with strict input shapes", () => {
    expect(executors.map((e) => e.id).sort()).toEqual([...HUB_MAINTENANCE_EXECUTOR_IDS].sort());
    expect(hubMaintenanceExecutorPackage.executorIds).toEqual(HUB_MAINTENANCE_EXECUTOR_IDS);
    expect(HUB_MAINTENANCE_EXECUTOR_IDS).toEqual([...HUB_MAINTENANCE_READ_EXECUTOR_IDS, ...HUB_MAINTENANCE_WRITE_EXECUTOR_IDS]);
    for (const e of executors) {
      expect(e.effect).toBe((HUB_MAINTENANCE_WRITE_EXECUTOR_IDS as readonly string[]).includes(e.id) ? "write" : "read");
      expect(e.inputSchema).toBeTypeOf("function");
      expect(e.inputShape?.schema["additionalProperties"]).toBe(false);
    }
  });

  it("is unrestricted, and its binding consents to that and grants reads only unless writes are allowed", () => {
    expect(hubMaintenanceExecutorPackage.isolation).toBe("unrestricted");
    expect(hubMaintenanceBinding()).toEqual({ allowedEffects: ["read"], allowUnrestricted: true });
    expect(hubMaintenanceBinding({ timeoutMs: 5000 }).timeoutMs).toBe(5000);
    expect(hubMaintenanceBinding({ allowWrites: true }).allowedEffects).toEqual(["read", "write"]);
  });

  it("uses no forge vocabulary", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) {
      expect(await readFile(path.join(dir, file), "utf8"), file).not.toMatch(/issue|assignee|github/i);
    }
  });
});

describe("input validation", () => {
  const refused = (op: string, input: unknown) => checkExecutorInput(executor(op), input);

  for (const op of ["hub-health", "docker-health", "docker-list"]) {
    it(`${op} takes no input and refuses unknown properties and non-objects`, () => {
      expect(refused(op, {})).toBeUndefined();
      expect(refused(op, { extra: 1 })).toMatch(/extra/);
      expect(refused(op, [])).toMatch(/schema validation/);
      expect(refused(op, null)).toMatch(/schema validation/);
      expect(refused(op, "x")).toMatch(/schema validation/);
    });
  }

  it("hub-purge-preview needs 1..20 safe, distinct ids and refuses unknown properties (force included)", () => {
    expect(refused("hub-purge-preview", { ids: ["s-1"] })).toBeUndefined();
    expect(refused("hub-purge-preview", { ids: Array.from({ length: 20 }, (_, i) => `s-${i}`) })).toBeUndefined();
    expect(refused("hub-purge-preview", {})).toMatch(/ids/);
    expect(refused("hub-purge-preview", { ids: [] })).toMatch(/schema validation/);
    expect(refused("hub-purge-preview", { ids: Array.from({ length: 21 }, (_, i) => `s-${i}`) })).toMatch(/schema validation/);
    for (const bad of ["", "a/b", "a b", "x".repeat(129), "../x", 5]) expect(refused("hub-purge-preview", { ids: [bad] }), String(bad)).toMatch(/schema validation/);
    expect(refused("hub-purge-preview", { ids: ["s-1", "s-1"] })).toMatch(/distinct|duplicate/);
    expect(refused("hub-purge-preview", { ids: ["s-1"], force: true })).toMatch(/force/);
    expect(refused("hub-purge-preview", { ids: ["s-1"], dryRun: false })).toMatch(/dryRun/);
  });

  it("record needs a label and bounded JSON data, and refuses unknown properties", () => {
    expect(refused("record", { label: "plan", data: { a: [1, 2, { b: null }] } })).toBeUndefined();
    expect(refused("record", { label: "plan" })).toMatch(/data/);
    expect(refused("record", { data: 1 })).toMatch(/label/);
    expect(refused("record", { label: "", data: 1 })).toMatch(/schema validation/);
    expect(refused("record", { label: "bad label!", data: 1 })).toMatch(/schema validation/);
    expect(refused("record", { label: "plan", data: 1, extra: true })).toMatch(/extra/);
    expect(refused("record", { label: "plan", data: "x".repeat(13_000) })).toMatch(/bytes/);
    let deep: unknown = 1;
    for (let i = 0; i < 12; i++) deep = { d: deep };
    expect(refused("record", { label: "plan", data: deep })).toMatch(/deep/);
  });
});

describe("record", () => {
  it("echoes its input back as evidence", async () => {
    const data = { candidates: [{ id: "c1", reason: "old" }], note: "report-only" };
    const out = payload(await run("record", { label: "plan", data }));
    expect(out).toEqual({ operation: "record", label: "plan", data });
  });
});

describe("hub-health", () => {
  const healthBody = {
    hubId: "h-1", version: "1.2.3", maxConcurrentRuns: 2, occupiedSlots: 1, socket: "/x/hub.sock",
    submissions: Array.from({ length: 300 }, (_, i) => ({ id: `s-${i}`, state: "succeeded", input: { big: "x".repeat(200) } })),
    counts: { succeeded: 290, running: 1, failed: 9 }, rehearsalCounts: { succeeded: 5 }, archivedEntries: 40,
    environment: { pathHead: ["/usr/bin"], pathEntries: 3, tools: [], variables: [], warnings: ["no claude on PATH"] },
    memory: {
      service: { cgroup: "/sys/fs/cgroup/x", high: null, max: 8_000_000_000, current: 1_000_000, peak: 2_000_000 },
      launch: { high: null, max: 4_000_000_000 }, maxConcurrentRuns: 2, launches: [{ submissionId: "s-1", launchId: "l-1", current: 5 }],
      recorded: { launches: 10, withPeak: 9, oomKilled: 1, nearMax: 2 }, warnings: ["launchMemoryMax is infinite"],
    },
    retentionError: "retention is behind",
  };

  it("reports counts, slots, memory and warnings compactly, never the submission list", async () => {
    const fake = await hub(() => ({ body: healthBody }));
    const out = payload(await run("hub-health"));
    expect(fake.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["GET /v1/health"]);
    expect(out["operation"]).toBe("hub-health");
    expect(new Date(out["observedAt"]).toISOString()).toBe(out["observedAt"]);
    expect(out["hub"]).toMatchObject({
      reachable: true, hubId: "h-1", version: "1.2.3", maxConcurrentRuns: 2, occupiedSlots: 1,
      counts: { succeeded: 290, running: 1, failed: 9 }, rehearsalCounts: { succeeded: 5 }, archivedEntries: 40,
      errors: { retentionError: "retention is behind" },
    });
    expect(out["hub"].warnings).toEqual(["no claude on PATH", "launchMemoryMax is infinite"]);
    expect(out["hub"].memory).toMatchObject({ service: { max: 8_000_000_000, current: 1_000_000 }, launch: { max: 4_000_000_000 }, liveLaunches: 1, recorded: { oomKilled: 1 } });
    expect(JSON.stringify(out)).not.toContain("s-299");
  });

  it("bounds the warnings it carries and says how many it left out", async () => {
    await hub(() => ({ body: { ...healthBody, memory: undefined, environment: { warnings: Array.from({ length: 100 }, (_, i) => `warning ${i} ${"w".repeat(2000)}`) } } }));
    const out = payload(await run("hub-health"));
    expect(out["hub"].warnings.length).toBeLessThanOrEqual(20);
    expect(out["hub"].warnings[0].length).toBeLessThanOrEqual(300);
    expect(out["hub"].truncated).toEqual({ warnings: { total: 100, shown: out["hub"].warnings.length, omitted: 100 - out["hub"].warnings.length } });
  });

  it("is a finding, with status ok, when the variable is unset", async () => {
    const result = await run("hub-health");
    expect(payload(result)["hub"]).toEqual({ reachable: false, problem: expect.stringContaining(HUB_SOCKET_ENV) });
  });

  it("is a finding when nothing listens on the socket", async () => {
    vi.stubEnv(HUB_SOCKET_ENV, path.join(os.tmpdir(), "hm-nonexistent.sock"));
    const out = payload(await run("hub-health"));
    expect(out["hub"].reachable).toBe(false);
    expect(out["hub"].problem).toMatch(/cannot reach hub/);
  });

  it("is a finding when the hub answers an error, invalid JSON, or something that is not a status", async () => {
    await hub((r) => (r.url === "/v1/health" ? { status: 503, body: { error: "hub is shutting down" } } : { body: {} }));
    expect(payload(await run("hub-health"))["hub"]).toEqual({ reachable: true, problem: "hub answered 503: hub is shutting down" });
    await hub(() => ({ raw: "{not json" }));
    expect(payload(await run("hub-health"))["hub"].problem).toMatch(/not valid JSON/);
    await hub(() => ({ body: ["nope"] }));
    expect(payload(await run("hub-health"))["hub"].problem).toMatch(/unexpected/);
  });

  it("caps an oversized reply and reports it as a finding", async () => {
    await hub(() => ({ raw: Buffer.alloc(25 * 1024 * 1024, 0x61) }));
    const out = payload(await run("hub-health"));
    expect(out["hub"]).toEqual({ reachable: true, problem: expect.stringMatching(/exceeds/) });
  });

  it("is a finding when the hub never answers", async () => {
    await hub(() => ({ hang: true }));
    // The host's wall clock for the job bounds every wait the executor makes.
    const out = payload(await run("hub-health", {}, 400));
    expect(out["hub"].problem).toMatch(/timed out/);
  }, 20_000);
});

describe("disk-usage", () => {
  it("reports total, free and used bytes of the hub's state directory", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "hm-state-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    vi.stubEnv(HUB_STATE_ENV, dir);
    const out = payload(await run("disk-usage"));
    expect(out["disk"]).toMatchObject({ ok: true, path: dir });
    expect(out["disk"].totalBytes).toBeGreaterThan(0);
    expect(out["disk"].freeBytes).toBeLessThanOrEqual(out["disk"].totalBytes);
    expect(out["disk"].usedBytes).toBe(out["disk"].totalBytes - out["disk"].freeBytes);
  });

  it("is a finding when the variable is unset or the directory is missing", async () => {
    expect(payload(await run("disk-usage"))["disk"]).toEqual({ ok: false, problem: expect.stringContaining(HUB_STATE_ENV) });
    vi.stubEnv(HUB_STATE_ENV, path.join(os.tmpdir(), "hm-missing-state-dir"));
    expect(payload(await run("disk-usage"))["disk"]).toMatchObject({ ok: false, problem: expect.stringMatching(/ENOENT|cannot/) });
  });
});

describe("disk-usage of the run files", () => {
  async function runs(...names: string[]): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "hm-runs-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    vi.stubEnv(HUB_STATE_ENV, dir);
    for (const name of names) {
      await mkdir(path.join(dir, "runs", name, "scratch"), { recursive: true });
      await writeFile(path.join(dir, "runs", name, "scratch", "cache"), "x".repeat(100 * 1024));
    }
    return dir;
  }
  /** A `du` first on PATH that prints `lines` and then does `rest`. */
  async function fakeDu(lines: string, rest: string): Promise<void> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "hm-du-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, "du"), `#!/bin/sh\nprintf '${lines}'\n${rest}\n`);
    await chmod(path.join(dir, "du"), 0o755);
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
  }
  const measure = async (timeoutMs?: number) => payload(await run("disk-usage", { runFiles: true }, timeoutMs))["disk"];

  it("measures the run directories only when asked", async () => {
    await runs("hub-a", "hub-b");
    const { runFiles } = await measure();
    expect(runFiles).toEqual({ ok: true, bytes: expect.any(Number), runs: 2, measured: 2, complete: true });
    expect(runFiles.bytes).toBeGreaterThanOrEqual(2 * 100 * 1024);
    expect(runFiles.bytes).toBeLessThan(4 * 100 * 1024);
    expect(payload(await run("disk-usage"))["disk"]).not.toHaveProperty("runFiles");
  });

  it("stops at its time limit with the directories it finished, and a line cut short is not counted", async () => {
    const dir = await runs("hub-a", "hub-b", "hub-c");
    await fakeDu(`100\\t${dir}/runs/hub-a\\n50\\t${dir}/runs/hub-b\\n9999\\t${dir}/ru`, "exec sleep 20");
    const started = Date.now();
    expect((await measure(1500)).runFiles).toEqual({ ok: true, bytes: 150 * 1024, runs: 3, measured: 2, complete: false });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("adds the worktrees of the hub's runs that exist, from a few of them", async () => {
    const dir = await runs("hub-a");
    const repo = path.join(dir, "repo");
    for (const name of ["hub-a", "hub-b"]) {
      await mkdir(path.join(repo, "graphloom", name), { recursive: true });
      await writeFile(path.join(repo, "graphloom", name, "file"), "x".repeat(200 * 1024));
    }
    const entry = (runId: string, over = {}) => ({ archived: true, id: `s-${runId}`, runId, state: "succeeded", acceptedAt: "2026-07-01T00:00:00.000Z", repoPath: repo, ...over });
    await hub((r) => hubListReply({ submissions: [{ id: "s-a", runId: "hub-a", state: "succeeded", acceptedAt: "2026-07-01T00:00:00.000Z", input: { repoPath: repo } }], archive: [entry("hub-b"), entry("hub-gone"), entry("../../runs", {}), entry("hub-c", { purgedAt: "2026-08-01T00:00:00.000Z" })] }, r.url));
    const { worktrees } = (await measure()).runFiles;
    expect(worktrees).toEqual({ count: 2, measured: 2, bytes: expect.any(Number) });
    expect(worktrees.bytes).toBeGreaterThanOrEqual(400 * 1024);
    expect(worktrees.bytes).toBeLessThan(600 * 1024);
    await hub(() => ({ status: 503, body: { error: "hub is shutting down" } }));
    expect((await measure()).runFiles).not.toHaveProperty("worktrees");
  });

  it("keeps a whole measure although a file went away under it, and says when there is none", async () => {
    const dir = await runs("hub-a");
    await fakeDu(`8\\t${dir}/runs/hub-a\\n12\\t${dir}/runs\\n`, "echo 'du: cannot access x' >&2; exit 1");
    expect((await measure()).runFiles).toEqual({ ok: true, bytes: 8 * 1024, runs: 1, measured: 1, complete: true });
    await fakeDu("", "echo 'du: broken' >&2; exit 1");
    expect(await measure()).toMatchObject({ ok: true, runFiles: { ok: false, problem: "du: du: broken" } });
    await rm(path.join(dir, "runs"), { recursive: true });
    expect((await measure()).runFiles).toEqual({ ok: true, bytes: 0, runs: 0, measured: 0, complete: true });
  });
});

describe("docker-health", () => {
  it("reports a reachable daemon, rootless or rootful", async () => {
    await docker(`echo '{"ServerVersion":"27.1.1","Containers":5,"ContainersRunning":1,"SecurityOptions":["name=seccomp,profile=builtin","name=rootless"]}'`);
    expect(payload(await run("docker-health"))["docker"]).toEqual({ cli: true, daemon: true, rootless: true, serverVersion: "27.1.1", containers: 5, running: 1 });
    await docker(`echo '{"ServerVersion":"27.1.1","SecurityOptions":["name=seccomp,profile=builtin"]}'`);
    expect(payload(await run("docker-health"))["docker"]).toMatchObject({ daemon: true, rootless: false });
  });

  it("is a finding when the daemon is down", async () => {
    await docker(`echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; exit 1`);
    expect(payload(await run("docker-health"))["docker"]).toEqual({ cli: true, daemon: false, problem: expect.stringContaining("Cannot connect to the Docker daemon") });
  });

  it("kills a docker that ignores SIGTERM once its wait is over, instead of waiting for it to finish", async () => {
    await docker(`trap '' TERM\nend=$(( $(date +%s) + 8 ))\nwhile [ "$(date +%s)" -lt "$end" ]; do :; done\necho '{}'`);
    const started = Date.now();
    const out = payload(await run("docker-health", {}, 200));
    expect(Date.now() - started).toBeLessThan(4000);
    expect(out["docker"]).toMatchObject({ cli: true, daemon: false, problem: expect.stringMatching(/timed out/) });
  }, 20_000);

  it("is a finding when docker is not installed", async () => {
    await noDocker();
    expect(payload(await run("docker-health"))["docker"]).toEqual({ cli: false, problem: expect.stringContaining("not found") });
  });

  it("is a finding when docker answers something that is not JSON", async () => {
    await docker(`echo "hello"`);
    expect(payload(await run("docker-health"))["docker"]).toMatchObject({ cli: true, daemon: false, problem: expect.stringMatching(/unparseable/) });
  });
});

describe("docker-list", () => {
  const line = (n: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ ID: `c${n}`, Names: `gl-${n}`, Labels: `graphloom.run=run-${n},graphloom.op=op-${n},other=x`, CreatedAt: "2026-11-01 10:00:00 +0000 UTC", State: "exited", Status: "Exited (0) 2 days ago", ...extra });

  it("lists only GraphLoom-labelled containers with a fixed command", async () => {
    const fake = await docker(`cat <<'EOF'\n${line(1)}\n${line(2, { Size: "1.2kB (virtual 5MB)" })}\nEOF`);
    const out = payload(await run("docker-list"));
    expect(await readFile(fake.calls, "utf8")).toBe("ps -a --filter label=graphloom.run --format {{json .}}\n");
    expect(out["docker"]).toEqual({ available: true });
    expect(out["containers"]).toEqual([
      { id: "c1", name: "gl-1", run: "run-1", op: "op-1", createdAt: "2026-11-01 10:00:00 +0000 UTC", state: "exited", status: "Exited (0) 2 days ago" },
      { id: "c2", name: "gl-2", run: "run-2", op: "op-2", createdAt: "2026-11-01 10:00:00 +0000 UTC", state: "exited", status: "Exited (0) 2 days ago", size: "1.2kB (virtual 5MB)" },
    ]);
    expect(out["total"]).toBe(2);
    expect(out["observedAt"]).toBeTypeOf("string");
  });

  it("counts malformed lines and containers without the run label instead of guessing", async () => {
    await docker(`cat <<'EOF'\n${line(1)}\nnot json\n${line(2, { Labels: "other=x" })}\n[1]\nEOF`);
    const out = payload(await run("docker-list"));
    expect(out["containers"]).toHaveLength(1);
    expect(out["malformed"]).toBe(2);
    expect(out["unlabelled"]).toBe(1);
  });

  it("lists nothing when there are no containers", async () => {
    await docker(`true`);
    const out = payload(await run("docker-list"));
    expect(out).toMatchObject({ docker: { available: true }, containers: [], total: 0 });
  });

  it("is a finding when docker is missing, the daemon is down, or its output is all unparseable", async () => {
    await noDocker();
    expect(payload(await run("docker-list"))).toMatchObject({ docker: { available: false, problem: expect.stringContaining("not found") }, containers: [], total: 0 });
    await docker(`echo "Cannot connect to the Docker daemon" >&2; exit 1`);
    expect(payload(await run("docker-list"))["docker"]).toEqual({ available: false, problem: expect.stringContaining("Cannot connect") });
    await docker(`echo garbage; echo more garbage`);
    expect(payload(await run("docker-list"))["docker"]).toEqual({ available: false, problem: expect.stringMatching(/unparseable/) });
  });

  it("is a finding when docker hangs", async () => {
    await docker(`exec sleep 30`);
    expect(payload(await run("docker-list", {}, 600))["docker"]).toEqual({ available: false, problem: expect.stringMatching(/timed out/) });
  }, 20_000);

  it("bounds a long list to 16 KiB and states how many it left out", async () => {
    await docker(`i=0; while [ $i -lt 600 ]; do printf '{"ID":"c%s","Names":"gl-%s","Labels":"graphloom.run=run-%s,graphloom.op=op","CreatedAt":"t","State":"exited","Status":"s"}\\n' $i $i $i; i=$((i+1)); done`);
    const out = payload(await run("docker-list"));
    expect(out["total"]).toBe(600);
    expect(out["containers"].length).toBeLessThan(600);
    expect(out["truncated"]).toEqual({ containers: { total: 600, shown: out["containers"].length, omitted: 600 - out["containers"].length } });
    expect(out["containers"][0].id).toBe("c0");
  });
});

describe("run-inventory", () => {
  const BEFORE = "2026-11-01T00:00:00.000Z";
  const refused = (op: string, input: unknown) => checkExecutorInput(executor(op), input);
  const at = (minutes: number): string => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000).toISOString();
  const live = (n: number, over: Record<string, unknown> = {}) => ({
    id: `s-${String(n).padStart(5, "0")}`, runId: `hub-${n}`, state: "succeeded", acceptedAt: at(n), updatedAt: at(n + 1), input: { repoPath: "/r" }, ...over,
  });
  const entry = (n: number, over: Record<string, unknown> = {}) => ({
    archived: true, id: `a-${String(n).padStart(5, "0")}`, runId: `hub-a${n}`, repoPath: "/r", taskPath: "/t", requestDigest: "d", acceptedAt: at(n), settledAt: at(n + 1),
    archivedAt: at(n + 2), state: "failed", ...over,
  });
  const data = (submissions: Record<string, any>[] = [], archive: Record<string, any>[] = [], summaries: FakeHubData["summaries"] = {}): FakeHubData => ({ submissions, archive, summaries });
  const serve = (d: FakeHubData) => hub((r) => hubListReply(d, r.url));
  const ids = (out: Record<string, any>): string[] => out["entries"].map((e: any) => e.id);

  it("asks the hub once for its whole window (limit 10000, acceptance up to the cutoff, the states) and archives only for the archived scope", async () => {
    const fake = await serve(data([live(1)]));
    await run("run-inventory", { scope: "live", before: BEFORE, limit: 5 });
    await run("run-inventory", { scope: "archived", before: BEFORE, states: ["failed"] });
    expect(fake.requests).toHaveLength(2);
    const [first, second] = fake.requests.map((r) => new URL(`http://x${r.url}`));
    expect(fake.requests.map((r) => r.method)).toEqual(["GET", "GET"]);
    expect(first!.pathname).toBe("/v1/submissions");
    expect(first!.searchParams.get("limit")).toBe("10000");
    expect(first!.searchParams.get("until")).toBe(BEFORE);
    expect(first!.searchParams.getAll("state").sort()).toEqual(["canceled", "failed", "succeeded"]);
    expect(first!.searchParams.has("archived")).toBe(false);
    expect(second!.searchParams.get("archived")).toBe("true");
    expect(second!.searchParams.getAll("state")).toEqual(["failed"]);
  });

  it("pages the archived scope: notBefore keeps records at or after an instant (inclusive, so ties are not lost), echoes it, and refuses a bad one", async () => {
    await serve(data([], [entry(1), entry(2), entry(3), entry(4)]));
    const all = payload(await run("run-inventory", { scope: "archived", before: at(1_000), limit: 500 }));
    expect(ids(all)).toEqual(["a-00001", "a-00002", "a-00003", "a-00004"]);
    const from = all["entries"][2]["archivedAt"] as string;
    const page = payload(await run("run-inventory", { scope: "archived", before: at(1_000), notBefore: from, limit: 500 }));
    expect(ids(page)).toEqual(["a-00003", "a-00004"]);
    expect(page["notBefore"]).toBe(from);
    expect(page["counts"]).toEqual({ matched: 2, returned: 2 });
    expect(all).not.toHaveProperty("notBefore");
    expect(refused("run-inventory", { scope: "archived", before: BEFORE, notBefore: "yesterday" })).toMatch(/notBefore/);
  });

  it("orders entries that share a time by id in code-point order (not locale order), so a limit cut keeps the same subset a plan computes", async () => {
    const same = at(5);
    await serve(data([], [entry(1, { id: "s-a", archivedAt: same }), entry(2, { id: "s-B", archivedAt: same }), entry(3, { id: "s-C", archivedAt: same })]));
    const all = payload(await run("run-inventory", { scope: "archived", before: at(1_000), limit: 500 }));
    expect(ids(all)).toEqual(["s-B", "s-C", "s-a"]);
    const cut = payload(await run("run-inventory", { scope: "archived", before: at(1_000), limit: 2 }));
    expect(ids(cut)).toEqual(["s-B", "s-C"]);
  });

  it("maps a live submission to the facts the plan needs: terminal, drained, older than the cutoff, oldest first", async () => {
    await serve(data(
      [
        live(5, { launch: { id: "l", phase: "granted" } }),
        live(3, { input: { repoPath: "/r", rehearsal: { stopAt: "x" } }, state: "failed" }),
        live(4, { state: "running" }),
        live(2, { launch: null }),
        live(2000000, {}),
      ],
      [entry(1)],
      { "s-00002": { graph: "fix-graph", digest: "d", firstLine: "fix" }, "s-00003": { graph: "pr-review", digest: "d", firstLine: "x" } },
    ));
    const out = payload(await run("run-inventory", { scope: "live", before: BEFORE }));
    expect(new Date(out["observedAt"]).toISOString()).toBe(out["observedAt"]);
    expect(out["hub"]).toEqual({ reachable: true });
    expect(out["entries"]).toEqual([
      { id: "s-00002", runId: "hub-2", state: "succeeded", updatedAt: at(3), graph: "fix-graph", rehearsal: false, drained: true },
      { id: "s-00003", runId: "hub-3", state: "failed", updatedAt: at(4), graph: "pr-review", rehearsal: true, drained: true },
    ]);
    expect(out["counts"]).toEqual({ matched: 2, returned: 2 });
    expect(out["windowComplete"]).toBe(true);
    expect(out["truncated"]).toBeUndefined();
  });

  it("omits a graph the hub could not read instead of inventing one", async () => {
    await serve(data([live(1)]));
    expect(payload(await run("run-inventory", { scope: "live", before: BEFORE }))["entries"][0]).not.toHaveProperty("graph");
  });

  it("returns the oldest eligible submissions when the hub holds more than the executor's limit (3000 rows, oldest last in the hub's answer)", async () => {
    await serve(data(Array.from({ length: 3000 }, (_, n) => live(n))));
    const out = payload(await run("run-inventory", { scope: "live", before: at(1_000_000), limit: 100 }));
    expect(ids(out)).toEqual(Array.from({ length: 100 }, (_, n) => `s-${String(n).padStart(5, "0")}`));
    expect(out["counts"]).toEqual({ matched: 3000, returned: 100 });
    expect(out["windowComplete"]).toBe(true);
    expect(out["truncated"]).toMatchObject({ matched: 3000, returned: 100, reasons: ["limit"] });
  });

  it("says the hub's window may hide older rows when the hub matched more than it returned", async () => {
    const rows = Array.from({ length: 10_050 }, (_, n) => ({ id: `s-${String(n).padStart(5, "0")}`, runId: `r${n}`, state: "succeeded", acceptedAt: at(n), updatedAt: at(n), input: { repoPath: "/r" } }));
    await serve(data(rows));
    const out = payload(await run("run-inventory", { scope: "live", before: at(1_000_000), limit: 3 }));
    // The hub's newest 10,000 are all it shows: the 50 oldest are beyond its window, so the oldest visible is s-00050.
    expect(ids(out)).toEqual(["s-00050", "s-00051", "s-00052"]);
    expect(out["windowComplete"]).toBe(false);
    expect(out["hubWindow"]).toEqual({ matched: 10_050, returned: 10_000 });
  });

  it("never returns a purged archive entry and a purged entry takes no slot", async () => {
    const purged = Array.from({ length: 150 }, (_, n) => entry(n, { purgedAt: "2026-10-30T00:00:00.000Z", state: "succeeded" }));
    const fresh = [200, 201, 202, 203, 204].map((n) => entry(n, { state: "succeeded" }));
    await serve(data([], [...purged, ...fresh]));
    const out = payload(await run("run-inventory", { scope: "archived", before: BEFORE, limit: 3 }));
    expect(ids(out)).toEqual(["a-00200", "a-00201", "a-00202"]);
    expect(out["entries"].every((e: any) => !("purgedAt" in e))).toBe(true);
    expect(out["counts"]).toEqual({ matched: 5, returned: 3 });
    expect(out["entries"][0]).toEqual({ id: "a-00200", runId: "hub-a200", archivedAt: at(202), state: "succeeded", rehearsal: false });
  });

  it("filters archived entries by final state, rehearsal and graph, and by archivedAt strictly before the cutoff", async () => {
    await serve(data([], [
      entry(1, { state: "succeeded", graph: "fix-graph" }),
      entry(2, { state: "failed", graph: "pr-review", rehearsal: { stopAt: "x" } }),
      entry(3, { state: "succeeded", graph: "hub-janitor" }),
      entry(4, { state: "canceled" }),
      entry(5, { state: "succeeded", archivedAt: BEFORE }),
    ]));
    const q = async (extra: Record<string, unknown>) => ids(payload(await run("run-inventory", { scope: "archived", before: BEFORE, ...extra })));
    expect(await q({})).toEqual(["a-00001", "a-00002", "a-00003", "a-00004"]);
    expect(await q({ states: ["succeeded"] })).toEqual(["a-00001", "a-00003"]);
    expect(await q({ rehearsal: true })).toEqual(["a-00002"]);
    expect(await q({ rehearsal: false })).toEqual(["a-00001", "a-00003", "a-00004"]);
    expect(await q({ graph: "fix-graph" })).toEqual(["a-00001"]);
    expect(await q({ notGraph: "fix-graph" })).toEqual(["a-00002", "a-00003", "a-00004"]);
  });

  describe("runs the archive index dropped and purges the hub refused before", () => {
    const at = (day: number) => `2026-08-${String(day).padStart(2, "0")}T00:00:00.000Z`;
    const entry = (name: string, day: number) => ({ archived: true, id: name, runId: `run-${name}`, state: "succeeded", acceptedAt: "2026-07-01T00:00:00.000Z", archivedAt: at(day), settledAt: at(day), repoPath: "/r", taskPath: "/t", requestDigest: "d" });
    const data: FakeHubData = {
      submissions: [], archive: [entry("s-a", 3), entry("s-b", 4)],
      unpurged: { total: 9, refused: [{ id: "s-a", reason: "dirty" }, { id: "s-old", reason: "dirty" }], unindexed: [{ id: "s-older", runId: "run-older", archivedBy: at(1) }, { id: "s-old", runId: "run-old", archivedBy: at(2) }, { id: "s-late", runId: "run-late", archivedBy: at(10) }] },
    };
    const list = async (input: Record<string, unknown> = {}) => payload(await run("run-inventory", { scope: "archived", before: at(10), ...input }));
    const names = (out: Record<string, any>) => out["entries"].map((e: { id: string }) => e.id);

    it("lists dropped runs among the others only when asked, by the time they were archived at or before, with what is not purged in all", async () => {
      await hub((r) => hubListReply(data, r.url));
      const out = await list({ unindexed: true });
      expect(names(out)).toEqual(["s-older", "s-old", "s-a", "s-b"]);
      expect(out["entries"][0]).toEqual({ id: "s-older", runId: "run-older", archivedAt: at(1), state: "unknown", rehearsal: false, unindexed: true });
      expect(out["unpurged"]).toEqual({ total: 9, refused: 2, reasons: [{ reason: "dirty", count: 2 }], unindexed: 3 });
      expect(names(await list({ unindexed: true, notBefore: at(2) }))).toEqual(["s-old", "s-a", "s-b"]);
      expect(names(await list({ unindexed: true, notBefore: at(2), afterId: "s-old" }))).toEqual(["s-a", "s-b"]);
      expect(names(await list({ unindexed: true, notBefore: at(2), afterId: "s-olc" }))).toEqual(["s-old", "s-a", "s-b"]);
      expect(names(await list())).toEqual(["s-a", "s-b"]);
    });

    it("leaves out the refused ones, counting them, or lists only those", async () => {
      await hub((r) => hubListReply(data, r.url));
      const others = await list({ unindexed: true, purgeRefused: false });
      expect(names(others)).toEqual(["s-older", "s-b"]);
      expect(others["counts"]).toEqual({ matched: 2, returned: 2, refused: 2 });
      expect(names(await list({ unindexed: true, purgeRefused: true }))).toEqual(["s-old", "s-a"]);
    });

    it("asks a hub older than the question again without it: every indexed run, none refused", async () => {
      const fake = await hub((r) => hubListReply({ submissions: [], archive: data.archive }, r.url));
      const out = await list({ unindexed: true, purgeRefused: false });
      expect(names(out)).toEqual(["s-a", "s-b"]);
      expect(out["counts"]).toEqual({ matched: 2, returned: 2, refused: 0 });
      expect(out).not.toHaveProperty("unpurged");
      expect(fake.requests).toHaveLength(2);
    });

    it("refuses either on live runs, and dropped runs with a filter on what is not known of them", () => {
      const refused = (input: unknown) => checkExecutorInput(executor("run-inventory"), input);
      expect(refused({ scope: "live", before: at(10), unindexed: true })).toMatch(/unindexed: only with scope archived/);
      expect(refused({ scope: "archived", before: at(10), afterId: "s-1" })).toMatch(/afterId: only with notBefore/);
      expect(refused({ scope: "live", before: at(10), purgeRefused: false })).toMatch(/purgeRefused: only with scope archived/);
      for (const extra of [{ states: ["failed"] }, { graph: "hello" }, { notGraph: "hello" }, { rehearsal: false }]) expect(refused({ scope: "archived", before: at(10), unindexed: true, ...extra }), JSON.stringify(extra)).toMatch(/unindexed: only with every state/);
    });
  });

  it("filters live submissions by state, rehearsal, graph and notGraph", async () => {
    await serve(data(
      [
        live(1, { state: "succeeded" }),
        live(2, { state: "failed" }),
        live(3, { state: "canceled", input: { repoPath: "/r", rehearsal: {} } }),
        live(4, { state: "succeeded", input: { repoPath: "/r", rehearsal: {} } }),
      ],
      [],
      { "s-00001": { graph: "fix-graph" }, "s-00002": { graph: "hub-janitor" }, "s-00003": { graph: "hub-janitor" }, "s-00004": { graph: "fix-graph" } },
    ));
    const q = async (extra: Record<string, unknown>) => ids(payload(await run("run-inventory", { scope: "live", before: BEFORE, ...extra })));
    expect(await q({})).toEqual(["s-00001", "s-00002", "s-00003", "s-00004"]);
    expect(await q({ states: ["succeeded"] })).toEqual(["s-00001", "s-00004"]);
    expect(await q({ states: ["failed", "canceled"] })).toEqual(["s-00002", "s-00003"]);
    expect(await q({ rehearsal: true })).toEqual(["s-00003", "s-00004"]);
    expect(await q({ rehearsal: false })).toEqual(["s-00001", "s-00002"]);
    expect(await q({ graph: "hub-janitor" })).toEqual(["s-00002", "s-00003"]);
    expect(await q({ notGraph: "hub-janitor" })).toEqual(["s-00001", "s-00004"]);
    expect(await q({ notGraph: "hub-janitor", rehearsal: true, states: ["succeeded"] })).toEqual(["s-00004"]);
  });

  it("excludes a submission whose update is exactly at the cutoff, and one a launch still holds", async () => {
    await serve(data([live(1, { updatedAt: BEFORE }), live(2, { updatedAt: "2026-10-31T23:59:59.999Z" }), live(3, { launch: { id: "l" } })]));
    expect(ids(payload(await run("run-inventory", { scope: "live", before: BEFORE })))).toEqual(["s-00002"]);
  });

  it("does not let young failed runs displace an eligible old succeeded run", async () => {
    const young = Array.from({ length: 300 }, (_, n) => live(100 + n, { state: "failed", updatedAt: "2026-11-20T00:00:00.000Z" }));
    await serve(data([live(1, { state: "succeeded" }), ...young]));
    expect(ids(payload(await run("run-inventory", { scope: "live", before: BEFORE, states: ["succeeded"], limit: 5 })))).toEqual(["s-00001"]);
    expect(ids(payload(await run("run-inventory", { scope: "live", before: BEFORE, limit: 5 })))).toEqual(["s-00001"]);
  });

  it("reports a cut for size when the entries do not fit 16 KiB, keeping the oldest", async () => {
    await serve(data(Array.from({ length: 500 }, (_, n) => live(n, { runId: `hub-${"x".repeat(60)}-${n}` })), [], Object.fromEntries(Array.from({ length: 500 }, (_, n) => [`s-${String(n).padStart(5, "0")}`, { graph: "a-long-graph-name" }]))));
    const out = payload(await run("run-inventory", { scope: "live", before: BEFORE, limit: 500 }));
    const returned = out["entries"].length;
    expect(returned).toBeGreaterThan(0);
    expect(returned).toBeLessThan(500);
    expect(ids(out)).toEqual(Array.from({ length: returned }, (_, n) => `s-${String(n).padStart(5, "0")}`));
    expect(out["counts"]).toEqual({ matched: 500, returned });
    expect(out["truncated"]).toEqual({ matched: 500, returned, reasons: ["size"] });
  });

  it("refuses inputs the schema does not allow", () => {
    const ok = { scope: "live", before: BEFORE };
    expect(refused("run-inventory", ok)).toBeUndefined();
    expect(refused("run-inventory", { scope: "archived", before: "2026-11-01T00:00:00Z", states: ["succeeded", "failed"], rehearsal: false, graph: "g", notGraph: "h", limit: 500 })).toBeUndefined();
    expect(refused("run-inventory", {})).toMatch(/scope|before/);
    expect(refused("run-inventory", { scope: "live" })).toMatch(/before/);
    expect(refused("run-inventory", { before: BEFORE })).toMatch(/scope/);
    expect(refused("run-inventory", { ...ok, scope: "both" })).toMatch(/scope|schema validation/);
    for (const before of ["yesterday", "2026-11-01", "2026-11-01T00:00:00+02:00", "2026-13-45T00:00:00Z", "2026-02-30T00:00:00Z", 5, null]) expect(refused("run-inventory", { ...ok, before }), String(before)).toBeDefined();
    for (const limit of [0, 501, 1.5, "10", -1, null]) expect(refused("run-inventory", { ...ok, limit }), String(limit)).toMatch(/schema validation/);
    expect(refused("run-inventory", { ...ok, limit: 500 })).toBeUndefined();
    expect(refused("run-inventory", { ...ok, limit: 1 })).toBeUndefined();
    expect(refused("run-inventory", { ...ok, archived: false })).toMatch(/archived/);
    expect(refused("run-inventory", { ...ok, states: ["running"] })).toMatch(/schema validation/);
    expect(refused("run-inventory", { ...ok, states: [] })).toMatch(/schema validation/);
    expect(refused("run-inventory", { ...ok, states: ["failed", "failed"] })).toBeDefined();
    expect(refused("run-inventory", { ...ok, rehearsal: "yes" })).toMatch(/schema validation/);
    expect(refused("run-inventory", { ...ok, graph: "" })).toMatch(/schema validation/);
  });

  it("is a finding when the hub is unreachable or its reply is unusable, and a failed result when the hub refuses the query", async () => {
    const input = { scope: "live", before: BEFORE };
    expect(payload(await run("run-inventory", input))).toMatchObject({ hub: { reachable: false }, entries: [], windowComplete: false });
    await hub(() => ({ body: { nothing: true } }));
    expect(payload(await run("run-inventory", input))["hub"].problem).toMatch(/unexpected/);
    await hub(() => ({ status: 503, body: { error: "closing" } }));
    expect(payload(await run("run-inventory", input))["hub"]).toEqual({ reachable: true, problem: "hub answered 503: closing" });
    await hub(() => ({ status: 400, body: { error: "limit must be an integer from 1 to 10000" } }));
    const result = await run("run-inventory", input);
    expect(result.status).toBe("failed");
    expect(result.evidence).toBeUndefined();
    expect(result.summary).toMatch(/400.*limit must be an integer/);
  });

  it("caps an oversized reply", async () => {
    await hub(() => ({ raw: Buffer.alloc(25 * 1024 * 1024, 0x61) }));
    expect(payload(await run("run-inventory", { scope: "live", before: BEFORE }))["hub"]).toEqual({ reachable: true, problem: expect.stringMatching(/exceeds/) });
  });
});

describe("hub-purge-preview", () => {
  it("asks for a dry run per id, never a purge, and reports each outcome and its bytes", async () => {
    const fake = await hub((r) => {
      if (r.url === "/v1/submissions/a-1/purge") return { body: { id: "a-1", runId: "hub-a1", stateDir: "/h/runs/hub-a1", worktreePath: "/w", branch: "graphloom/hub-a1", bytes: 1000, dryRun: true } };
      if (r.url === "/v1/submissions/a-2/purge") return { body: { id: "a-2", runId: "hub-a2", stateDir: "/h/runs/hub-a2", bytes: 0, dryRun: true, alreadyPurged: true } };
      if (r.url === "/v1/submissions/s-3/purge") return { status: 409, body: { error: "submission s-3 is running, not archived: hub purge removes only archived submissions' run files" } };
      return { status: 404, body: { error: "unknown hub submission" } };
    });
    const out = payload(await run("hub-purge-preview", { ids: ["a-1", "a-2", "s-3", "z-4"] }));
    expect(fake.requests.map((r) => [r.method, r.url, r.body])).toEqual(
      ["a-1", "a-2", "s-3", "z-4"].map((i) => ["POST", `/v1/submissions/${i}/purge`, { dryRun: true }]),
    );
    expect(out["hub"]).toEqual({ reachable: true });
    expect(out["items"]).toEqual([
      { id: "a-1", outcome: "would-remove", runId: "hub-a1", bytes: 1000, worktree: true },
      { id: "a-2", outcome: "already-purged", runId: "hub-a2", bytes: 0, worktree: false },
      { id: "s-3", outcome: "refused", status: 409, reason: expect.stringContaining("not archived") },
      { id: "z-4", outcome: "refused", status: 404, reason: "unknown hub submission" },
    ]);
    expect(out["totalBytes"]).toBe(1000);
    expect(out["notAttempted"]).toBe(0);
  });

  it("reports what the real hub's dry run refuses (a dirty worktree, extra commits, a live controller) with the janitor's own advice, not the hub's `pass force`", async () => {
    const refusals: Record<string, string> = {
      "a-1": "cannot delete run hub-a1: its worktree has uncommitted changes (GREETING.txt); pass force to discard them",
      "a-2": "cannot delete run hub-a2: branch graphloom/hub-a2 has 1 commit(s) beyond the pinned head; pass force to discard them",
      "a-3": "cannot delete run hub-a3: it is owned by live controller pid 4242; stop it first",
    };
    await hub((r) => {
      const id = r.url.split("/")[3]!;
      return refusals[id] !== undefined ? { status: 409, body: { error: refusals[id] } } : { body: { id, runId: `hub-${id}`, bytes: 5, dryRun: true } };
    });
    const out = payload(await run("hub-purge-preview", { ids: ["a-1", "a-2", "a-3", "a-4"] }));
    const items = out["items"] as Array<Record<string, any>>;
    expect(items.map((i) => [i["id"], i["outcome"], i["status"]])).toEqual([["a-1", "refused", 409], ["a-2", "refused", 409], ["a-3", "refused", 409], ["a-4", "would-remove", undefined]]);
    expect(items[0]!["reason"]).toBe("cannot delete run hub-a1: its worktree has uncommitted changes (GREETING.txt); the janitor never forces");
    expect(items[1]!["reason"]).toContain("beyond the pinned head; the janitor never forces");
    expect(items[2]!["reason"]).toContain("live controller pid 4242");
    expect(JSON.stringify(out)).not.toMatch(/pass force/);
  });

  it("a 5xx answer (a hub shutting down) is not a refusal: the hub is the finding, nothing is blocked, the rest are not asked about", async () => {
    await hub((r) => (r.url.includes("/a-2/") ? { status: 503, body: { error: "hub is shutting down" } } : { body: { id: r.url.split("/")[3], runId: "r", bytes: 1, dryRun: true } }));
    const out = payload(await run("hub-purge-preview", { ids: ["a-1", "a-2", "a-3"] }));
    expect(out["items"].map((i: any) => [i.id, i.outcome])).toEqual([["a-1", "would-remove"]]);
    expect(out["hub"].problem).toMatch(/shutting down|503/);
    expect(out["notAttempted"]).toBe(2);
  });

  it("stops at the first unreachable answer and says how many ids it did not ask about", async () => {
    await hub(() => ({ raw: "{broken" }));
    const out = payload(await run("hub-purge-preview", { ids: ["a-1", "a-2", "a-3"] }));
    expect(out["hub"].problem).toMatch(/not valid JSON/);
    expect(out["items"]).toEqual([]);
    expect(out["notAttempted"]).toBe(3);
  });

  it("reports one slow dry run as refused and timed out, and still asks about the rest while there is time", async () => {
    await hub((r) => {
      if (r.url === "/v1/submissions/a-2/purge") return { hang: true };
      const id = r.url.split("/")[3]!;
      return { body: { id, runId: `hub-${id}`, bytes: 10, dryRun: true } };
    });
    const out = payload(await run("hub-purge-preview", { ids: ["a-1", "a-2", "a-3"] }, 2000));
    expect(out["hub"]).toEqual({ reachable: true });
    expect(out["items"]).toEqual([
      { id: "a-1", outcome: "would-remove", runId: "hub-a-1", bytes: 10, worktree: false },
      { id: "a-2", outcome: "refused", timedOut: true, reason: expect.stringMatching(/timed out/) },
      { id: "a-3", outcome: "would-remove", runId: "hub-a-3", bytes: 10, worktree: false },
    ]);
    expect(out["notAttempted"]).toBe(0);
    expect(out["totalBytes"]).toBe(20);
  });

  it("is a finding when the socket variable is unset", async () => {
    const out = payload(await run("hub-purge-preview", { ids: ["a-1"] }));
    expect(out["hub"]).toEqual({ reachable: false, problem: expect.stringContaining(HUB_SOCKET_ENV) });
    expect(out["notAttempted"]).toBe(1);
  });

  it("treats a dry run reply that is not a purge report as a refusal for that id", async () => {
    await hub(() => ({ body: { id: "a-1" } }));
    const out = payload(await run("hub-purge-preview", { ids: ["a-1"] }));
    expect(out["items"]).toEqual([{ id: "a-1", outcome: "refused", reason: expect.stringMatching(/unexpected/) }]);
  });
});

describe("a failed execute", () => {
  it("is returned for a malformed input that reached execute anyway, never thrown", async () => {
    const result = (await executor("run-inventory").execute({ scope: "live", before: "2026-11-01T00:00:00.000Z", limit: "many" } as never, ctx)) as Result;
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/limit/);
  });
});
