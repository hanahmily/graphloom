// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createScope, exampleBundle } from "@graphloom/testkit";
import { rehearse } from "../src/rehearsal.js";
import { RUNNER_CONFIG_ENV } from "../src/runner-config.js";
import { fakeRunnerConfig, writeFakeCodingAgents } from "./fixtures/fake-coding-agents.js";

const scope = createScope();
afterEach(async () => { vi.unstubAllEnvs(); await scope.dispose(); });

/** A hub-janitor task with no repo: a profile that clears backlogs, report-only or applying. Offline, with fake agent CLIs so B2 genuinely passes. */
async function fixture(apply: boolean) {
  const dir = await scope.tempDir("gl-janitor-rehearsal-");
  const taskDir = path.join(dir, "task");
  await mkdir(path.join(taskDir, "plugins"), { recursive: true });
  await symlink(exampleBundle("hub-janitor"), path.join(taskDir, "plugins", "hub-janitor"));
  await writeFile(path.join(taskDir, "profile.json"), JSON.stringify({ name: "hub-janitor", apply, limits: { maxRemovalsPerRun: 50 }, history: { maxArchivesPerRun: 500, highWaterSubmissions: 500 } }));
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(taskPath, 'graph: hub-janitor\nconfig: profile.json\nrequest: "Hub housekeeping: report what is stale."\n');
  const agents = await writeFakeCodingAgents(dir);
  const runnerConfig = path.join(dir, "runner.json");
  await writeFile(runnerConfig, JSON.stringify(fakeRunnerConfig(agents)));
  vi.stubEnv(RUNNER_CONFIG_ENV, runnerConfig);
  return { taskDir, taskPath };
}

const unready = (boundaries: Record<string, { status: string }>) => Object.entries(boundaries).filter(([, b]) => b.status !== "passed").map(([id, b]) => `${id}:${b.status}`);

describe("rehearsing the hub-janitor graph on the stand-ins, offline, with no host access", () => {
  for (const scenario of ["happy", "degraded", "hub-down", "blocked-backlog", "archive-backlog", "purge-backlog"]) {
    it(`${scenario}: reaches the expected end and the verdict is ready`, async () => {
      const f = await fixture(false);
      const report = await rehearse(f.taskPath, { scenario, offline: true });
      expect(report.convergence).toMatchObject({ met: true, actual: { status: "succeeded", receipts: ["housekeeping"] } });
      expect(unready(report.boundaries)).toEqual([]);
      expect(report.verdict).toBe("ready");
      expect((await readdir(f.taskDir)).sort()).toEqual(["plugins", "profile.json", "task.yaml"]);
    }, 120_000);
  }

  for (const scenario of ["happy", "apply", "blocked-backlog", "archive-backlog", "purge-backlog"]) {
    it(`with apply on, ${scenario}: the write executors are served by the stand-in and the verdict is ready`, async () => {
      const f = await fixture(true);
      const report = await rehearse(f.taskPath, { scenario, offline: true });
      expect(report.convergence).toMatchObject({ met: true, actual: { status: "succeeded" } });
      expect(unready(report.boundaries)).toEqual([]);
      expect(report.verdict).toBe("ready");
    }, 120_000);
  }
});
