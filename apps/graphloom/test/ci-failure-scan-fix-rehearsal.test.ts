// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

// The ci-failure-scan graph's Fix, Review and Deliver (branch mode) path through the real controller, plugin host and harness
// adapters: GitHub reads replayed offline, the three agents the stand-in's replies, and the graph's own commands run for real
// (`--commands run`) in the task's repository. Nothing is pushed and no pull request is opened in branch mode.

import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createScope, createTaskWorkspace, exampleBundle, type TestScope } from "@graphloom/testkit";
import { fakeRunnerConfig, writeFakeCodingAgents } from "./fixtures/fake-coding-agents.js";
import { rehearsalEnvironment, rehearseDirect, type ShippedTask } from "./shipped-rehearsals.js";

interface Plugin {
  REHEARSAL_REQUEST: string;
  fixRehearsalConfig(): unknown;
  anyRehearsalConfig(): unknown;
  flakyRehearsalConfig(): unknown;
  FLAKY_REHEARSAL_HEAD_FILES: Record<string, string>;
  FIX_REHEARSAL_HEAD_FILES: Record<string, string>;
  FIX_FINGERPRINT: string;
}

let scope: TestScope | undefined;
afterEach(async () => {
  await scope?.dispose();
  scope = undefined;
});

describe("ci-failure-scan: the fix path through the real controller", () => {
  it("fix-branch: an established cause is fixed, proved, reviewed and committed on a local branch", { timeout: 300_000 }, async () => {
    scope = createScope();
    const bundle = exampleBundle("ci-failure-scan");
    const plugin = (await import(pathToFileURL(path.join(bundle, "dist", "rehearsal.js")).href)) as Plugin;
    const FINGERPRINT = plugin.FIX_FINGERPRINT;
    const config = plugin.fixRehearsalConfig();
    const workspace = await createTaskWorkspace(scope, { graph: "ci-failure-scan", repoName: "app", files: plugin.FIX_REHEARSAL_HEAD_FILES, config: { name: "profile.json", value: config }, request: plugin.REHEARSAL_REQUEST });
    const agents = await writeFakeCodingAgents(workspace.dir);
    const runnerConfig = path.join(workspace.dir, "runner.json");
    await writeFile(runnerConfig, JSON.stringify(fakeRunnerConfig(agents)));
    const home = path.join(workspace.dir, "home");
    await mkdir(home, { recursive: true });
    const env = rehearsalEnvironment(home, [agents.bin], { GRAPHLOOM_RUNNER_CONFIG: runnerConfig });
    const task: ShippedTask = { graph: "ci-failure-scan", dir: workspace.dir, taskPath: workspace.taskPath, runnerConfig, env, scenarios: ["fix-branch"] };

    const { summary, report, stderr } = await rehearseDirect(task, "fix-branch", { commands: "run", keep: true });
    expect(summary, `${stderr}\n${JSON.stringify(report).slice(0, 3000)}`).toMatchObject({ verdict: "ready", convergence: true, runStatus: "succeeded" });

    // What the run recorded: the graph's own commands proved the change (the new test fails at the base, the checks pass with the
    // change) and the delivery is the local branch.
    const keptDir = path.join(home, (await readdir(home)).find((n) => n.startsWith("graphloom-rehearsal-"))!);
    try {
      const stateDir = path.join(keptDir, "state", (await readdir(path.join(keptDir, "state"))).find((n) => n.startsWith("rehearsal-"))!);
      const state = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8")) as { outcome?: { label?: string }; evidence: Array<{ payload?: { command?: { id: string; exitCode: number; stdoutTail: string } } }> };
      expect(state.outcome?.label).toBe("proposed");
      const said = new Map(state.evidence.flatMap((e) => (e.payload?.command !== undefined ? [[e.payload.command.id, e.payload.command.stdoutTail] as const] : [])));
      expect(said.get("base-unit")).toContain("base unit 1");
      expect(said.get("check-unit")).toContain("check unit 0");
      const delivered = /^branch (\S+) ([0-9a-f]{40})$/m.exec(said.get("deliver-branch") ?? "");
      expect(delivered?.[1]).toBe(`graphloom/ci-fix/${FINGERPRINT}`);

      // The branch is one commit on the base head carrying the regression test and the fix; nothing is pushed in branch mode.
      const repoDir = path.join(workspace.dir, "app");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
      const branch = `graphloom/ci-fix/${FINGERPRINT}`;
      expect(git("rev-parse", branch)).toBe(delivered?.[2]);
      expect(git("rev-parse", `${branch}^`)).toBe(git("rev-parse", "main"));
      expect(git("diff", "--name-status", "main", branch).split("\n").sort()).toEqual(["A\tseries/merge_test.go", "M\tseries/merge.go"]);
      expect(git("show", `${branch}:series/merge.go`)).not.toContain("+ 1");
      expect(git("remote")).toBe("");
    } finally {
      await rm(keptDir, { recursive: true, force: true });
    }
  });

  it("fix-flaky: a likely cause of a failure the graph reproduces itself is fixed, proved by repeated runs, reviewed and committed", { timeout: 300_000 }, async () => {
    scope = createScope();
    const bundle = exampleBundle("ci-failure-scan");
    const plugin = (await import(pathToFileURL(path.join(bundle, "dist", "rehearsal.js")).href)) as Plugin;
    const FINGERPRINT = plugin.FIX_FINGERPRINT;
    const workspace = await createTaskWorkspace(scope, { graph: "ci-failure-scan", repoName: "app", files: plugin.FLAKY_REHEARSAL_HEAD_FILES, config: { name: "profile.json", value: plugin.flakyRehearsalConfig() }, request: plugin.REHEARSAL_REQUEST });
    const agents = await writeFakeCodingAgents(workspace.dir);
    const runnerConfig = path.join(workspace.dir, "runner.json");
    await writeFile(runnerConfig, JSON.stringify(fakeRunnerConfig(agents)));
    const home = path.join(workspace.dir, "home");
    await mkdir(home, { recursive: true });
    const env = rehearsalEnvironment(home, [agents.bin], { GRAPHLOOM_RUNNER_CONFIG: runnerConfig });
    const task: ShippedTask = { graph: "ci-failure-scan", dir: workspace.dir, taskPath: workspace.taskPath, runnerConfig, env, scenarios: ["fix-flaky"] };

    const { summary, report, stderr } = await rehearseDirect(task, "fix-flaky", { commands: "run", keep: true });
    expect(summary, `${stderr}\n${JSON.stringify(report).slice(0, 3000)}`).toMatchObject({ verdict: "ready", convergence: true, runStatus: "succeeded" });

    const keptDir = path.join(home, (await readdir(home)).find((n) => n.startsWith("graphloom-rehearsal-"))!);
    try {
      const stateDir = path.join(keptDir, "state", (await readdir(path.join(keptDir, "state"))).find((n) => n.startsWith("rehearsal-"))!);
      const state = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8")) as { outcome?: { label?: string }; evidence: Array<{ payload?: { command?: { id: string; stdoutTail: string; report?: { text: string } } } }> };
      expect(state.outcome?.label).toBe("proposed");
      const said = new Map(state.evidence.flatMap((e) => (e.payload?.command !== undefined ? [[e.payload.command.id, e.payload.command.report?.text ?? e.payload.command.stdoutTail] as const] : [])));
      // The graph's own measurement: the command failed every third run at the base, and none of sixty runs with the change.
      expect(said.get(`locate-${FINGERPRINT}`)).toContain("located ./series");
      expect(said.get(`repro-${FINGERPRINT}`)).toContain(`repro repro-${FINGERPRINT} runs=20 planned=20 passed=14 failed=6 errored=0`);
      expect(said.get(`repro-${FINGERPRINT}`)).toContain("--- FAIL: TestMergeSeries");
      expect(said.get(`verify-${FINGERPRINT}`)).toContain(`repro verify-${FINGERPRINT} runs=60 planned=60 passed=60 failed=0 errored=0`);
      // No test is required and no base check runs for a reproduced failure.
      expect(said.has("base-unit")).toBe(false);
      expect(said.get("check-unit")).toContain("check unit 0");
      const delivered = /^branch (\S+) ([0-9a-f]{40})$/m.exec(said.get("deliver-branch") ?? "");
      expect(delivered?.[1]).toBe(`graphloom/ci-fix/${FINGERPRINT}`);
      expect(said.get("deliver-branch")).toContain("Evidence: reproduced at the base: 6/20 runs failed; with the change 60/60 runs pass");

      const repoDir = path.join(workspace.dir, "app");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
      const branch = `graphloom/ci-fix/${FINGERPRINT}`;
      expect(git("rev-parse", branch)).toBe(delivered?.[2]);
      expect(git("diff", "--name-status", "main", branch)).toBe("M\tseries/merge.go");
      expect(git("remote")).toBe("");
    } finally {
      await rm(keptDir, { recursive: true, force: true });
    }
  });

  it("pr-introduced: a pull request's single failure is analysed with the changed files and ends analyzed, with no covered check, fix or GitHub write", { timeout: 300_000 }, async () => {
    scope = createScope();
    const bundle = exampleBundle("ci-failure-scan");
    const plugin = (await import(pathToFileURL(path.join(bundle, "dist", "rehearsal.js")).href)) as Plugin;
    const config = plugin.anyRehearsalConfig();
    const workspace = await createTaskWorkspace(scope, { graph: "ci-failure-scan", repoName: "app", files: { "series/merge.go": plugin.FIX_REHEARSAL_HEAD_FILES["series/merge.go"]! }, config: { name: "profile.json", value: config }, request: plugin.REHEARSAL_REQUEST });
    const agents = await writeFakeCodingAgents(workspace.dir);
    const runnerConfig = path.join(workspace.dir, "runner.json");
    await writeFile(runnerConfig, JSON.stringify(fakeRunnerConfig(agents)));
    const home = path.join(workspace.dir, "home");
    await mkdir(home, { recursive: true });
    const env = rehearsalEnvironment(home, [agents.bin], { GRAPHLOOM_RUNNER_CONFIG: runnerConfig });
    const task: ShippedTask = { graph: "ci-failure-scan", dir: workspace.dir, taskPath: workspace.taskPath, runnerConfig, env, scenarios: ["pr-introduced"] };

    const { summary, report, stderr } = await rehearseDirect(task, "pr-introduced", { commands: "run", keep: true });
    expect(summary, `${stderr}\n${JSON.stringify(report).slice(0, 3000)}`).toMatchObject({ verdict: "ready", convergence: true, runStatus: "succeeded" });

    const keptDir = path.join(home, (await readdir(home)).find((n) => n.startsWith("graphloom-rehearsal-"))!);
    try {
      const stateDir = path.join(keptDir, "state", (await readdir(path.join(keptDir, "state"))).find((n) => n.startsWith("rehearsal-"))!);
      const state = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8")) as { outcome?: { label?: string }; evidence: Array<{ payload?: { command?: { id: string }; producer?: { executorId?: string; stageId?: string } } }> };
      expect(state.outcome?.label).toBe("analyzed");
      const ran = state.evidence.flatMap((e) => (e.payload?.producer?.executorId !== undefined ? [`${e.payload.producer.executorId}@${e.payload.producer.stageId}`] : []));
      expect(ran).toContain("graphloom.github/list-pull-files@analyze");
      expect(ran.filter((x) => x.startsWith("graphloom.github/") && !/\/(list-|get-)/.test(x))).toEqual([]);
      expect(state.evidence.some((e) => e.payload?.command?.id.startsWith("fixclaim-"))).toBe(false);
    } finally {
      await rm(keptDir, { recursive: true, force: true });
    }
  });
});
