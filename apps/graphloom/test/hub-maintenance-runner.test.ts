// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REHEARSAL_ONLY_ENV, REHEARSAL_SCENARIO_ENV } from "@graphloom/sdk";
import { HUB_MAINTENANCE_EXECUTOR_IDS, HUB_MAINTENANCE_READ_EXECUTOR_IDS, HUB_MAINTENANCE_WRITE_EXECUTOR_IDS, HUB_SOCKET_ENV, hubMaintenanceRehearsalModule } from "@graphloom/executor-hub-maintenance";
import { fakeArchiveEntry, fakeHubModel, fakeSubmission, startFakeHub, type FakeHub } from "@graphloom/executor-hub-maintenance/testing";
import { createCliRunner } from "../dist/cli-runner.js";
import { parseRunnerConfig } from "../src/runner-config.js";

// The runner grant for the hub maintenance package: the read executors only on hubMaintenance.allowUnrestricted,
// the write executors only with hubMaintenance.allowWrites too, never built into the runner otherwise,
// and always the stand-in (all ids, no grant) in a rehearsal.

const dirs: string[] = [];
const hubs: FakeHub[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const hub of hubs.splice(0)) await hub.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const BASE = { harness: "pi", allowUnrestricted: true };
const HEALTH = "graphloom.hub-maintenance/hub-health";
const INVENTORY = "graphloom.hub-maintenance/run-inventory";

async function workdir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-hm-runner-"));
  dirs.push(dir);
  return dir;
}

async function fakeHub(): Promise<FakeHub> {
  const hub = await startFakeHub((request) =>
    request.url.startsWith("/v1/health")
      ? { body: { hubId: "h-test", maxConcurrentRuns: 2, occupiedSlots: 0, counts: { succeeded: 3 }, submissions: [] } }
      : { body: { submissions: [], archived: [], matched: 0 } },
  );
  hubs.push(hub);
  vi.stubEnv(HUB_SOCKET_ENV, hub.socket);
  return hub;
}

async function job(runner: ReturnType<typeof createCliRunner>, executorId: string, input: unknown = {}) {
  const dir = await workdir();
  return runner.runJob(
    { stageId: "inspect", kind: "command", purpose: "check", instruction: "hub maintenance", readOnly: true, executor: { id: executorId, version: "1" }, input },
    { runId: "direct", operationId: `op-${executorId.split("/")[1]}`, generation: 1, worktreePath: dir, artifactDir: dir },
  );
}

describe("hub maintenance runner grant", () => {
  for (const [name, hubMaintenance] of [
    ["absent", undefined],
    ["present without allowUnrestricted", {}],
    ["allowUnrestricted false", { allowUnrestricted: false }],
  ] as const) {
    it(`does not serve the executors when hubMaintenance is ${name}, and a job for one fails as unserved`, async () => {
      const hub = await fakeHub();
      const runner = createCliRunner(parseRunnerConfig({ ...BASE, ...(hubMaintenance !== undefined ? { hubMaintenance } : {}) }), {});
      const ids = (await runner.describeExecutors!()).map((e) => e.id);
      expect(ids.filter((id) => id.startsWith("graphloom.hub-maintenance/"))).toEqual([]);
      const result = await job(runner, HEALTH);
      expect(result.status).toBe("failed");
      expect(result.summary).toMatch(/does not serve executor graphloom\.hub-maintenance\/hub-health/);
      // The operator is told which grant is missing, and nothing about the host.
      expect(result.summary).toBe("CLI runner does not serve executor graphloom.hub-maintenance/hub-health: set hubMaintenance.allowUnrestricted to true in the runner config to serve the hub maintenance executors");
      expect(hub.requests).toEqual([]);
    });
  }

  it("serves the read executors alone on hubMaintenance.allowUnrestricted, and runs one against the hub's socket", async () => {
    const hub = await fakeHub();
    const runner = createCliRunner(parseRunnerConfig({ ...BASE, hubMaintenance: { allowUnrestricted: true } }), {});
    const described = (await runner.describeExecutors!()).filter((e) => e.id.startsWith("graphloom.hub-maintenance/"));
    expect(described.map((e) => e.id).sort()).toEqual([...HUB_MAINTENANCE_READ_EXECUTOR_IDS].sort());
    for (const executor of described) expect(executor).toMatchObject({ effect: "read", effectGranted: true });

    const health = await job(runner, HEALTH);
    expect(health.status).toBe("ok");
    expect(health.evidence?.[0]?.payload).toMatchObject({ hubMaintenance: { operation: "hub-health", hub: { reachable: true, hubId: "h-test", counts: { succeeded: 3 } } } });
    const inventory = await job(runner, INVENTORY, { scope: "live", before: "2026-11-01T00:00:00.000Z", limit: 10 });
    expect(inventory.evidence?.[0]?.payload).toMatchObject({ hubMaintenance: { operation: "run-inventory", hub: { reachable: true }, entries: [], windowComplete: true } });
    expect(hub.requests.map((r) => r.url.split("?")[0])).toEqual(["/v1/health", "/v1/submissions"]);
  });

  it("serves run-lookup on the read grant alone and answers from the hub, through the real runner", async () => {
    const model = { submissions: [fakeSubmission({ id: "s-1", state: "succeeded", updatedAt: "2026-11-01T10:00:00.000Z" })], archive: [fakeArchiveEntry({ id: "s-0", state: "failed", archivedAt: "2026-11-02T00:00:00.000Z", purgedAt: "2026-11-03T00:00:00.000Z" })] };
    const hub = await startFakeHub(fakeHubModel(model));
    hubs.push(hub);
    vi.stubEnv(HUB_SOCKET_ENV, hub.socket);
    const runner = createCliRunner(parseRunnerConfig({ ...BASE, hubMaintenance: { allowUnrestricted: true } }), {});
    const lookup = (await runner.describeExecutors!()).find((e) => e.id === "graphloom.hub-maintenance/run-lookup");
    expect(lookup).toMatchObject({ effect: "read", effectGranted: true });
    const result = await job(runner, "graphloom.hub-maintenance/run-lookup", { runIds: ["run-s-1", "run-s-0", "run-nobody"] });
    expect(result.status).toBe("ok");
    expect(result.evidence?.[0]?.payload).toMatchObject({ hubMaintenance: { operation: "run-lookup", hub: { reachable: true }, items: [{ runId: "run-s-1", state: "live-terminal-drained" }, { runId: "run-s-0", state: "purged" }, { runId: "run-nobody", state: "unknown", known: false }] } });
  });

  it("refuses an input the executor's schema refuses, before running it", async () => {
    await fakeHub();
    const runner = createCliRunner(parseRunnerConfig({ ...BASE, hubMaintenance: { allowUnrestricted: true } }), {});
    const result = await job(runner, INVENTORY, { scope: "live", before: "2026-11-01T00:00:00.000Z", limit: 5000 });
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/schema validation/);
  });

  it("with only the read grant the write ids are NOT served, and a job naming one fails naming hubMaintenance.allowWrites", async () => {
    const hub = await fakeHub();
    const runner = createCliRunner(parseRunnerConfig({ ...BASE, hubMaintenance: { allowUnrestricted: true } }), {});
    const ids = (await runner.describeExecutors!()).map((e) => e.id);
    for (const writeId of HUB_MAINTENANCE_WRITE_EXECUTOR_IDS) {
      expect(ids).not.toContain(writeId);
      const result = await job(runner, writeId, writeId.endsWith("docker-remove") ? { ids: ["c1"] } : { items: [] });
      expect(result.status).toBe("failed");
      expect(result.summary).toBe(`CLI runner does not serve executor ${writeId}: set hubMaintenance.allowWrites to true in the runner config to serve the hub maintenance write executors (hub-archive, hub-purge, docker-remove)`);
    }
    expect(hub.requests).toEqual([]);
    // The read executors still work.
    expect((await job(runner, HEALTH)).status).toBe("ok");
  });

  it("with no grant a write id's message names hubMaintenance.allowUnrestricted, the first grant it needs", async () => {
    const runner = createCliRunner(parseRunnerConfig(BASE), {});
    const result = await job(runner, "graphloom.hub-maintenance/hub-archive", { items: [] });
    expect(result.summary).toMatch(/set hubMaintenance\.allowUnrestricted to true/);
  });

  it("with the read and write grants serves every id, the three writes as granted write executors, and runs one through to the hub", async () => {
    const model = { submissions: [fakeSubmission({ id: "s-1", state: "succeeded", updatedAt: "2026-11-01T10:00:00.000Z" })], archive: [fakeArchiveEntry({ id: "s-0", state: "failed", archivedAt: "2026-11-02T00:00:00.000Z" })] };
    const hub = await startFakeHub(fakeHubModel(model));
    hubs.push(hub);
    vi.stubEnv(HUB_SOCKET_ENV, hub.socket);
    const runner = createCliRunner(parseRunnerConfig({ ...BASE, hubMaintenance: { allowUnrestricted: true, allowWrites: true } }), {});
    const described = (await runner.describeExecutors!()).filter((e) => e.id.startsWith("graphloom.hub-maintenance/"));
    expect(described.map((e) => e.id).sort()).toEqual([...HUB_MAINTENANCE_EXECUTOR_IDS].sort());
    for (const executor of described) {
      expect(executor).toMatchObject({ effect: (HUB_MAINTENANCE_WRITE_EXECUTOR_IDS as readonly string[]).includes(executor.id) ? "write" : "read", effectGranted: true });
    }
    const archived = await job(runner, "graphloom.hub-maintenance/hub-archive", { items: [{ id: "s-1", expectState: "succeeded", expectUpdatedAt: "2026-11-01T10:00:00.000Z" }] });
    expect(archived.status).toBe("ok");
    expect(archived.evidence?.[0]?.payload).toMatchObject({ hubMaintenance: { operation: "hub-archive", counts: { archived: 1 } } });
    expect(model.archive.map((entry) => entry.id).sort()).toEqual(["s-0", "s-1"]);
  });

  it("reports a missing hub socket as a finding, not a failed job", async () => {
    vi.stubEnv(HUB_SOCKET_ENV, "");
    const runner = createCliRunner(parseRunnerConfig({ ...BASE, hubMaintenance: { allowUnrestricted: true } }), {});
    const result = await job(runner, HEALTH);
    expect(result.status).toBe("ok");
    expect(result.evidence?.[0]?.payload).toMatchObject({ hubMaintenance: { hub: { reachable: false } } });
  });

  it("serves the stand-in with no grant, replaying the scenario and never asking the hub", async () => {
    const hub = await fakeHub();
    for (const name of REHEARSAL_ONLY_ENV) vi.stubEnv(name, undefined);
    const dir = await workdir();
    const scenario = path.join(dir, "scenario.json");
    await writeFile(scenario, JSON.stringify({ results: {}, reads: { [HEALTH]: [{ operation: "hub-health", hub: { reachable: true, hubId: "scripted" } }] }, expect: { status: "succeeded" } }));
    vi.stubEnv(REHEARSAL_SCENARIO_ENV, scenario);
    const runner = createCliRunner(parseRunnerConfig(BASE), {}, {}, undefined, undefined, undefined, hubMaintenanceRehearsalModule);
    expect((await runner.describeExecutors!()).filter((e) => e.id.startsWith("graphloom.hub-maintenance/")).map((e) => e.id).sort()).toEqual([...HUB_MAINTENANCE_EXECUTOR_IDS].sort());
    const result = await job(runner, HEALTH);
    expect(result.status).toBe("ok");
    expect(result.evidence?.[0]?.payload).toEqual({ hubMaintenance: { operation: "hub-health", hub: { reachable: true, hubId: "scripted" } } });
    // A write id is served from the scenario too, with no grant, and never reaches the hub.
    const archiveId = "graphloom.hub-maintenance/hub-archive";
    await writeFile(scenario, JSON.stringify({ results: {}, reads: { [archiveId]: [{ operation: "hub-archive", counts: { archived: 1 } }] }, expect: { status: "succeeded" } }));
    const archived = await job(runner, archiveId, { items: [{ id: "s-1", expectState: "succeeded", expectUpdatedAt: "2026-11-01T10:00:00Z" }] });
    expect(archived.status).toBe("ok");
    expect(archived.evidence?.[0]?.payload).toEqual({ hubMaintenance: { operation: "hub-archive", counts: { archived: 1 } } });
    expect(hub.requests).toEqual([]);
  });
});
