// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createScriptedGraph, dispatch, stop, validate, type EnvironmentDeclaration, type GraphDefinition, type JobSpec } from "@graphloom/sdk";
import type { JobResult, Runner } from "@graphloom/runner";
import { assertGraphDefinition } from "@graphloom/sdk";
import { createController, loadRunState, saveRunState } from "./index.js";
import { runEndTrigger, teardownEndedRun, teardownOwed } from "./teardown.js";
import { HELLO_VERSION } from "./testing/hello-version.js";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const helloBundle = path.join(path.resolve(here, "../../.."), "examples/plugins/hello");

/** A teardown that appends one line per run to `marker` (a file outside the worktree), naming the run and the trigger. */
const teardownOf = (marker: string, extra: string[] = []): EnvironmentDeclaration => ({
  teardown: [{ id: "cluster", argv: ["sh", "-c", `printf '%s %s\\n' "$GRAPHLOOM_RUN_ID" "$GRAPHLOOM_TEARDOWN_TRIGGER" >> '${marker}'${extra.length > 0 ? `; ${extra.join("; ")}` : ""}`] }],
});

/** The hello bundle's own definition (the controller checks it against the manifest), with `environment`. */
function definitionWith(environment?: EnvironmentDeclaration): GraphDefinition {
  return {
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
    ...(environment !== undefined ? { environment } : {}),
  };
}
const pass = { evaluate: () => ({ status: "passed" as const, reason: "ok" }) };
const validators = { "exact-greeting": pass, "independent-reviewer": pass };

/** Runs command jobs for real, in the job's directory with its `env`, every command even after one fails; counts the teardown jobs. */
function realRunner(): Runner & { teardowns: JobSpec[] } {
  const teardowns: JobSpec[] = [];
  return {
    teardowns,
    async runJob(job, ctx) {
      const identity = { runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation };
      if (job.instruction.startsWith("Run-end teardown")) teardowns.push(job);
      if (job.kind === "agent" && job.purpose === "work") {
        await writeFile(path.join(ctx.worktreePath, "GREETING.txt"), "Hello, GraphLoom!\n", "utf8");
        return { status: "ok", summary: "wrote", ...identity };
      }
      if (job.kind === "agent") return { status: "ok", summary: "approved", evidence: [{ kind: "review", payload: { verdict: "approved", summary: "ok" } }], ...identity };
      const input = job.input as { commands: Array<{ id: string; argv: string[] }>; env?: Record<string, string> };
      const evidence: JobResult["evidence"] = [];
      for (const c of input.commands) {
        const outcome = await runArgv(c.argv, ctx.worktreePath, input.env ?? {});
        evidence.push({ kind: "command", payload: { command: { id: c.id, argv: c.argv, ...outcome } } });
      }
      return { status: "ok", summary: "ran", evidence, ...identity };
    },
  };
}

function runArgv(argv: string[], cwd: string, env: Record<string, string>): Promise<{ exitCode: number | null; stdoutTail: string; stderrTail: string }> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ exitCode: code, stdoutTail: stdout, stderrTail: stderr }));
  });
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => undefined);
});

async function makeEnv() {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), "gl-teardown-"));
  cleanups.push(() => rm(taskDir, { recursive: true, force: true }));
  const repoPath = path.join(taskDir, "test-repo");
  await mkdir(repoPath, { recursive: true });
  const git = (...args: string[]) => execFileAsync("git", args, { cwd: repoPath });
  await git("init");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await writeFile(path.join(repoPath, "README.md"), "repo\n", "utf8");
  await git("add", "README.md");
  await git("commit", "-m", "init");
  await mkdir(path.join(taskDir, "plugins"), { recursive: true });
  await symlink(helloBundle, path.join(taskDir, "plugins/hello"));
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(taskPath, "graph: hello\nrepo: ./test-repo\nrequest: Check.\n", "utf8");
  return { taskPath, stateRoot: path.join(taskDir, "state"), marker: path.join(taskDir, "teardown.log") };
}

const lines = async (marker: string): Promise<string[]> => (existsSync(marker) ? (await readFile(marker, "utf8")).trim().split("\n") : []);
const check = dispatch({ stageId: "write", kind: "command", purpose: "check", instruction: "check", readOnly: true, input: { commands: [{ id: "check", argv: ["true"] }] } }, "check");
const workJob = dispatch({ stageId: "write", kind: "agent", purpose: "work", instruction: "write", writeScope: ["."] }, "write");
const reviewJob = dispatch({ stageId: "review", kind: "agent", purpose: "review", instruction: "review", readOnly: true }, "review");

async function runWith(env: Awaited<ReturnType<typeof makeEnv>>, runId: string, advances: Parameters<typeof createScriptedGraph>[0]["advances"], runner = realRunner(), environment = teardownOf(env.marker)) {
  const report = await createController().run({
    taskPath: env.taskPath,
    plugin: createScriptedGraph({ definition: definitionWith(environment), advances }),
    runner,
    validators,
    stateRoot: env.stateRoot,
    runId,
  });
  return { report, runner };
}

describe("run-end teardown (docs/design-typescript-core.md §20)", () => {
  it("declares at most four teardown commands, apart from the 16 checks and preparation", () => {
    const checks = Array.from({ length: 16 }, (_, i) => ({ id: `c${i}`, argv: ["true"] }));
    const teardown = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, argv: ["true"] }));
    expect(() => assertGraphDefinition(definitionWith({ checks, teardown: teardown(4) }))).not.toThrow();
    expect(() => assertGraphDefinition(definitionWith({ checks, teardown: teardown(5) }))).toThrow("environment declares more than 4 teardown commands");
    expect(() => assertGraphDefinition(definitionWith({ checks: [{ id: "x", argv: ["true"] }], teardown: [{ id: "x", argv: ["true"] }] }))).toThrow(/unique name/);
    expect(() => assertGraphDefinition(definitionWith({ teardown: [{ id: "t", argv: ["true"], timeoutMs: 31 * 60_000 }] }))).toThrow("must be at most 1800000");
    expect(() => assertGraphDefinition(definitionWith({ teardown: [{ id: "t", argv: ["true"], inputs: ["a"], outputs: ["b"] } as never] }))).toThrow(/only a prepare command/);
  });

  it("runs once when the run succeeds, with the run's id and the trigger, and records it", async () => {
    const env = await makeEnv();
    const { report, runner } = await runWith(env, "done", [workJob, check, validate({ stageId: "write" }, "accept"), reviewJob, validate({ stageId: "review" }, "accept"), stop({ reason: "complete", blocker: "done" }, "complete")]);
    expect(report.status).toBe("succeeded");
    expect(await lines(env.marker)).toEqual(["done succeeded"]);
    expect(runner.teardowns).toHaveLength(1);
    expect(runner.teardowns[0]).toMatchObject({ kind: "command", purpose: "diagnostic", input: { continueOnFailure: true, env: { GRAPHLOOM_RUN_ID: "done", GRAPHLOOM_TEARDOWN_TRIGGER: "succeeded" } } });
    const state = await loadRunState(report.stateDir);
    expect(state.teardown).toMatchObject({ trigger: "succeeded", status: "ok", generation: state.generation, commands: [{ id: "cluster", exitCode: 0 }] });
    expect(teardownOwed(state)).toBe(false);
    expect((await createController().inspect(report.stateDir)).teardown).toMatchObject({ status: "ok" });

    // A delete of the run does not run it again: it already ran for this end.
    await createController().delete(report.stateDir, { teardown: { runner }, force: true });
    expect(await lines(env.marker)).toEqual(["done succeeded"]);
  });

  it("runs on a final stop, never on a retryable or an operator stop, whose resources stay for a resume", async () => {
    const env = await makeEnv();
    const final = await runWith(env, "final", [check, stop({ reason: "blocked", blocker: "a maintainer must decide", retryable: false }, "stop")]);
    expect(final.report.status).toBe("stopped");
    expect(await lines(env.marker)).toEqual(["final final-stop"]);

    const retry = await runWith(env, "retry", [check, stop({ reason: "flaky", blocker: "try again" }, "stop")]);
    expect(retry.report.status).toBe("stopped");
    expect(retry.runner.teardowns).toEqual([]);
    const state = await loadRunState(retry.report.stateDir);
    expect(state.teardown).toBeUndefined();
    expect(teardownOwed(state)).toBe(true);
    expect((await createController().inspect(retry.report.stateDir)).teardownOwed).toBe(true);
    expect(runEndTrigger({ status: "stopped", stopReason: "operator stop" })).toBeUndefined();
    expect(runEndTrigger({ status: "succeeded" })).toBe("succeeded");
    expect(await lines(env.marker)).toEqual(["final final-stop"]);
  });

  it("is owed again after a resume, and runs again when the resumed run ends", async () => {
    const env = await makeEnv();
    const { report } = await runWith(env, "again", [check, stop({ reason: "blocked", blocker: "decide", retryable: false }, "stop")]);
    const state = await loadRunState(report.stateDir);
    // A resume starts a new generation: what it runs may create resources again.
    await saveRunState({ ...state, generation: state.generation + 1 });
    expect(teardownOwed(await loadRunState(report.stateDir))).toBe(true);
    const ran = await teardownEndedRun(report.stateDir, realRunner(), "canceled", async () => false);
    expect(ran).toMatchObject({ status: "ok", trigger: "canceled" });
    expect(await lines(env.marker)).toEqual(["again final-stop", "again canceled"]);
    // Idempotent per end: nothing is owed now, so a second trigger runs nothing.
    expect(await teardownEndedRun(report.stateDir, realRunner(), "canceled", async () => false)).toBeUndefined();
    expect(await lines(env.marker)).toEqual(["again final-stop", "again canceled"]);
  });

  it("runs what a run's state says ended it when the hub asks after a drained launch (a hub launch leaves it to the hub)", async () => {
    const env = await makeEnv();
    const { report } = await runWith(env, "managed", [check, stop({ reason: "blocked", blocker: "decide", retryable: false }, "stop")]);
    // Its controller ran it (this run is not a hub launch); as a hub launch's, it would still be owed.
    const state = await loadRunState(report.stateDir);
    const { teardown: _ran, ...untorn } = state;
    void _ran;
    await saveRunState(untorn);
    expect(await teardownEndedRun(report.stateDir, realRunner(), "run-end", async () => false)).toMatchObject({ status: "ok", trigger: "final-stop" });
    expect(await lines(env.marker)).toEqual(["managed final-stop", "managed final-stop"]);
  });

  it("runs on a hub cancel only once no controller owns the run, and tolerates a run that created nothing", async () => {
    const env = await makeEnv();
    const { report } = await runWith(env, "canceled", [check, stop({ reason: "flaky", blocker: "try again" }, "stop")], realRunner(), teardownOf(env.marker, ["kind_cluster=none", "exit 0"]));
    expect(await teardownEndedRun(report.stateDir, realRunner(), "canceled", async () => true)).toBeUndefined();
    // After a drained launch the hub asks the run's state: a retryable stop has not ended the run.
    expect(await teardownEndedRun(report.stateDir, realRunner(), "run-end", async () => false)).toBeUndefined();
    expect(await lines(env.marker)).toEqual([]);
    expect(await teardownEndedRun(report.stateDir, realRunner(), "canceled", async () => false)).toMatchObject({ status: "ok" });
    expect(await lines(env.marker)).toEqual(["canceled canceled"]);
  });

  it("runs before a delete removes anything; a failure or no runner refuses the delete unless forced", async () => {
    const env = await makeEnv();
    const failing = teardownOf(env.marker, ["test -f \"$GRAPHLOOM_PLUGIN_ROOT/graphloom.manifest.json\"", "echo 'docker: cannot connect' >&2", "exit 3"]);
    const { report } = await runWith(env, "purged", [check, stop({ reason: "flaky", blocker: "try again" }, "stop")], realRunner(), failing);

    await expect(createController().delete(report.stateDir)).rejects.toThrow("cannot delete run purged: it owes its run-end teardown and no runner was given to run it; pass force to delete it without one");
    expect(await lines(env.marker)).toEqual([]);

    await expect(createController().delete(report.stateDir, { teardown: { runner: realRunner() } })).rejects.toThrow("cannot delete run purged: its run-end teardown failed (cluster exited 3: docker: cannot connect); pass force to delete it anyway");
    // It ran in the worktree, which is still there, and its failure is on record.
    expect(await lines(env.marker)).toEqual(["purged deleted"]);
    expect(existsSync(report.worktreePath)).toBe(true);
    expect((await loadRunState(report.stateDir)).teardown).toMatchObject({ trigger: "deleted", status: "failed" });

    await createController().delete(report.stateDir, { teardown: { runner: realRunner() }, force: true });
    expect(await lines(env.marker)).toEqual(["purged deleted", "purged deleted"]);
    expect(existsSync(report.stateDir)).toBe(false);
  });

  it("deletes a run that owes one without running it when told to skip (a rehearsal's)", async () => {
    const env = await makeEnv();
    const { report } = await runWith(env, "rehearsed", [check, stop({ reason: "flaky", blocker: "try again" }, "stop")]);
    await createController().delete(report.stateDir, { teardown: "skip" });
    expect(await lines(env.marker)).toEqual([]);
    expect(existsSync(report.stateDir)).toBe(false);
  });

  it("changes nothing for a graph that declares no teardown", async () => {
    const env = await makeEnv();
    const { report, runner } = await runWith(env, "plain", [check, stop({ reason: "blocked", blocker: "decide", retryable: false }, "stop")], realRunner(), {});
    expect(runner.teardowns).toEqual([]);
    const state = await loadRunState(report.stateDir);
    expect(teardownOwed(state)).toBe(false);
    await createController().delete(report.stateDir);
    expect(existsSync(report.stateDir)).toBe(false);
  });
});
