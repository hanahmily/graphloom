// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REHEARSAL_ONLY_ENV, REHEARSAL_SCENARIO_ENV } from "@graphloom/sdk";
import { HUB_MAINTENANCE_EXECUTOR_IDS, HUB_SOCKET_ENV, hubMaintenanceRehearsalModule } from "@graphloom/executor-hub-maintenance";
import { startFakeHub, type FakeHub } from "@graphloom/executor-hub-maintenance/testing";
import { createCliRunner } from "../dist/cli-runner.js";
import { parseRunnerConfig } from "../src/runner-config.js";

// The runner grant for the hub maintenance package: served only on hubMaintenance.allowUnrestricted,
// never built into the runner otherwise, and always the stand-in in a rehearsal.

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

  it("serves every read executor on hubMaintenance.allowUnrestricted, and runs one against the hub's socket", async () => {
    const hub = await fakeHub();
    const runner = createCliRunner(parseRunnerConfig({ ...BASE, hubMaintenance: { allowUnrestricted: true } }), {});
    const described = (await runner.describeExecutors!()).filter((e) => e.id.startsWith("graphloom.hub-maintenance/"));
    expect(described.map((e) => e.id).sort()).toEqual([...HUB_MAINTENANCE_EXECUTOR_IDS].sort());
    for (const executor of described) expect(executor).toMatchObject({ effect: "read", effectGranted: true });

    const health = await job(runner, HEALTH);
    expect(health.status).toBe("ok");
    expect(health.evidence?.[0]?.payload).toMatchObject({ hubMaintenance: { operation: "hub-health", hub: { reachable: true, hubId: "h-test", counts: { succeeded: 3 } } } });
    const inventory = await job(runner, INVENTORY, { scope: "live", before: "2026-11-01T00:00:00.000Z", limit: 10 });
    expect(inventory.evidence?.[0]?.payload).toMatchObject({ hubMaintenance: { operation: "run-inventory", hub: { reachable: true }, entries: [], windowComplete: true } });
    expect(hub.requests.map((r) => r.url.split("?")[0])).toEqual(["/v1/health", "/v1/submissions"]);
  });

  it("refuses an input the executor's schema refuses, before running it", async () => {
    await fakeHub();
    const runner = createCliRunner(parseRunnerConfig({ ...BASE, hubMaintenance: { allowUnrestricted: true } }), {});
    const result = await job(runner, INVENTORY, { scope: "live", before: "2026-11-01T00:00:00.000Z", limit: 5000 });
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/schema validation/);
  });

  it("grants reads only, also with allowWrites (no write executor exists yet)", async () => {
    const runner = createCliRunner(parseRunnerConfig({ ...BASE, hubMaintenance: { allowUnrestricted: true, allowWrites: true } }), {});
    const effects = (await runner.describeExecutors!()).filter((e) => e.id.startsWith("graphloom.hub-maintenance/")).map((e) => e.effect);
    expect(new Set(effects)).toEqual(new Set(["read"]));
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
    expect(hub.requests).toEqual([]);
  });
});
