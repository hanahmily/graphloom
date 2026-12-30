// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readUnverifiedReads,
  REHEARSAL_ONLY_ENV,
  REHEARSAL_SCENARIO_ENV,
  resetRehearsalScenarioCache,
  type RehearsalScenario,
} from "@graphloom/sdk";
import type { ExecutorContext } from "@graphloom/sdk";
import { executors as realExecutors } from "../executors.js";
import { executors as pushExecutors } from "../push.js";
import { executors as mergeExecutors } from "../merge.js";
import { executors as approveExecutors } from "../approve.js";
import { executors as closeExecutors } from "../close.js";
import { executors as publishExecutors } from "../publish.js";
import { executors } from "./github-standin.js";

const GET_ISSUE = "graphloom.github/get-issue";

let dir: string;
let scenarioFile: string;
let ctx: ExecutorContext;

beforeEach(async () => {
  for (const name of REHEARSAL_ONLY_ENV) vi.stubEnv(name, undefined);
  resetRehearsalScenarioCache();
  dir = await mkdtemp(path.join(os.tmpdir(), "gl-github-rehearsal-"));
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

describe("github rehearsal stand-in (--offline, §4.6)", () => {
  it("refuses to run without a scenario (the seam guard)", async () => {
    await expect(executor(GET_ISSUE).execute({}, ctx)).rejects.toThrow(/refuses to impersonate/);
  });

  it("replays a recorded read instead of asking GitHub, repeating the last once exhausted", async () => {
    const first = { operation: "get-issue", query: { owner: "apache", repo: "skywalking", number: 1 }, item: { number: 1, title: "first" } };
    const second = { operation: "get-issue", query: { owner: "apache", repo: "skywalking", number: 1 }, item: { number: 1, title: "second" } };
    await withScenario({ results: {}, reads: { [GET_ISSUE]: [first, second] }, expect: { status: "succeeded" } });
    const one = (await executor(GET_ISSUE).execute({}, ctx)) as { status: string; evidence: Array<{ payload: { github: unknown } }> };
    expect(one.status).toBe("ok");
    expect(one.evidence[0]!.payload.github).toEqual(first);
    const two = (await executor(GET_ISSUE).execute({}, ctx)) as { evidence: Array<{ payload: { github: unknown } }> };
    expect(two.evidence[0]!.payload.github).toEqual(second);
    const three = (await executor(GET_ISSUE).execute({}, ctx)) as { evidence: Array<{ payload: { github: unknown } }> };
    expect(three.evidence[0]!.payload.github).toEqual(second); // repeats the last
    expect(await readUnverifiedReads(scenarioFile)).toEqual([]);
  });

  it("fails the job and records the gap when the scenario has no recorded read for this executor id — never a fabricated payload", async () => {
    await withScenario({ results: {}, expect: { status: "succeeded" } });
    const result = (await executor(GET_ISSUE).execute({}, ctx)) as { status: string; summary: string };
    expect(result.status).toBe("failed");
    expect(result.summary).toContain(GET_ISSUE);
    expect(await readUnverifiedReads(scenarioFile)).toEqual([GET_ISSUE]);
  });

  it("serves every pull request snapshot read from the scenario's recordings", async () => {
    const ids = ["list-pull-files", "list-pull-commits", "list-pull-reviews", "list-pull-review-comments", "list-review-threads", "list-check-runs", "get-pull", "list-issue-timeline", "list-review-dismissals", "compare-commits", "list-queue-history", "list-jobs", "get-job-log"].map((n) => `graphloom.github/${n}`);
    const reads = Object.fromEntries(ids.map((id) => [id, [{ operation: id, items: [{ id }], page: { complete: true } }]]));
    await withScenario({ results: {}, reads, expect: { status: "succeeded" } });
    for (const id of ids) {
      const out = (await executor(id).execute({}, ctx)) as { status: string; evidence: Array<{ payload: { github: { operation: string } } }> };
      expect(out.status, id).toBe("ok");
      expect(out.evidence[0]!.payload.github.operation).toBe(id);
    }
    expect(await readUnverifiedReads(scenarioFile)).toEqual([]);
  });

  it("declares every write id as the real module does, so the binding withholds it as online, and fails any write that runs", async () => {
    const writes = realExecutors.filter((e) => e.effect === "write");
    expect(writes.length).toBeGreaterThan(0);
    for (const real of writes) {
      const standIn = executor(real.id);
      expect({ effect: standIn.effect, version: standIn.version, capabilities: standIn.capabilities }).toEqual({ effect: "write", version: real.version, capabilities: undefined });
    }
    // Every id the stand-in declares is one the real modules declare (the push and merge packages load the stand-in too).
    expect(executors.map((e) => e.id).sort()).toEqual([...realExecutors, ...pushExecutors, ...mergeExecutors, ...approveExecutors, ...closeExecutors, ...publishExecutors].map((e) => e.id).sort());
    expect(executor("graphloom.github/push-branch").effect).toBe("write");
    // The branch publisher is declared the same way: a write a rehearsal never makes.
    expect(executor("graphloom.github/publish-branch").effect).toBe("write");
    expect(executor("graphloom.github/approve-pull").effect).toBe("write");
    expect(executor("graphloom.github/close-pull").effect).toBe("write");
    expect(executor("graphloom.github/enqueue-pull-request").effect).toBe("write");
    await withScenario({ results: {}, expect: { status: "succeeded" } });
    const result = (await executor("graphloom.github/create-pull-review").execute({}, ctx)) as { status: string; summary: string };
    expect(result).toEqual({ status: "failed", summary: expect.stringContaining("a rehearsal never writes to GitHub") });
  });
});
