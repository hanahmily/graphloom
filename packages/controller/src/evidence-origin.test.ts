// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createScriptedGraph,
  evidenceOriginOf,
  dispatch,
  observe,
  RequestRefusedError,
  stop,
  supervise,
  validate,
  type EvidenceRecord,
  type GraphDecision,
  type GraphDefinition,
  type JobSpec,
  type RunView,
  type ScriptedAdvance,
  type Validator,
} from "@graphloom/sdk";
import { createScriptedRunner, type JobContext, type ScriptedJobHandler } from "@graphloom/runner";
import { createScriptedSupervisor, type SupervisorInput, type SupervisorProposal } from "@graphloom/supervisor";
import { createController, loadRunState } from "./index.js";
import { saveRunState } from "./state.js";
import { HELLO_VERSION } from "./testing/hello-version.js";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const helloBundle = path.join(path.resolve(here, "../../.."), "examples/plugins/hello");

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

/** Write a greeting, then a final check (a read-only command job) must pass on it: the shape of issue-fix's Review final checks. */
const definition: GraphDefinition = {
  graphId: "hello",
  version: HELLO_VERSION,
  stages: [
    { id: "write", name: "Write", requirementIds: ["greeting-bytes"] },
    { id: "review", name: "Review", requirementIds: ["independent-review"] },
  ],
  requirements: [
    // The hello manifest's pinned requirements; the checks behind them are this test's own.
    {
      id: "greeting-bytes",
      statement:
        "GREETING.txt contains exactly the UTF-8 bytes Hello, GraphLoom!\\n and is the only changed path in the workspace (excluding Git metadata).",
      evidenceSchema: "workspace-bytes-v1",
    },
    { id: "independent-review", statement: "An independent read-only reviewer approves the current GREETING.txt revision against the pinned task.", evidenceSchema: "review-verdict-v1" },
  ],
  defaultValidators: [
    { requirementId: "greeting-bytes", validatorId: "exact-greeting", version: "1" },
    { requirementId: "independent-review", validatorId: "e2e", version: "1" },
  ],
};

const e2eRuns = (evidence: EvidenceRecord[]) =>
  evidence.filter((e) => e.kind === "command" && (e.payload as { command?: { id?: string } }).command?.id === "e2e");
const validators: Record<string, Validator> = {
  "exact-greeting": {
    evaluate: ({ evidence }) =>
      [...evidence].reverse().find((e) => e.kind === "file")?.payload !== undefined ? { status: "passed", reason: "ok" } : { status: "inconclusive", reason: "missing" },
  },
  e2e: {
    evaluate: ({ evidence }) => {
      const run = e2eRuns(evidence).at(-1);
      if (run === undefined) return { status: "inconclusive", reason: "the e2e check has not run" };
      const exit = (run.payload as { command: { exitCode: number } }).command.exitCode;
      return exit === 0 ? { status: "passed", reason: "e2e passed", evidenceRefs: [run.ref] } : { status: "failed", reason: `e2e exited ${exit}`, evidenceRefs: [run.ref] };
    },
  },
};

const E2E_JOB: JobSpec = {
  stageId: "review",
  kind: "command",
  purpose: "check",
  readOnly: true,
  instruction: "Final e2e check",
  input: { commands: [{ id: "e2e", argv: ["make", "e2e"] }] },
};

const writeJob = { stageId: "write", kind: "agent" as const, purpose: "work" as const, instruction: "write", writeScope: ["GREETING.txt"] };

/** Write is accepted, the e2e check fails, and the graph hands the failure to the supervisor. */
const failsThenSupervises: ScriptedAdvance[] = [
  dispatch(writeJob, "write"),
  observe({ paths: ["GREETING.txt"], includeWorkspaceManifest: true }, "observe"),
  validate({ stageId: "write" }, "validate write"),
  dispatch(E2E_JOB, "run the final e2e check"),
  validate({ stageId: "review" }, "validate verify"),
  supervise({ reason: "the final e2e check failed" }, "hand over"),
];

function graph(advances: ScriptedAdvance[]) {
  const views: RunView[] = [];
  const plugin = createScriptedGraph({
    definition,
    advances: advances.map((step) => (view: RunView, i: number) => {
      views.push(view);
      return typeof step === "function" ? step(view, i) : step;
    }),
  });
  return { plugin, views };
}

const writes: ScriptedJobHandler = async (_job, ctx: JobContext) => {
  await writeFile(path.join(ctx.worktreePath, "GREETING.txt"), "Hello, GraphLoom!\n");
  return { status: "ok", summary: "wrote" };
};
/** An e2e run that exits `exitCode`; each run records its own duration, as a real one does. */
const e2e = (exitCode: number, durationMs: number): ScriptedJobHandler => () => ({
  status: "ok",
  summary: `e2e exit ${exitCode}`,
  evidence: [{ kind: "command", payload: { command: { id: "e2e", argv: ["make", "e2e"], exitCode, durationMs } } }],
});

function recordingRunner(handlers: ScriptedJobHandler[]) {
  const jobs: JobSpec[] = [];
  return {
    jobs,
    runner: createScriptedRunner({
      jobs: handlers.map((h) => (job: JobSpec, ctx: JobContext, i: number) => {
        jobs.push(structuredClone(job));
        return h(job, ctx, i);
      }),
    }),
  };
}


const rerun = (requirementId: string, stageId = "review"): GraphDecision => ({
  reason: "run the e2e check again",
  action: { type: "validate", validate: { stageId, rerun: { requirementId } } },
});

/** The check job's dispatch key: its purpose and the pinned command executor. */
const CHECK_KEY = "check:graphloom.command/run";

/** The origin of every record a job's command check produced. */
const originsOf = (evidence: EvidenceRecord[]) => e2eRuns(evidence).map((e) => e.origin);

describe("the origin of an evidence record", () => {
  it("stamps a graph job's records as the graph's and a supervisor's work and recheck as the supervisor's", async () => {
    const env = await makeEnv();
    const workJob: JobSpec = { stageId: "review", kind: "agent", purpose: "work", instruction: "Fix what the e2e check reports", writeScope: ["GREETING.txt"] };
    const fixes: ScriptedJobHandler = async (_job, ctx: JobContext) => {
      await writeFile(path.join(ctx.worktreePath, "GREETING.txt"), "Hello, GraphLoom! (fixed)\n");
      return { status: "ok", summary: "edited", evidence: [{ kind: "other", payload: { codingAgent: { status: "completed", output: { by: "supervisor" } } } }] };
    };
    const ran = recordingRunner([writes, e2e(1, 100), fixes, e2e(0, 200)]);
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: graph(failsThenSupervises).plugin,
      validators,
      runner: ran.runner,
      stateRoot: env.stateRoot,
      runId: "origins",
      supervisor: createScriptedSupervisor({
        decisions: [
          (): SupervisorProposal => ({ reason: "edit the greeting", action: { type: "dispatch", job: workJob } }),
          (): SupervisorProposal => rerun("independent-review"),
          (): SupervisorProposal => stop({ reason: "complete", blocker: "none" }, "the rerun passed"),
        ],
      }),
    });
    expect(report.stopReason).toBe("complete");
    const state = await loadRunState(report.stateDir);
    const [graphRun, recheckRun] = e2eRuns(state.evidence);
    // The graph dispatched the first check in normal mode.
    expect(graphRun!.origin).toEqual({ by: "graph", dispatchKey: CHECK_KEY });
    // The supervisor's work job, dispatched in recovery, and its evidence.
    const supervisorWork = state.evidence.find((e) => (e.payload as { codingAgent?: unknown }).codingAgent !== undefined)!;
    expect(supervisorWork.origin).toEqual({ by: "supervisor", dispatchKey: "work:graphloom.agent/run" });
    // The supervisor's recheck ran the graph's check job again, on the supervisor's request.
    expect(recheckRun!.origin).toEqual({ by: "supervisor", dispatchKey: CHECK_KEY });
    expect(state.rechecks?.[0]?.by).toBe("supervisor");
    // The plugin sees it on its view's records.
    expect(originsOf(state.evidence)).toEqual([{ by: "graph", dispatchKey: CHECK_KEY }, { by: "supervisor", dispatchKey: CHECK_KEY }]);
  }, 60_000);

  it("keeps a supervisor job's origin through the retry its executor asked for", async () => {
    const env = await makeEnv();
    const workJob: JobSpec = { stageId: "review", kind: "agent", purpose: "work", instruction: "Fix what the e2e check reports", writeScope: ["GREETING.txt"] };
    const flaky: ScriptedJobHandler[] = [
      () => ({ status: "failed", summary: "rate limited", retryLimit: 1 }),
      () => ({ status: "ok", summary: "edited", evidence: [{ kind: "other", payload: { codingAgent: { status: "completed", output: { retried: true } } } }] }),
    ];
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: graph(failsThenSupervises).plugin,
      validators,
      runner: recordingRunner([writes, e2e(1, 100), ...flaky]).runner,
      stateRoot: env.stateRoot,
      runId: "retry-origin",
      supervisor: createScriptedSupervisor({
        decisions: [
          (): SupervisorProposal => ({ reason: "edit the greeting", action: { type: "dispatch", job: workJob } }),
          (): SupervisorProposal => stop({ reason: "done", blocker: "none", retryable: false }, "stop"),
        ],
      }),
    });
    const state = await loadRunState(report.stateDir);
    const retried = state.evidence.filter((e) => JSON.stringify(e.payload).includes("retried") || (e.payload as { executorFailure?: unknown })?.executorFailure !== undefined).filter((e) => (e.payload as { producer?: { purpose?: string } }).producer?.purpose === "work");
    expect(retried).toHaveLength(2);
    expect(retried.map((e) => e.origin?.by)).toEqual(["supervisor", "supervisor"]);
  }, 60_000);

  it("stamps a job failure with the origin of the failed job", async () => {
    const env = await makeEnv();
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: graph(failsThenSupervises).plugin,
      validators,
      runner: recordingRunner([writes, () => ({ status: "failed", summary: "docker daemon restarting" })]).runner,
      stateRoot: env.stateRoot,
      runId: "failure-origin",
      supervisor: createScriptedSupervisor({ decisions: [stop({ reason: "gave up", blocker: "x", retryable: false }, "stop")] }),
    });
    const state = await loadRunState(report.stateDir);
    const failure = state.evidence.find((e) => (e.payload as { executorFailure?: unknown } | undefined)?.executorFailure !== undefined)!;
    expect(failure.origin).toEqual({ by: "graph", dispatchKey: CHECK_KEY });
  }, 60_000);

  async function stoppedOnFailedCheck(runId: string) {
    const env = await makeEnv();
    const controller = createController();
    const report = await controller.run({
      taskPath: env.taskPath,
      plugin: graph(failsThenSupervises).plugin,
      validators,
      runner: recordingRunner([writes, e2e(137, 440_000)]).runner,
      stateRoot: env.stateRoot,
      runId,
      supervisor: createScriptedSupervisor({
        decisions: [stop({ reason: "the e2e cluster ran out of host limits", blocker: "raise the host's inotify limits", retryable: false }, "the operator's machine")],
      }),
    });
    expect(report.status).toBe("stopped");
    return { controller, report };
  }

  it("stamps an operator's recheck as the operator's", async () => {
    const { controller, report } = await stoppedOnFailedCheck("operator-recheck");
    const done = await controller.resume({
      runRef: report.stateDir,
      plugin: graph([stop({ reason: "complete", blocker: "none" }, "done")]).plugin,
      validators,
      runner: recordingRunner([e2e(0, 300_000)]).runner,
      supervisor: createScriptedSupervisor({ decisions: [] }),
      recheck: { requirementId: "independent-review" },
    });
    expect(done.status, `${done.stopReason}: ${done.blocker}`).toBe("succeeded");
    const state = await loadRunState(report.stateDir);
    expect(originsOf(state.evidence)).toEqual([{ by: "graph", dispatchKey: CHECK_KEY }, { by: "operator", dispatchKey: CHECK_KEY }]);
  }, 60_000);

  it("resumes a state recorded before origins existed: its records stay without one, and the graph's new jobs carry it", async () => {
    const { controller, report } = await stoppedOnFailedCheck("old-state");
    const old = await loadRunState(report.stateDir);
    // The state as an older controller kept it.
    await saveRunState({ ...old, evidence: old.evidence.map(({ origin: _origin, ...rest }) => rest) });
    expect((await loadRunState(report.stateDir)).evidence.every((e) => e.origin === undefined)).toBe(true);
    const resumed = graph([
      dispatch(E2E_JOB, "run the final e2e check again"),
      validate({ stageId: "review" }, "validate review"),
      stop({ reason: "complete", blocker: "none" }, "done"),
    ]);
    const done = await controller.resume({
      runRef: report.stateDir,
      plugin: resumed.plugin,
      validators,
      runner: recordingRunner([e2e(0, 300_000), e2e(0, 300_000)]).runner,
      supervisor: createScriptedSupervisor({ decisions: [] }),
      recheck: { requirementId: "independent-review" },
    });
    expect(done.status, `${done.stopReason}: ${done.blocker}`).toBe("succeeded");
    // The graph's first view held records with no origin, readable as unknown.
    expect(e2eRuns(resumed.views[0]!.evidence).map((e) => evidenceOriginOf(e))).toEqual(["unknown", "operator"]);
    const state = await loadRunState(report.stateDir);
    expect(originsOf(state.evidence)).toEqual([undefined, { by: "operator", dispatchKey: CHECK_KEY }, { by: "graph", dispatchKey: CHECK_KEY }]);
  }, 60_000);
});

async function makeEnv(): Promise<{ taskPath: string; stateRoot: string }> {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), "gl-recheck-"));
  temps.push(taskDir);
  const repoPath = path.join(taskDir, "test-repo");
  await mkdir(repoPath, { recursive: true });
  const git = (...args: string[]) => execFileAsync("git", args, { cwd: repoPath });
  await git("init", "-q");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await writeFile(path.join(repoPath, "README.md"), "repo\n", "utf8");
  await git("add", "README.md");
  await git("commit", "-q", "-m", "init");
  await mkdir(path.join(taskDir, "plugins"), { recursive: true });
  await symlink(helloBundle, path.join(taskDir, "plugins/hello"));
  const taskPath = path.join(taskDir, "task.yaml");
  await writeFile(taskPath, `graph: hello\nrepo: ./test-repo\nrequest: |\n  Create GREETING.txt.\n`, "utf8");
  return { taskPath, stateRoot: path.join(taskDir, "state") };
}
