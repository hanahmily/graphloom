// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedGraph, dispatch, stop, validate, type GraphDefinition } from "@graphloom/sdk";
import type { Runner } from "@graphloom/runner";
import { createController, loadRunState, saveRunState } from "./index.js";
import { dropEndedRunScratch } from "./scratch.js";
import { makeWritable } from "./remove-tree.js";
import { HELLO_VERSION } from "./testing/hello-version.js";

const execFileAsync = promisify(execFile);
const helloBundle = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."), "examples/plugins/hello");

const definition: GraphDefinition = {
  graphId: "hello",
  version: HELLO_VERSION,
  stages: [
    { id: "write", name: "Write", requirementIds: ["greeting-bytes"] },
    { id: "review", name: "Review", requirementIds: ["independent-review"] },
  ],
  requirements: [
    {
      id: "greeting-bytes",
      statement: "GREETING.txt contains exactly the UTF-8 bytes Hello, GraphLoom!\\n and is the only changed path in the workspace (excluding Git metadata).",
      evidenceSchema: "workspace-bytes-v1",
    },
    { id: "independent-review", statement: "An independent read-only reviewer approves the current GREETING.txt revision against the pinned task.", evidenceSchema: "review-verdict-v1" },
  ],
  defaultValidators: [
    { requirementId: "greeting-bytes", validatorId: "exact-greeting", version: "1" },
    { requirementId: "independent-review", validatorId: "independent-reviewer", version: "1", independence: "separate-reviewer" },
  ],
};
const pass = { evaluate: () => ({ status: "passed" as const, reason: "ok" }) };
const validators = { "exact-greeting": pass, "independent-reviewer": pass };

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

/** A task on the hello bundle, and a file beside it that no run owns. */
async function makeEnv() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gl-scratch-"));
  cleanups.push(async () => { await makeWritable(dir); await rm(dir, { recursive: true, force: true }); });
  const repo = path.join(dir, "test-repo");
  await mkdir(repo);
  for (const args of [["init"], ["config", "user.email", "test@example.com"], ["config", "user.name", "Test"], ["commit", "--allow-empty", "-m", "init"]]) await execFileAsync("git", args, { cwd: repo });
  await mkdir(path.join(dir, "plugins"));
  await symlink(helloBundle, path.join(dir, "plugins/hello"));
  await mkdir(path.join(dir, "outside"));
  await writeFile(path.join(dir, "outside/kept"), "not the run's\n");
  const taskPath = path.join(dir, "task.yaml");
  await writeFile(taskPath, "graph: hello\nrepo: ./test-repo\nrequest: Check.\n");
  return { taskPath, stateRoot: path.join(dir, "state"), outside: path.join(dir, "outside") };
}

/** A scratch directory as a job leaves it: a build cache, a read-only directory as a module cache has, and a link out of the run. */
async function fillScratch(stateDir: string, outside: string): Promise<void> {
  const locked = path.join(stateDir, "scratch/mod/m@v1");
  await mkdir(locked, { recursive: true });
  await mkdir(path.join(stateDir, "scratch/cache/ab"), { recursive: true });
  await writeFile(path.join(stateDir, "scratch/cache/ab/entry"), "built\n");
  await writeFile(path.join(locked, "go.mod"), "module m\n", { mode: 0o444 });
  await chmod(locked, 0o555);
  await symlink(outside, path.join(stateDir, "scratch/link")).catch(() => undefined);
}

const check = dispatch({ stageId: "write", kind: "command", purpose: "check", instruction: "check", readOnly: true, input: { commands: [{ id: "check", argv: ["true"] }] } }, "check");
const succeeds: Parameters<typeof createScriptedGraph>[0]["advances"] = [
  dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "write", writeScope: ["."] }, "write"),
  check,
  validate({ stageId: "write" }, "accept"),
  dispatch({ stageId: "review", kind: "agent", purpose: "review", instruction: "review", readOnly: true }, "review"),
  validate({ stageId: "review" }, "accept"),
  stop({ reason: "complete", blocker: "done" }, "complete"),
];

/** Every job fills the run's scratch; `teardown` says how the run-end teardown ends and records what it saw. */
function runner(outside: string, teardown: { fails: boolean; sawScratch?: boolean } = { fails: false }): Runner {
  return {
    async runJob(job, ctx) {
      const identity = { runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation };
      const stateDir = path.dirname(ctx.artifactDir);
      if (job.instruction.startsWith("Run-end teardown")) {
        teardown.sawScratch = existsSync(path.join(stateDir, "scratch/cache/ab/entry"));
        return { status: "ok", summary: "ran", evidence: [{ kind: "command", payload: { command: { id: "cluster", exitCode: teardown.fails ? 1 : 0, stdoutTail: "", stderrTail: "" } } }], ...identity };
      }
      await fillScratch(stateDir, outside).catch(() => undefined);
      if (job.kind === "agent" && job.purpose === "work") await writeFile(path.join(ctx.worktreePath, "GREETING.txt"), "Hello, GraphLoom!\n");
      if (job.kind === "agent") return { status: "ok", summary: "done", evidence: job.purpose === "review" ? [{ kind: "review", payload: { verdict: "approved", summary: "ok" } }] : [], ...identity };
      return { status: "ok", summary: "ran", evidence: [{ kind: "command", payload: { command: { id: "check", argv: ["true"], exitCode: 0, stdoutTail: "", stderrTail: "" } } }], ...identity };
    },
  };
}

async function run(env: Awaited<ReturnType<typeof makeEnv>>, advances: typeof succeeds, options: { teardown?: { fails: boolean; sawScratch?: boolean } } = {}) {
  const declared = options.teardown !== undefined ? { ...definition, environment: { teardown: [{ id: "cluster", argv: ["true"] }] } } : definition;
  return createController().run({ taskPath: env.taskPath, plugin: createScriptedGraph({ definition: declared, advances }), runner: runner(env.outside, options.teardown), validators, stateRoot: env.stateRoot, runId: "r1" });
}

describe("a run's scratch directory (docs/design-typescript-core.md §22)", () => {
  it("goes when the run succeeds, read-only directories too, and nothing else does", async () => {
    const env = await makeEnv();
    const report = await run(env, succeeds);
    expect(report.status).toBe("succeeded");
    expect(existsSync(path.join(report.stateDir, "scratch"))).toBe(false);
    // The link in it was removed, not followed.
    expect(await readFile(path.join(env.outside, "kept"), "utf8")).toBe("not the run's\n");
    expect(existsSync(path.join(report.stateDir, "state.json"))).toBe(true);
    expect(await readFile(path.join(report.worktreePath, "GREETING.txt"), "utf8")).toBe("Hello, GraphLoom!\n");
  });

  it("stays while the run may go on or is there to be read: after a retryable and after a final stop", async () => {
    for (const retryable of [true, false]) {
      const env = await makeEnv();
      const report = await run(env, [check, stop({ reason: "blocked", blocker: "look", retryable }, "stop")]);
      expect(report.status).toBe("stopped");
      expect(existsSync(path.join(report.stateDir, "scratch/cache/ab/entry"))).toBe(true);
      expect(await dropEndedRunScratch(report.stateDir, async () => false)).toBe(false);
      expect(existsSync(path.join(report.stateDir, "scratch/cache/ab/entry"))).toBe(true);
    }
  });

  it("is still there for the run-end teardown, and kept while that is owed", async () => {
    const env = await makeEnv();
    const teardown: { fails: boolean; sawScratch?: boolean } = { fails: true };
    const report = await run(env, succeeds, { teardown });
    expect(report.status).toBe("succeeded");
    expect(teardown.sawScratch).toBe(true);
    expect(existsSync(path.join(report.stateDir, "scratch/cache/ab/entry"))).toBe(true);
    // Once a later trigger tore down, the hub's call removes it.
    const state = await loadRunState(report.stateDir);
    await saveRunState({ ...state, teardown: { ...state.teardown!, status: "ok" } });
    expect(await dropEndedRunScratch(report.stateDir, async () => true)).toBe(false);
    expect(await dropEndedRunScratch(report.stateDir, async () => false)).toBe(true);
    expect(existsSync(path.join(report.stateDir, "scratch"))).toBe(false);
  });

  it("goes on a resume of a run that succeeded and whose controller died before it removed it", async () => {
    const env = await makeEnv();
    const report = await run(env, succeeds);
    await fillScratch(report.stateDir, env.outside);
    const again = await createController().resume({ runRef: report.stateDir, runner: runner(env.outside), validators, plugin: createScriptedGraph({ definition, advances: [] }) });
    expect(again.status).toBe("succeeded");
    expect(existsSync(path.join(report.stateDir, "scratch"))).toBe(false);
  });

  it("leaves a run purged meanwhile gone: no directory comes back", async () => {
    const env = await makeEnv();
    const report = await run(env, succeeds);
    await rm(report.stateDir, { recursive: true });
    expect(await dropEndedRunScratch(report.stateDir, async () => false)).toBe(false);
    expect(existsSync(report.stateDir)).toBe(false);
  });
});
