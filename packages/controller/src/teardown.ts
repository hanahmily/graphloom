// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Run-end teardown (docs/design-typescript-core.md §20): the commands a graph
 * declares in `environment.teardown`, run once the run ends to remove what its
 * jobs left outside the worktree on purpose. The controller runs them through
 * the runner like the environment checks, records the outcome in the run's
 * state, and never reads what they do.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  builtinPinForKind,
  DEFAULT_TEARDOWN_TIMEOUT_MS,
  MAX_TEARDOWN_TIMEOUT_MS,
  RUN_ID_ENV,
  TEARDOWN_TRIGGER_ENV,
  type EnvironmentCommand,
  type JobSpec,
  type TeardownTrigger,
} from "@graphloom/sdk";
import type { Runner } from "@graphloom/runner";
import { commandOutcome, identityMismatch } from "./checkout.js";
import { resolveExecutorPin } from "./executor-catalog.js";
import { environmentInput } from "./prepare-cache.js";
import { classifyStop } from "./stop-class.js";
import { loadRunState, saveRunState, type DurableRunState, type TeardownRecord } from "./state.js";
import { withDirectoryLock } from "./lock.js";
import { runBaseCommit } from "./run-base-move.js";

/** The teardown commands the run's pinned definition declares; empty when it declares none. */
export function declaredTeardown(state: Pick<DurableRunState, "definition">): EnvironmentCommand[] {
  // A state written without a definition (a synthetic one, or a crash before intake finished) declares none.
  return (state.definition as Pick<DurableRunState, "definition">["definition"] | undefined)?.environment?.teardown ?? [];
}

/** Whether the run owes its teardown: one is declared and none succeeded in the current generation. */
export function teardownOwed(state: Pick<DurableRunState, "definition" | "teardown" | "generation">): boolean {
  if (declaredTeardown(state).length === 0) return false;
  return !(state.teardown?.status === "ok" && state.teardown.generation === state.generation);
}

/**
 * Why the controller's own loop ended the run, as a teardown trigger: it
 * succeeded, or stopped with a final stop other than an operator stop (which a
 * resume lifts). Undefined for a stop a resume may continue: its resources stay.
 */
export function runEndTrigger(state: Pick<DurableRunState, "status" | "stopReason" | "stopClass">): TeardownTrigger | undefined {
  if (state.status === "succeeded") return "succeeded";
  const stop = classifyStop(state);
  if (stop === undefined || stop.retryable || stop.liftedByResume === true) return undefined;
  return "final-stop";
}

/**
 * Run the declared teardown once, as one job of the built-in command executor
 * in the worktree (the state directory when the worktree is gone), every
 * command run even after one fails. Returns what it did; never throws for a
 * command's failure.
 */
export async function runTeardown(state: DurableRunState, runner: Runner, trigger: TeardownTrigger, signal: AbortSignal = new AbortController().signal): Promise<TeardownRecord> {
  const commands = declaredTeardown(state).map((c) => ({ ...c, timeoutMs: Math.min(c.timeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS, MAX_TEARDOWN_TIMEOUT_MS) }));
  const at = new Date().toISOString();
  const record = (status: TeardownRecord["status"], extra: Partial<TeardownRecord> = {}): TeardownRecord => ({ generation: state.generation, trigger, at, status, commands: [], ...extra });
  const resolved = resolveExecutorPin(state, builtinPinForKind("command"));
  if ("error" in resolved) return record("failed", { summary: resolved.error });
  const base = environmentInput(commands, state.intake.bundle.bundlePath, runBaseCommit(state));
  const job: JobSpec = {
    stageId: state.current.stageId,
    kind: "command",
    purpose: "diagnostic",
    instruction: "Run-end teardown the graph declares",
    readOnly: true,
    executor: resolved.pin,
    input: { ...base, continueOnFailure: true, env: { ...base.env, ...teardownEnv(state, trigger) } },
  };
  const operationId = `teardown-${state.generation}-${randomUUID().slice(0, 8)}`;
  const expected = { runId: state.runId, operationId, generation: state.generation };
  const cwd = existsSync(state.worktreePath) ? state.worktreePath : state.stateDir;
  let result;
  try {
    result = await runner.runJob(job, { ...expected, worktreePath: cwd, artifactDir: state.artifactDir, signal, ...(resolved.source !== undefined ? { executorSource: resolved.source } : {}) });
  } catch (err) {
    return record("failed", { summary: `teardown job failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000) });
  }
  const mismatch = identityMismatch(result, expected);
  if (mismatch !== undefined) return record("failed", { summary: `stale job result identity: ${mismatch}` });
  const outcomes = (result.evidence ?? []).map(commandOutcome).filter((o) => o !== undefined);
  const recorded = outcomes.map((o) => ({
    id: o.id,
    exitCode: o.exitCode,
    ...(o.timedOut === true ? { timedOut: true } : {}),
    ...(o.spawnError !== undefined ? { spawnError: o.spawnError.slice(0, 500) } : {}),
    ...(o.stderrTail !== undefined && o.stderrTail.trim() !== "" ? { stderrTail: o.stderrTail.slice(-1000) } : {}),
  }));
  const ran = new Set(recorded.map((c) => c.id));
  const missing = commands.filter((c) => !ran.has(c.id)).map((c) => c.id);
  const ok = result.status === "ok" && missing.length === 0 && recorded.every((c) => c.exitCode === 0 && c.timedOut !== true && c.spawnError === undefined);
  return record(ok ? "ok" : "failed", {
    commands: recorded,
    ...(result.status !== "ok" ? { summary: `${result.status}: ${result.summary}`.slice(0, 1000) } : missing.length > 0 ? { summary: `no result for ${missing.join(", ")}` } : {}),
  });
}

/**
 * What a teardown command sees beyond the checks' variables: the run's id, why
 * it runs, and a `PATH` with the run's pinned toolchains first, so a hub or a
 * delete, which do not run in the run's own process, finds the same tools the
 * jobs used.
 */
function teardownEnv(state: Pick<DurableRunState, "runId" | "toolchains">, trigger: TeardownTrigger): Record<string, string> {
  const env: Record<string, string> = { [RUN_ID_ENV]: state.runId, [TEARDOWN_TRIGGER_ENV]: trigger };
  const bins = (state.toolchains ?? []).map((p) => path.join(p.dir, "bin"));
  if (bins.length > 0) {
    const rest = (process.env.PATH ?? "").split(path.delimiter).filter((entry) => entry !== "" && !bins.includes(path.resolve(entry)));
    env.PATH = [...bins, ...rest].join(path.delimiter);
  }
  return env;
}

/** One line naming a failed teardown: the first failing command and its error, or the job's summary. */
export function describeTeardownFailure(record: TeardownRecord): string {
  const bad = record.commands.find((c) => c.exitCode !== 0 || c.timedOut === true || c.spawnError !== undefined);
  if (bad === undefined) return record.summary ?? "it did not finish";
  const how = bad.spawnError ?? (bad.timedOut === true ? "timed out" : bad.exitCode === null ? "was killed" : `exited ${bad.exitCode}`);
  const tail = (bad.stderrTail ?? "").trim().split("\n").slice(-2).join(" | ");
  return `${bad.id} ${how}${tail !== "" ? `: ${tail.slice(0, 300)}` : ""}`;
}

/** Record a teardown's outcome in the run's saved state (the caller holds the run lock). */
export async function saveTeardownRecord(stateDir: string, record: TeardownRecord): Promise<DurableRunState> {
  const saved = await loadRunState(stateDir);
  const next = { ...saved, teardown: record };
  await saveRunState(next);
  return next;
}

/**
 * Run the teardown a run owes and record it, under the run's lock, for a run
 * no controller drives: the hub, once a launch drained (`run-end`: when the
 * run's state says it ended) or a submission was canceled. Returns undefined
 * when nothing was owed, the run has not ended, or a live controller owns it.
 */
export async function teardownEndedRun(stateDir: string, runner: Runner, trigger: TeardownTrigger | "run-end", isOwned: () => Promise<boolean>): Promise<TeardownRecord | undefined> {
  return withDirectoryLock(stateDir, "run.exec.lock", async () => {
    if (await isOwned()) return undefined;
    // A `running` label a killed controller left is no refusal: the caller drained the run, and no live owner holds it.
    const state = await loadRunState(stateDir);
    if (!teardownOwed(state)) return undefined;
    // `run-end`: whatever the run's own state says ended it (a hub launch's run leaves its teardown to the hub).
    const why = trigger === "run-end" ? runEndTrigger(state) : trigger;
    if (why === undefined) return undefined;
    const record = await runTeardown(state, runner, why);
    await saveTeardownRecord(stateDir, record);
    return record;
  });
}
