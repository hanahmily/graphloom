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
  dispatch,
  dispatchBatch,
  stop,
  type EvidenceRecord,
  type GraphDecision,
  type GraphDefinition,
  type JobSpec,
  BUILTIN_AGENT_EXECUTOR_ID,
  type RunView,
  type ScriptedAdvance,
} from "@graphloom/sdk";
import type { JobContext, JobResult, Runner } from "@graphloom/runner";
import { createController, loadRunState, saveRunState } from "./index.js";
import { HELLO_VERSION } from "./testing/hello-version.js";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const helloBundle = path.join(path.resolve(here, "../../.."), "examples/plugins/hello");

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop()!, { recursive: true, force: true });
});

const definition: GraphDefinition = {
  graphId: "hello",
  version: HELLO_VERSION,
  stages: [
    { id: "write", name: "Write", requirementIds: ["greeting-bytes"] },
    { id: "review", name: "Review", requirementIds: ["independent-review"] },
  ],
  requirements: [
    { id: "greeting-bytes", statement: "GREETING.txt contains exactly the UTF-8 bytes Hello, GraphLoom!\\n and is the only changed path in the workspace (excluding Git metadata).", evidenceSchema: "workspace-bytes-v1" },
    { id: "independent-review", statement: "An independent read-only reviewer approves the current GREETING.txt revision against the pinned task.", evidenceSchema: "review-verdict-v1" },
  ],
  defaultValidators: [
    { requirementId: "greeting-bytes", validatorId: "exact-greeting", version: "1" },
    { requirementId: "independent-review", validatorId: "independent-reviewer", version: "1", independence: "separate-reviewer" },
  ],
};
const validators = {};

const probe = (i: number, extra: Partial<JobSpec> = {}): JobSpec => ({
  stageId: "write",
  kind: "agent",
  purpose: "diagnostic",
  readOnly: true,
  instruction: `probe-${i}`,
  ...extra,
});

/** The names of the probes whose evidence the run holds, in evidence order. */
function probed(evidence: EvidenceRecord[]): string[] {
  return evidence.flatMap((e) => {
    const p = e.payload as { probe?: string } | undefined;
    return p?.probe !== undefined ? [p.probe] : [];
  });
}

interface Track {
  started: string[];
  running: number;
  peak: number;
}

/**
 * A runner whose jobs finish in the order `finishOrder` lists their probe names, whatever order
 * they start in; a probe in `failing` reports a definite failure, one in `crash` throws.
 */
function gated(options: { max?: number; holdMs?: number; metered?: boolean[]; finishOrder?: string[]; failing?: string[]; crash?: string[]; track?: Track }): Runner {
  const track = options.track ?? { started: [], running: 0, peak: 0 };
  const order = options.finishOrder;
  const waiters = new Map<string, () => void>();
  const finished = new Set<string>();
  let released = 0;
  const releaseNext = () => {
    // None goes until as many run as the runner takes at once, in whatever order they started: a first finisher that
    // started early would otherwise be gone before the last one runs. Then the next in the finish order goes.
    if (order === undefined || track.started.length < Math.min(options.max ?? 1, order.length)) return;
    while (released < order.length && track.started.includes(order[released]!)) {
      const name = order[released]!;
      released += 1;
      waiters.get(name)?.();
      finished.add(name);
    }
  };
  return {
    ...(options.max !== undefined ? { maxConcurrentJobs: options.max } : {}),
    async runJob(job: JobSpec, ctx: JobContext): Promise<JobResult> {
      const name = job.instruction;
      track.started.push(name);
      track.running += 1;
      track.peak = Math.max(track.peak, track.running);
      try {
        if (order !== undefined) {
          const turn = new Promise<void>((resolve) => waiters.set(name, resolve));
          releaseNext();
          // Only a controller that starts fewer jobs at once than the runner takes ever waits this out.
          await Promise.race([turn, new Promise<void>((resolve) => setTimeout(resolve, 20_000).unref())]);
        }
        // A metered job reserves model calls as a harness does, one per request, until refused.
        if (name === "probe-0" && options.metered !== undefined) {
          for (let i = 0; i < 8; i += 1) options.metered.push((await ctx.children?.reserveModelCall()) ?? false);
        }
        if (options.holdMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.holdMs));
        if (options.crash?.includes(name)) throw new Error(`controller died during ${name}`);
        const base = { runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation };
        if (options.failing?.includes(name)) return { ...base, status: "failed", summary: `${name} failed`, effects: "none" };
        return { ...base, status: "ok", summary: name, evidence: [{ kind: "other", payload: { probe: name } }] };
      } finally {
        track.running -= 1;
        releaseNext();
      }
    },
  };
}

async function makeEnv(budgets: Record<string, number> = {}): Promise<{ taskPath: string; stateRoot: string }> {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), "gl-batch-"));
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
  const lines = Object.entries(budgets).map(([k, v]) => `  ${k}: ${v}\n`).join("");
  await writeFile(taskPath, `graph: hello\nrepo: ./test-repo\nrequest: |\n  Create GREETING.txt.\n${lines.length > 0 ? `budgets:\n${lines}` : ""}`, "utf8");
  return { taskPath, stateRoot: path.join(taskDir, "state") };
}

const done = stop({ reason: "complete", blocker: "none" }, "done");

describe("dispatch_batch", () => {
  it("settles the jobs in index order whatever order they finish in, and the graph sees the whole batch", async () => {
    const env = await makeEnv();
    const track: Track = { started: [], running: 0, peak: 0 };
    let seen: string[] = [];
    const plugin = createScriptedGraph({
      definition,
      advances: [
        dispatchBatch([probe(0, { tag: "t0" }), probe(1, { tag: "t1" }), probe(2, { tag: "t2" })], "probe three"),
        (view: RunView): GraphDecision => {
          seen = probed(view.evidence);
          return done;
        },
      ],
    });
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin,
      validators,
      runner: gated({ max: 3, finishOrder: ["probe-2", "probe-1", "probe-0"], track }),
      stateRoot: env.stateRoot,
      runId: "batch-order",
    });
    expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("stopped");
    expect(track.peak).toBe(3);
    // Finished 2, 1, 0; settled 0, 1, 2.
    expect(seen).toEqual(["probe-0", "probe-1", "probe-2"]);
    const state = await loadRunState(report.stateDir);
    expect(state.pendingBatch).toBeUndefined();
    expect(state.pendingDispatch).toBeUndefined();
    expect(state.outstanding).toEqual([]);
    const ops = state.evidence.map((e) => (e.payload as { producer?: { operationId?: string } }).producer?.operationId);
    expect(ops.map((o) => o?.split("#")[1])).toEqual(["0", "1", "2"]);
    // The job's own tag reaches its evidence's producer, unread.
    expect(state.evidence.map((e) => (e.payload as { producer?: { tag?: string } }).producer?.tag)).toEqual(["t0", "t1", "t2"]);
    expect(new Set(ops.map((o) => o?.split("#")[0])).size).toBe(1);
    expect(state.budgets.jobs).toBe(state.intake.budgets.jobs - 3);
    expect(state.budgets.agentInvocations).toBe(state.intake.budgets.agentInvocations - 3);
  }, 60_000);

  it("dates each job's agent session by its own run, not by when the batch got to settle it", async () => {
    const env = await makeEnv();
    const plugin = createScriptedGraph({ definition, advances: [dispatchBatch([probe(0), probe(1)], "probe two"), () => done] });
    // probe-0 runs 600 ms, probe-1 returns at once: probe-1 is recorded after probe-0, but ran and ended first.
    const runner: Runner = {
      maxConcurrentJobs: 2,
      async runJob(job: JobSpec, ctx: JobContext): Promise<JobResult> {
        if (job.instruction === "probe-0") await new Promise((resolve) => setTimeout(resolve, 600));
        return { runId: ctx.runId, operationId: ctx.operationId, generation: ctx.generation, status: "ok", summary: job.instruction, sessionRef: `s-${job.instruction}` };
      },
    };
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators, runner, stateRoot: env.stateRoot, runId: "batch-session-times" });
    expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("stopped");
    const sessions = (await loadRunState(report.stateDir)).agentSessions ?? [];
    const [slow, fast] = ["s-probe-0", "s-probe-1"].map((ref) => sessions.find((x) => x.sessionRef === ref)!);
    const ms = (x: { startedAt?: string; settledAt: string }) => Date.parse(x.settledAt) - Date.parse(x.startedAt!);
    expect(ms(slow!)).toBeGreaterThanOrEqual(500);
    expect(ms(fast!)).toBeLessThan(400);
    expect(Date.parse(fast!.settledAt)).toBeLessThan(Date.parse(slow!.settledAt));
  }, 60_000);

  it("runs one job at a time unless the runner allows more, and clamps a larger limit to the runner's maximum", async () => {
    for (const [max, limit, peak] of [[undefined, undefined, 1], [undefined, 8, 1], [2, 8, 2], [8, 3, 3], [8, undefined, 4]] as const) {
      const env = await makeEnv();
      const track: Track = { started: [], running: 0, peak: 0 };
      const plugin = createScriptedGraph({
        definition,
        advances: [dispatchBatch([probe(0), probe(1), probe(2), probe(3)], "probe four", limit !== undefined ? { limit } : {}), done],
      });
      const report = await createController().run({
        taskPath: env.taskPath,
        plugin,
        validators,
        // Jobs hold for a moment so concurrent ones overlap.
        runner: gated({ ...(max !== undefined ? { max } : {}), holdMs: 400, track }),
        stateRoot: env.stateRoot,
        runId: `batch-cap-${String(max)}-${String(limit)}`,
      });
      expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("stopped");
      expect(track.started).toHaveLength(4);
      expect(track.peak, `max ${String(max)} limit ${String(limit)}`).toBe(peak);
    }
  }, 60_000);

  it("refuses a batch whole when the agent budget cannot cover every job, as a single dispatch is refused", async () => {
    const env = await makeEnv({ agentInvocations: 4, recoveryReserve: 1 });
    const track: Track = { started: [], running: 0, peak: 0 };
    // Four invocations with a reserve of one leave three; a batch of four does not fit, though each job alone would.
    const plugin = createScriptedGraph({ definition, advances: [dispatchBatch([probe(0), probe(1), probe(2), probe(3)], "probe four"), done] });
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators, runner: gated({ max: 4, track }), stateRoot: env.stateRoot, runId: "batch-budget" });
    expect(track.started).toEqual([]);
    const state = await loadRunState(report.stateDir);
    expect(state.pendingBatch).toBeUndefined();
    expect(state.outstanding).toEqual([]);
    expect(state.budgets.agentInvocations).toBe(4);
    expect(state.budgets.jobs).toBe(state.intake.budgets.jobs);
    expect(state.mode).toBe("recovery");
    expect(state.recoveryTrigger?.code).toBe("recovery_budget_reached");
  }, 60_000);

  it("keeps each job of a batch the invocation it was admitted with when a sibling meters its model calls", async () => {
    // Four invocations, a reserve of one: three jobs fit exactly. The first job may not spend the others' share.
    const env = await makeEnv({ agentInvocations: 4, recoveryReserve: 1 });
    const metered: boolean[] = [];
    const plugin = createScriptedGraph({ definition, advances: [dispatchBatch([probe(0), probe(1), probe(2)], "probe three"), done] });
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators, runner: gated({ max: 1, metered }), stateRoot: env.stateRoot, runId: "batch-metered" });
    expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("stopped");
    expect(metered.filter(Boolean)).toHaveLength(1);
    const state = await loadRunState(report.stateDir);
    expect(state.budgets.agentInvocations).toBe(1);
    expect(probed(state.evidence)).toEqual(["probe-0", "probe-1", "probe-2"]);
  }, 60_000);

  /** A run stopped before it did anything, with the agent executor asked to wait `waitS` seconds before it runs again. */
  async function waitingRun(env: { taskPath: string; stateRoot: string }, runId: string, waitS: number): Promise<{ stateDir: string; retryAt: string; waitMs: number }> {
    const first = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [stop({ reason: "paused", blocker: "none" }, "pause")] }),
      validators,
      runner: gated({}),
      stateRoot: env.stateRoot,
      runId,
    });
    const state = await loadRunState(first.stateDir);
    const retryAt = new Date(Date.now() + waitS * 1000).toISOString();
    await saveRunState({ ...state, executorRetryAt: { [BUILTIN_AGENT_EXECUTOR_ID]: retryAt }, stateRevision: state.stateRevision + 1 });
    return { stateDir: first.stateDir, retryAt, waitMs: state.budgets.waitMs ?? 0 };
  }

  it("leaves the wait budget and the executor's retry time untouched when the batch is refused for budget", async () => {
    const env = await makeEnv({ jobs: 2 });
    const before = await waitingRun(env, "batch-refused-wait", 30);
    const track: Track = { started: [], running: 0, peak: 0 };
    const report = await createController().resume({
      runRef: before.stateDir,
      plugin: createScriptedGraph({ definition, advances: [dispatchBatch([probe(0), probe(1), probe(2)], "probe three"), done] }),
      validators,
      runner: gated({ max: 3, track }),
      stateRoot: env.stateRoot,
    });
    expect(report.blocker).toBe("jobs");
    expect(track.started).toEqual([]);
    const state = await loadRunState(report.stateDir);
    expect(state.budgets.waitMs ?? 0).toBe(before.waitMs);
    expect(state.executorRetryAt).toEqual({ [BUILTIN_AGENT_EXECUTOR_ID]: before.retryAt });
  }, 60_000);

  it("leaves the batch for resume when a stop lands during its initial wait, and resume refunds the wait", async () => {
    const env = await makeEnv({ waitMs: 600_000 });
    const before = await waitingRun(env, "batch-stop-wait", 20);
    const controller = createController();
    const track: Track = { started: [], running: 0, peak: 0 };
    const running = controller.resume({
      runRef: before.stateDir,
      plugin: createScriptedGraph({ definition, advances: [dispatchBatch([probe(0), probe(1)], "probe two"), done] }),
      validators,
      runner: gated({ max: 2, track }),
      stateRoot: env.stateRoot,
    });
    // The batch is admitted and waiting for the executor's retry time when the operator stops the run.
    for (let i = 0; i < 100 && (await loadRunState(before.stateDir)).pendingBatch === undefined; i += 1) await new Promise((r) => setTimeout(r, 50));
    await controller.stop(before.stateDir);
    const stopped = await running;
    expect(stopped.status).toBe("stopped");
    expect(track.started).toEqual([]);
    const held = await loadRunState(before.stateDir);
    expect(held.pendingBatch?.entries.map((e) => e.index)).toEqual([0, 1]);
    const charged = held.budgets.waitMs ?? 0;
    expect(charged).toBeLessThan(before.waitMs);

    const resumed = await controller.resume({
      runRef: before.stateDir,
      plugin: createScriptedGraph({ definition, advances: [done] }),
      validators,
      runner: gated({ track }),
      stateRoot: env.stateRoot,
    });
    expect(resumed.status, `${resumed.stopReason}: ${resumed.blocker}`).toBe("stopped");
    const state = await loadRunState(resumed.stateDir);
    expect(state.pendingBatch).toBeUndefined();
    expect(state.outstanding).toEqual([]);
    // The wait it never served is given back and the executor still has to wait.
    expect(state.budgets.waitMs ?? 0).toBeGreaterThan(charged);
    expect(state.executorRetryAt?.[BUILTIN_AGENT_EXECUTOR_ID]).toBeDefined();
  }, 60_000);

  it("refuses a batch whole when the jobs budget cannot cover it, with a single dispatch's blocker", async () => {
    const env = await makeEnv({ jobs: 2 });
    const track: Track = { started: [], running: 0, peak: 0 };
    const plugin = createScriptedGraph({ definition, advances: [dispatchBatch([probe(0), probe(1), probe(2)], "probe three"), done] });
    const report = await createController().run({ taskPath: env.taskPath, plugin, validators, runner: gated({ max: 3, track }), stateRoot: env.stateRoot, runId: "batch-jobs" });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toBe("budgets exhausted");
    expect(report.blocker).toBe("jobs");
    expect(track.started).toEqual([]);
    expect((await loadRunState(report.stateDir)).budgets.jobs).toBe(2);
  }, 60_000);

  it("settles a failed job as its own failure at its index and goes on with the rest", async () => {
    const env = await makeEnv();
    let seen: string[] = [];
    const returned = (i: number) => probe(i, { onFailure: "return" });
    const plugin = createScriptedGraph({
      definition,
      advances: [
        dispatchBatch([returned(0), returned(1), returned(2)], "probe three"),
        (view: RunView): GraphDecision => {
          seen = probed(view.evidence);
          return done;
        },
      ],
    });
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin,
      validators,
      runner: gated({ max: 3, failing: ["probe-1"], finishOrder: ["probe-2", "probe-1", "probe-0"] }),
      stateRoot: env.stateRoot,
      runId: "batch-failure",
    });
    expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("stopped");
    expect(seen).toEqual(["probe-0", "probe-2"]);
    const state = await loadRunState(report.stateDir);
    const failures = state.evidence.filter((e) => JSON.stringify(e.payload).includes("executorFailure"));
    expect(failures).toHaveLength(1);
    expect(JSON.stringify(failures[0]!.payload)).toContain("#1");
    // The failure sits between the two receipts, at its own index.
    const ops = state.evidence.map((e) => (e.payload as { producer?: { operationId?: string } }).producer?.operationId?.split("#")[1]);
    expect(ops).toEqual(["0", "1", "2"]);
  }, 60_000);

  it("ends the batch at a failure that needs recovery or a stop: the jobs after it are not settled", async () => {
    const env = await makeEnv();
    const plugin = createScriptedGraph({ definition, advances: [dispatchBatch([probe(0), probe(1), probe(2)], "probe three"), done] });
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin,
      validators,
      runner: gated({ max: 3, failing: ["probe-1"], finishOrder: ["probe-2", "probe-1", "probe-0"] }),
      stateRoot: env.stateRoot,
      runId: "batch-failure-stop",
    });
    expect(report.status).toBe("stopped");
    expect(report.stopReason).toContain("job failed");
    const state = await loadRunState(report.stateDir);
    expect(probed(state.evidence)).toEqual(["probe-0"]);
    // Index 2 finished first but never settled; a resume reconciles it as a dropped read-only job.
    expect(state.pendingBatch?.entries.map((e) => e.index)).toEqual([2]);
  }, 60_000);

  it("keeps the settled jobs of a batch the controller died in and runs the rest again on resume", async () => {
    const env = await makeEnv();
    const controller = createController();
    const first = createScriptedGraph({ definition, advances: [dispatchBatch([probe(0), probe(1), probe(2)], "probe three"), done] });
    await expect(
      controller.run({
        taskPath: env.taskPath,
        plugin: first,
        validators,
        // Probe 0 settles, then the controller dies while 1 and 2 are out.
        runner: gated({ max: 3, finishOrder: ["probe-0", "probe-2", "probe-1"], crash: ["probe-1"] }),
        stateRoot: env.stateRoot,
        runId: "batch-crash",
      }),
    ).rejects.toThrow("controller died during probe-1");
    const crashed = await loadRunState(path.join(env.stateRoot, "batch-crash"));
    expect(probed(crashed.evidence)).toEqual(["probe-0"]);
    expect(crashed.pendingBatch?.entries.map((e) => e.index)).toEqual([1, 2]);

    // The resumed graph asks for what has no receipt yet.
    const track: Track = { started: [], running: 0, peak: 0 };
    let seen: string[] = [];
    const advances: ScriptedAdvance[] = [
      (view: RunView): GraphDecision => {
        const have = new Set(probed(view.evidence));
        const owed = [0, 1, 2].filter((i) => !have.has(`probe-${i}`));
        return dispatchBatch(owed.map((i) => probe(i)), "probe what is owed");
      },
      (view: RunView): GraphDecision => {
        seen = probed(view.evidence);
        return done;
      },
    ];
    const report = await controller.resume({
      runRef: crashed.stateDir,
      plugin: createScriptedGraph({ definition, advances }),
      validators,
      runner: gated({ max: 3, track }),
      stateRoot: env.stateRoot,
    });
    expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("stopped");
    expect(track.started.sort()).toEqual(["probe-1", "probe-2"]);
    expect(seen).toEqual(["probe-0", "probe-1", "probe-2"]);
    const state = await loadRunState(report.stateDir);
    expect(state.pendingBatch).toBeUndefined();
    expect(state.outstanding).toEqual([]);
  }, 60_000);

  it("refuses a job that is not a read-only diagnostic, or a batch of several stages, before anything runs", async () => {
    expect(() => dispatchBatch([probe(0, { readOnly: false, writeScope: ["a"] })], "writers")).toThrow(/read-only diagnostic/);
    expect(() => dispatchBatch([probe(0, { purpose: "work" })], "work")).toThrow(/read-only diagnostic/);
    expect(() => dispatchBatch([probe(0), probe(1, { stageId: "review" })], "stages")).toThrow(/share one stage/);
    expect(() => dispatchBatch([], "none")).toThrow(/1-8 jobs/);
    expect(() => dispatchBatch(Array.from({ length: 9 }, (_, i) => probe(i)), "many")).toThrow(/1-8 jobs/);
    expect(() => dispatchBatch([probe(0, { continueFrom: "op-1" })], "session")).toThrow(/no checkout, tools or continued session/);

    // A plugin that skips the helper is refused at the wire, with nothing run.
    const env = await makeEnv();
    const track: Track = { started: [], running: 0, peak: 0 };
    const bad: GraphDecision = { action: { type: "dispatch_batch", jobs: [probe(0, { purpose: "work", readOnly: false, writeScope: ["x"] })] }, reason: "bad" };
    await expect(
      createController().run({
        taskPath: env.taskPath,
        plugin: createScriptedGraph({ definition, advances: [bad, done] }),
        validators,
        runner: gated({ track }),
        stateRoot: env.stateRoot,
        runId: "batch-bad",
      }),
    ).rejects.toThrow(/read-only diagnostic/);
    expect(track.started).toEqual([]);
  }, 60_000);

  it("leaves a single dispatch alone", async () => {
    const env = await makeEnv();
    const track: Track = { started: [], running: 0, peak: 0 };
    const report = await createController().run({
      taskPath: env.taskPath,
      plugin: createScriptedGraph({ definition, advances: [dispatch(probe(0), "one"), done] }),
      validators,
      runner: gated({ track }),
      stateRoot: env.stateRoot,
      runId: "batch-single",
    });
    expect(report.status, `${report.stopReason}: ${report.blocker}`).toBe("stopped");
    expect(probed((await loadRunState(report.stateDir)).evidence)).toEqual(["probe-0"]);
  }, 60_000);
});
