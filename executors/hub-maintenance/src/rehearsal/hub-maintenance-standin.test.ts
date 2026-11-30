// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkExecutorInput,
  readUnverifiedReads,
  REHEARSAL_ONLY_ENV,
  REHEARSAL_SCENARIO_ENV,
  resetRehearsalScenarioCache,
  type ExecutorContext,
  type RehearsalScenario,
} from "@graphloom/sdk";
import { executors as realExecutors } from "../executors.js";
import { HUB_MAINTENANCE_EXECUTOR_IDS, HUB_MAINTENANCE_WRITE_EXECUTOR_IDS, HUB_SOCKET_ENV, HUB_STATE_ENV } from "../package.js";
import { startFakeHub, writeFakeDocker } from "../testing/fakes.js";
import { executors } from "./hub-maintenance-standin.js";

const INVENTORY = "graphloom.hub-maintenance/run-inventory";

let dir: string;
let scenarioFile: string;
let ctx: ExecutorContext;

beforeEach(async () => {
  for (const name of REHEARSAL_ONLY_ENV) vi.stubEnv(name, undefined);
  resetRehearsalScenarioCache();
  dir = await mkdtemp(path.join(os.tmpdir(), "gl-hm-rehearsal-"));
  scenarioFile = path.join(dir, "scenario.json");
  ctx = { runId: "r1", operationId: "op-1", generation: 1, worktreePath: dir, artifactDir: path.join(dir, ".artifacts") };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resetRehearsalScenarioCache();
  await rm(dir, { recursive: true, force: true });
});

async function withScenario(scenario: RehearsalScenario): Promise<void> {
  await writeFile(scenarioFile, JSON.stringify(scenario), "utf8");
  vi.stubEnv(REHEARSAL_SCENARIO_ENV, scenarioFile);
}

function executor(id: string) {
  const found = executors.find((e) => e.id === id);
  if (found === undefined) throw new Error(`stand-in declares no executor ${id}`);
  return found;
}

describe("hub maintenance rehearsal stand-in", () => {
  it("declares every id of the real module with its id, version, effect and input checks", () => {
    expect(executors.map((e) => e.id)).toEqual(realExecutors.map((e) => e.id));
    expect(executors.map((e) => e.id).sort()).toEqual([...HUB_MAINTENANCE_EXECUTOR_IDS].sort());
    for (const real of realExecutors) {
      const fake = executor(real.id);
      expect(fake.effect).toBe(real.effect);
      expect(fake.version).toBe(real.version);
      expect(fake.inputShape).toEqual(real.inputShape);
    }
    expect(checkExecutorInput(executor(INVENTORY), { scope: "live", before: "2026-11-01T00:00:00.000Z", limit: 5000 })).toMatch(/schema validation/);
    expect(checkExecutorInput(executor(INVENTORY), { scope: "live", before: "2026-11-01T00:00:00.000Z", limit: 10 })).toBeUndefined();
  });

  it("serves the write ids too, as write executors with the real strict input schemas, and refuses what the real ones refuse", () => {
    for (const writeId of HUB_MAINTENANCE_WRITE_EXECUTOR_IDS) {
      expect(executor(writeId).effect).toBe("write");
      expect(executor(writeId).inputShape?.schema["additionalProperties"]).toBe(false);
    }
    const archive = "graphloom.hub-maintenance/hub-archive";
    const purge = "graphloom.hub-maintenance/hub-purge";
    const remove = "graphloom.hub-maintenance/docker-remove";
    expect(checkExecutorInput(executor(archive), { items: [{ id: "s-1", expectState: "succeeded", expectUpdatedAt: "2026-11-01T00:00:00Z" }] })).toBeUndefined();
    expect(checkExecutorInput(executor(archive), { items: [{ id: "s-1", expectState: "running", expectUpdatedAt: "2026-11-01T00:00:00Z" }] })).toBeDefined();
    expect(checkExecutorInput(executor(purge), { items: [{ id: "s-1", archivedBefore: "2026-11-01T00:00:00Z", force: true }] })).toMatch(/force/);
    expect(checkExecutorInput(executor(remove), { ids: ["-f"] })).toMatch(/schema validation/);
  });

  it("refuses to run without a scenario (the seam guard)", async () => {
    await expect(executor(INVENTORY).execute({}, ctx)).rejects.toThrow(/refuses to impersonate/);
  });

  it("serves each id from the scenario's recorded reads, repeating the last, without touching the host", async () => {
    // A hub, a docker and a state directory that would answer if anything asked them.
    const fakeHub = await startFakeHub(() => ({ body: { hubId: "real" } }));
    const fakeDocker = await writeFakeDocker(`echo '{"ID":"c","Labels":"graphloom.run=r"}'`);
    vi.stubEnv(HUB_SOCKET_ENV, fakeHub.socket);
    vi.stubEnv(HUB_STATE_ENV, dir);
    vi.stubEnv("PATH", `${fakeDocker.dir}:${process.env.PATH}`);
    try {
      const first = { operation: "run-inventory", observedAt: "2026-11-29T00:00:00.000Z", live: [], archived: [] };
      const second = { ...first, observedAt: "2026-11-30T00:00:00.000Z" };
      const reads = Object.fromEntries(HUB_MAINTENANCE_EXECUTOR_IDS.map((id) => [id, [{ operation: id.split("/")[1], marker: id }]]));
      await withScenario({ results: {}, reads: { ...reads, [INVENTORY]: [first, second] }, expect: { status: "succeeded" } });
      for (const id of HUB_MAINTENANCE_EXECUTOR_IDS) {
        if (id === INVENTORY) continue;
        const result = (await executor(id).execute({}, ctx)) as { status: string; evidence: Array<{ kind: string; payload: { hubMaintenance: unknown } }> };
        expect(result.status).toBe("ok");
        expect(result.evidence[0]!.payload.hubMaintenance).toEqual({ operation: id.split("/")[1], marker: id });
      }
      const one = (await executor(INVENTORY).execute({}, ctx)) as { evidence: Array<{ payload: { hubMaintenance: unknown } }> };
      const two = (await executor(INVENTORY).execute({}, ctx)) as { evidence: Array<{ payload: { hubMaintenance: unknown } }> };
      const three = (await executor(INVENTORY).execute({}, ctx)) as { evidence: Array<{ payload: { hubMaintenance: unknown } }> };
      expect(one.evidence[0]!.payload.hubMaintenance).toEqual(first);
      expect(two.evidence[0]!.payload.hubMaintenance).toEqual(second);
      expect(three.evidence[0]!.payload.hubMaintenance).toEqual(second);
      expect(fakeHub.requests).toEqual([]);
      await expect(readFile(fakeDocker.calls, "utf8")).rejects.toThrow(/ENOENT/); // docker never ran
      expect(await readUnverifiedReads(scenarioFile)).toEqual([]);
    } finally {
      await fakeHub.close();
      await fakeDocker.close();
    }
  });

  it("fails the job and records the gap when the scenario has no recording for the id, never a fabricated payload", async () => {
    await withScenario({ results: {}, expect: { status: "succeeded" } });
    const result = (await executor(INVENTORY).execute({}, ctx)) as { status: string; summary: string };
    expect(result.status).toBe("failed");
    expect(result.summary).toContain(INVENTORY);
    expect(await readUnverifiedReads(scenarioFile)).toEqual([INVENTORY]);
  });
});
