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
  BUILTIN_DIAGNOSE_EXECUTOR_ID,
  createScriptedGraph,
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
import { recordCheckJob } from "./recheck.js";
import { reconcilePendingDispatch } from "./reconcile.js";
import type { DurableRunState } from "./state.js";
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
  reason: "the operator raised the host limits; run the e2e check again",
  action: { type: "validate", validate: { stageId, rerun: { requirementId } } },
});

/** A job as the runner saw it, without the executor digest the controller pins. */
const unpinned = (job: JobSpec): JobSpec => ({ ...job, ...(job.executor !== undefined ? { executor: { id: job.executor.id } } : {}) });

describe("re-running a requirement's check (validate with rerun)", () => {
  it("runs the job that produced the evidence again on the current candidate and validates the stage on the fresh evidence", async () => {
    const env = await makeEnv();
    const controller = createController();
    const ran = recordingRunner([writes, e2e(2, 440_000), e2e(0, 300_000)]);
    const seen: SupervisorInput[] = [];
    const reads: unknown[] = [];
    const report = await controller.run({
      taskPath: env.taskPath,
      plugin: graph(failsThenSupervises).plugin,
      validators,
      runner: ran.runner,
      stateRoot: env.stateRoot,
      runId: "rerun",
      supervisor: createScriptedSupervisor({
        decisions: [
          (input): SupervisorProposal => {
            seen.push(input);
            return rerun("independent-review");
          },
          async (input): Promise<SupervisorProposal> => {
            seen.push(input);
            // The inspection tools read a cited artifact; this run's check kept none.
            const ref = e2eRuns(input.view.evidence).at(-1)!.ref;
            reads.push(await input.inspect!.readArtifact!({ ref, path: "agent.log" }));
            return stop({ reason: "complete", blocker: "none" }, "the rerun passed");
          },
        ],
      }),
    });
    expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("succeeded");
    // The same job, unchanged, ran twice: a re-execution within the stage, not a new kind of work.
    expect(ran.jobs.map((j) => j.stageId)).toEqual(["write", "review", "review"]);
    expect(unpinned(ran.jobs[2]!)).toEqual(unpinned(ran.jobs[1]!));

    const state = await loadRunState(report.stateDir);
    const runs = e2eRuns(state.evidence);
    expect(runs).toHaveLength(2);
    expect(state.rechecks).toEqual([
      expect.objectContaining({
        requirementId: "independent-review",
        stageId: "review",
        by: "supervisor",
        job: "ok",
        evidenceRefs: [runs[1]!.ref],
        validation: expect.objectContaining({ accepted: true }),
      }),
    ]);
    expect(state.rechecks![0]!.sourceOperationId).toBe((runs[0]!.payload as { producer: { operationId: string } }).producer.operationId);
    expect(state.receipts.find((r) => r.stageId === "review" && r.valid)?.evidenceRefs).toContain(runs[1]!.ref);
    // The rerun is charged one job, like any other.
    expect(seen[0]!.view.budgets.jobs - seen[1]!.view.budgets.jobs).toBe(1);
    // The supervisor's next turn hears what the recheck did.
    expect(seen[0]!.view.recheckable).toEqual(["independent-review"]);
    expect(reads).toEqual([{ error: expect.stringMatching(/cites no artifact/) }]);
    expect(seen[1]!.lastSettlement?.facts.join("\n")).toMatch(/recheck of independent-review: ran the job of op-[^ ]+ again on the current candidate .*stage review validated and accepted/);
    expect(state.remedies?.some((r) => r.condition === "recheck of independent-review (supervisor)")).toBe(true);
    const inspected = await controller.inspect(report.stateDir);
    expect(inspected.rechecks).toHaveLength(1);
    expect(inspected.recheckable).toEqual([expect.objectContaining({ requirementId: "independent-review", stageId: "review" })]);
  }, 60_000);

  it("refuses a second recheck on a candidate the first one already judged, and says what could change the outcome", async () => {
    const env = await makeEnv();
    const controller = createController();
    const ran = recordingRunner([writes, e2e(1, 100), e2e(1, 200)]);
    const rejections: string[] = [];
    const proposals: SupervisorProposal[] = [rerun("greeting-bytes", "write"), rerun("independent-review"), rerun("independent-review")];
    const report = await controller.run({
      taskPath: env.taskPath,
      plugin: graph(failsThenSupervises).plugin,
      validators,
      runner: ran.runner,
      stateRoot: env.stateRoot,
      runId: "repeats",
      supervisor: createScriptedSupervisor({
        decisions: [
          ...proposals.map((p) => (input: SupervisorInput): SupervisorProposal => {
            if (input.rejection !== undefined) rejections.push(input.rejection.reason);
            return p;
          }),
          (input: SupervisorInput): SupervisorProposal => {
            if (input.rejection !== undefined) rejections.push(input.rejection.reason);
            return stop({ reason: "the e2e check keeps failing", blocker: "e2e", retryable: false }, "stop");
          },
        ],
      }),
    });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("the e2e check keeps failing");
    expect(rejections).toHaveLength(2);
    // Write has no read-only command job to run again: refused before anything ran.
    expect(rejections[0]).toMatch(/recheck rejected.*no read-only command job of stage write has settled/);
    // The second recheck of the requirement would repeat the first: refused, with the reason and what could change it.
    expect(rejections[1]).toMatch(/recheck rejected.*already ran on this candidate and returned failed: e2e exited 1.*cannot change that.*edit the candidate.*repair the plugin or validator/);
    const state = await loadRunState(report.stateDir);
    expect(state.rechecks?.map((r) => r.validation?.accepted)).toEqual([false]);
    expect(e2eRuns(state.evidence)).toHaveLength(2);
    expect(ran.jobs).toHaveLength(3);
  }, 60_000);

  it("allows a recheck again once the candidate changed, and carries the graph's own words into the supervisor's work job", async () => {
    const env = await makeEnv();
    const controller = createController();
    const rewrites: ScriptedJobHandler = async (_job, ctx: JobContext) => {
      await writeFile(path.join(ctx.worktreePath, "GREETING.txt"), "Hello, GraphLoom! (fixed)\n");
      return { status: "ok", summary: "edited" };
    };
    const ran = recordingRunner([writes, e2e(1, 100), rewrites, e2e(0, 200)]);
    const rejections: string[] = [];
    const views: RunView[] = [];
    const workJob: JobSpec = { stageId: "review", kind: "agent", purpose: "work", instruction: "Fix what the e2e check reports", writeScope: ["GREETING.txt"] };
    const broadened: JobSpec = {
      stageId: "review",
      kind: "command",
      purpose: "check",
      readOnly: true,
      instruction: "Run the whole e2e suite",
      input: { commands: [{ id: "wide", argv: ["make"] }] },
    };
    const note = (input: SupervisorInput) => {
      views.push(input.view);
      if (input.rejection !== undefined) rejections.push(input.rejection.reason);
    };
    const report = await controller.run({
      taskPath: env.taskPath,
      plugin: graph(failsThenSupervises).plugin,
      validators,
      runner: ran.runner,
      stateRoot: env.stateRoot,
      runId: "verbatim",
      supervisor: createScriptedSupervisor({
        decisions: [
          // Re-composing the graph's check at a wider scope is refused in-turn; the editing job that follows is admitted.
          (input): SupervisorProposal => (note(input), { reason: "lint everything", action: { type: "dispatch", job: broadened } }),
          (input): SupervisorProposal => (note(input), { reason: "edit the greeting", action: { type: "dispatch", job: workJob } }),
          (input): SupervisorProposal => (note(input), rerun("independent-review")),
          (input): SupervisorProposal => (note(input), stop({ reason: "complete", blocker: "none" }, "the rerun passed")),
        ],
      }),
    });
    // The edit made the write stage's receipt stale, so the run ends at the supervisor's stop, not at success.
    expect(report.stopReason).toBe("complete");
    expect(rejections).toHaveLength(1);
    expect(rejections[0]).toMatch(/graph check recomposed.*"Final e2e check".*validate \{"rerun": \{"requirementId": "independent-review"\}\}.*job\.justification/);
    // The case file names the graph's job per requirement, verbatim.
    expect(views[0]!.recheckJobs).toEqual([
      expect.objectContaining({ requirementId: "independent-review", stageId: "review", instruction: "Final e2e check", input: { commands: [{ id: "e2e", argv: ["make", "e2e"] }] } }),
    ]);
    // The supervisor's work job carries the graph's own requirement statement and check command after its instruction.
    const work = ran.jobs[2]!;
    expect(work.instruction.startsWith("Fix what the e2e check reports")).toBe(true);
    expect(work.instruction).toContain("Requirement independent-review: An independent read-only reviewer approves");
    expect(work.instruction).toContain('Graph check "Final e2e check"');
    expect(work.instruction).toContain('e2e: ["make","e2e"]');
    // The candidate changed, so the same check ran again and its outcome was judged afresh.
    const state = await loadRunState(report.stateDir);
    expect(state.rechecks?.map((r) => r.job)).toEqual(["ok"]);
    expect(ran.jobs.map((j) => j.stageId)).toEqual(["write", "review", "review", "review"]);
  }, 60_000);

  it("is a supervisor action: a graph that proposes it is stopped as a plugin defect", async () => {
    const env = await makeEnv();
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: graph([...failsThenSupervises.slice(0, 5), rerun("independent-review")]).plugin,
      validators,
      runner: recordingRunner([writes, e2e(1, 100)]).runner,
      stateRoot: env.stateRoot,
      runId: "graph-rerun",
    });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("recheck rejected");
    expect(report.blocker).toMatch(/supervisor action/);
  }, 60_000);
});

describe("resume --recheck <requirement>", () => {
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

  it("runs the check again before the graph is asked, validates its stage, and the graph goes on from the fresh receipt", async () => {
    const { controller, report } = await stoppedOnFailedCheck("operator");
    const before = await loadRunState(report.stateDir);
    const resumed = graph([stop({ reason: "complete", blocker: "none" }, "done")]);
    const ran = recordingRunner([e2e(0, 300_000)]);
    const done = await controller.resume({
      runRef: report.stateDir,
      plugin: resumed.plugin,
      validators,
      runner: ran.runner,
      supervisor: createScriptedSupervisor({ decisions: [] }),
      recheck: { requirementId: "independent-review" },
    });
    expect(done.status, `${done.stopReason}: ${done.blocker}`).toBe("succeeded");
    expect(ran.jobs.map((j) => j.instruction)).toEqual(["Final e2e check"]);
    // The graph's first look already has the rerun's evidence and the stage's receipt.
    const view = resumed.views[0]!;
    const fresh = e2eRuns(view.evidence).at(-1)!;
    expect(fresh.generation).toBeGreaterThan(before.generation);
    expect(view.receipts.some((r) => r.stageId === "review" && r.valid && r.evidenceRefs.includes(fresh.ref))).toBe(true);
    const state = await loadRunState(report.stateDir);
    expect(state.rechecks).toEqual([expect.objectContaining({ requirementId: "independent-review", by: "operator", job: "ok", validation: expect.objectContaining({ accepted: true }) })]);
    expect(state.remedies?.some((r) => r.remedy === "ran the graph again: the operator asked to run the check of independent-review again")).toBe(true);
    expect(state.pendingRecheck).toBeUndefined();
  }, 60_000);

  it("carries the recheck through a retry its executor asked for: the retry's run is validated", async () => {
    const { controller, report } = await stoppedOnFailedCheck("retried");
    const ran = recordingRunner([() => ({ status: "failed", summary: "docker daemon restarting", retryLimit: 1 }), e2e(0, 300_000)]);
    const done = await controller.resume({
      runRef: report.stateDir,
      plugin: graph([stop({ reason: "complete", blocker: "none" }, "done")]).plugin,
      validators,
      runner: ran.runner,
      supervisor: createScriptedSupervisor({ decisions: [] }),
      recheck: { requirementId: "independent-review" },
    });
    expect(done.status, `${done.stopReason}: ${done.blocker}`).toBe("succeeded");
    expect(ran.jobs).toHaveLength(2);
    const state = await loadRunState(report.stateDir);
    expect(state.rechecks).toEqual([expect.objectContaining({ job: "ok", validation: expect.objectContaining({ accepted: true }) })]);
  }, 60_000);

  it("refuses a requirement the run cannot recheck, changing nothing", async () => {
    const { controller, report } = await stoppedOnFailedCheck("refused");
    const before = await loadRunState(report.stateDir);
    const idle = graph([]);
    for (const [requirementId, message] of [
      ["no-such", /declares no requirement no-such/],
      ["greeting-bytes", /no read-only command job of stage write has settled/],
    ] as const) {
      const attempt = controller.resume({ runRef: report.stateDir, plugin: idle.plugin, validators, runner: recordingRunner([]).runner, recheck: { requirementId } });
      await expect(attempt).rejects.toThrow(RequestRefusedError);
      await expect(attempt).rejects.toThrow(message);
    }
    const after = await loadRunState(report.stateDir);
    expect(after.stateRevision).toBe(before.stateRevision);
    expect(after.pendingRecheck).toBeUndefined();
    expect(idle.views).toEqual([]);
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

describe("which jobs a recheck runs again, and a recheck a stop interrupted", () => {
  it("keeps read-only command checks, never a diagnostic one by purpose or executor", () => {
    const base = { checkJobs: [] } as unknown as DurableRunState;
    const keep = (job: JobSpec) => recordCheckJob(base, { job, operationId: "op-1", confined: false, evidenceRefs: [] }).checkJobs ?? [];
    expect(keep(E2E_JOB)).toHaveLength(1);
    expect(keep({ ...E2E_JOB, purpose: "diagnostic" })).toEqual([]);
    expect(keep({ ...E2E_JOB, executor: { id: BUILTIN_DIAGNOSE_EXECUTOR_ID } })).toEqual([]);
    expect(keep({ ...E2E_JOB, readOnly: false, writeScope: ["x"] })).toEqual([]);
    expect(keep({ ...E2E_JOB, kind: "agent" })).toEqual([]);
  });

  it("queues a recheck again when its dispatch never ran or was cut off, so the resume still honours it", async () => {
    const request = { requirementId: "independent-review", stageId: "review", by: "operator" as const, sourceOperationId: "op-3-aa", at: "2026-12-02T00:00:00.000Z" };
    for (const status of ["waiting", "pending"] as const) {
      const state = {
        outstanding: [{ operationId: "op-9-bb", kind: "dispatch", stageId: "review" }],
        budgets: { jobs: 5 },
        pendingDispatch: { operationId: "op-9-bb", generation: 2, stageId: "review", status, job: { ...E2E_JOB, executor: { id: "graphloom.command/run", digest: "abc" } }, recheck: { ...request, confined: false } },
      } as unknown as DurableRunState;
      const reconciled = await reconcilePendingDispatch(state);
      expect(reconciled.settled).toBe(true);
      expect(reconciled.state.pendingDispatch).toBeUndefined();
      expect(reconciled.state.pendingRecheck).toEqual({ ...request, confined: false, job: { ...E2E_JOB, executor: { id: "graphloom.command/run" } } });
    }
  });
});
