// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, describe as vitestDescribe, expect, it, vi } from "vitest";
import { confinementUnsupported } from "@graphloom/runner";
import { createScope, exampleBundle, repoRoot } from "@graphloom/testkit";
import { check, describeTask } from "../src/rehearsal.js";
import { LOOP_EXIT, loopEvaluate } from "../src/loop-cli.js";
import { RUNNER_CONFIG_ENV } from "../src/runner-config.js";
import { fakeRunnerConfig, writeFakeCodingAgents } from "./fixtures/fake-coding-agents.js";

const scope = createScope();
afterEach(async () => { vi.unstubAllEnvs(); await scope.dispose(); });

// The loop hook runs only confined, so the evaluate tests need bubblewrap (loop-confine.test.ts checks the refusal).
const bwrapUnsupported = await confinementUnsupported();
const describeLoop = Object.assign((name: string, fn: () => void) => vitestDescribe.skipIf(bwrapUnsupported !== undefined)(bwrapUnsupported !== undefined ? `${name} (skipped: ${bwrapUnsupported})` : name, fn), vitestDescribe);

/** A task for the hub-janitor graph: no `repo:`, the bundle installed beside it, the shipped profile (or `profile`) as its config. */
async function fixture(profile?: unknown) {
  const dir = await scope.tempDir("gl-janitor-");
  const taskDir = path.join(dir, "task");
  await mkdir(path.join(taskDir, "plugins"), { recursive: true });
  await symlink(exampleBundle("hub-janitor"), path.join(taskDir, "plugins", "hub-janitor"));
  let config = "plugins/hub-janitor/profiles/default.json";
  if (profile !== undefined) {
    config = "profile.json";
    await writeFile(path.join(taskDir, config), JSON.stringify(profile));
  }
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(taskPath, `graph: hub-janitor\nconfig: ${config}\nrequest: "Hub housekeeping: report what is stale."\n`);
  const agents = await writeFakeCodingAgents(dir);
  const runnerConfig = path.join(dir, "runner.json");
  await writeFile(runnerConfig, JSON.stringify(fakeRunnerConfig(agents)));
  vi.stubEnv(RUNNER_CONFIG_ENV, runnerConfig);
  return { dir, taskDir, taskPath };
}

describe("the hub-janitor bundle", () => {
  it("declares no repository, a required task config, protocol 2 and a loop with no reads", async () => {
    const manifest = JSON.parse(await readFile(path.join(exampleBundle("hub-janitor"), "graphloom.manifest.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).toMatchObject({ graphId: "hub-janitor", repository: "none", taskConfig: "required", sdkProtocol: 2, loop: { protocol: 1, reads: [] }, entryPoints: { rehearsal: "./dist/rehearsal.js" } });
  });

  it("ships its default profile in profiles/, which a task can name", async () => {
    const profile = JSON.parse(await readFile(path.join(exampleBundle("hub-janitor"), "profiles", "default.json"), "utf8")) as Record<string, unknown>;
    expect(profile).toMatchObject({ name: "hub-janitor", apply: false, loop: {} });
  });
});

describe("graphloom check on a task for the hub-janitor graph", () => {
  it("accepts a task with no repo and the shipped profile, and describes four stages with nothing to prepare", async () => {
    const f = await fixture();
    const report = await check(f.taskPath);
    expect(report.problems).toEqual([]);
    expect(report.definition?.graphId).toBe("hub-janitor");
    expect(report.definition?.stages.map((s) => s.id)).toEqual(["inspect", "plan", "apply", "report"]);
    const described = await describeTask(f.taskPath);
    expect(described.environment).toEqual([]);
    expect(described.definition.defaultBudgets).toEqual({ agentInvocations: 2, recoveryReserve: 1, jobs: 64 });
  }, 60_000);

  it("refuses a profile the plugin refuses, with its message", async () => {
    const f = await fixture({ name: "hub-janitor", history: { purgeAfterDays: 5 } });
    await expect(check(f.taskPath)).rejects.toThrow(/purgeAfterDays \(5\) must be greater than history\.archiveSucceededAfterDays \(14\)/);
  }, 60_000);

  it("refuses a task that names no profile", async () => {
    const f = await fixture();
    await writeFile(f.taskPath, 'graph: hub-janitor\nrequest: "x"\n');
    await expect(check(f.taskPath)).rejects.toThrow(/task config|config/i);
  }, 60_000);
});

describeLoop("graphloom loop evaluate hub-janitor", () => {
  async function evaluate(over: Record<string, unknown>) {
    const out = await scope.tempDir("gl-janitor-loop-");
    // The hook is confined, and the sandbox binds the bundle itself: a copy of the bundle, not a link to it, with the repository's dependencies beside it.
    const bundle = path.join(out, "plugins", "hub-janitor");
    await cp(exampleBundle("hub-janitor"), bundle, { recursive: true, filter: (src) => path.basename(src) !== "node_modules" });
    await symlink(path.join(repoRoot, "node_modules"), path.join(bundle, "node_modules"));
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await loopEvaluate({ out, graph: "hub-janitor", env: { PATH: process.env.PATH }, now: "2026-03-04T05:06:07.000Z", ...over }, (l) => void lines.push(l), (l) => void errors.push(l));
    return { code, text: lines.join("\n"), errText: errors.join("\n") };
  }

  it("prints one day candidate from now, with the shipped profile and no reads", async () => {
    const r = await evaluate({ profile: "default" });
    expect(r.code).toBe(LOOP_EXIT.ok);
    expect(r.text).toContain("candidates: 1");
    expect(r.text).toContain("day:2026-03-04");
  }, 60_000);

  it("--json carries exactly that candidate", async () => {
    const r = await evaluate({ profile: "default", json: true });
    expect(JSON.parse(r.text).outcome).toEqual({ kind: "candidates", candidates: [{ key: "day:2026-03-04", taskArgs: [] }] });
  }, 60_000);

  it("needs a profile, since the graph needs a task config", async () => {
    const r = await evaluate({});
    expect(r.code).toBe(LOOP_EXIT.failed);
    expect(r.errText).toMatch(/needs a task config/);
  }, 60_000);
});
