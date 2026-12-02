// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Re-running a requirement's check on the current candidate
 * (docs/design-typescript-core.md §6, "Re-running a check"). `validate` only
 * re-reads recorded evidence, so after an environment fix (a raised host
 * limit, a restarted daemon) a failed check stays failed until something runs
 * it again. A recheck runs again, unchanged, the read-only command job of the
 * requirement's stage that produced its evidence, then validates the stage on
 * what that run records: a re-execution within the existing stage, charged as
 * a job, never a new node or edge. The supervisor asks with `validate` and
 * `rerun`; the operator with `resume --recheck <requirement>`.
 *
 * The controller reads no field of the job: it keeps the graph's own job as
 * admitted and dispatches it again. Which job belongs to a requirement is the
 * graph's declaration (the stage that names the requirement) and the run's
 * record (the newest read-only command job settled in that stage).
 */
import { BUILTIN_DIAGNOSE_EXECUTOR_ID, type JobSpec } from "@graphloom/sdk";
import { noteOutcome } from "./settlement.js";
import {
  MAX_CHECK_JOB_RECORDS,
  MAX_RECHECK_RECORDS,
  recordRemedy,
  type CheckJobRecord,
  type DurableRunState,
  type PendingRecheck,
  type RecheckRecord,
  type RecheckRequest,
} from "./state.js";

/** A job a recheck may run again: a read-only command job without tools or a continuation, never a diagnostic one (by purpose or executor). */
export function isCheckJob(job: JobSpec): boolean {
  return (
    job.kind === "command" &&
    job.readOnly === true &&
    job.tools === undefined &&
    job.continueFrom === undefined &&
    job.purpose !== "diagnostic" &&
    job.executor?.id !== BUILTIN_DIAGNOSE_EXECUTOR_ID
  );
}

/** The job as a re-run dispatches it: its executor pin without the digest, which resolves again against the run's current pins. */
function replayable(job: JobSpec): JobSpec {
  if (job.executor === undefined) return structuredClone(job);
  const { digest: _digest, ...pin } = job.executor;
  void _digest;
  return { ...structuredClone(job), executor: pin };
}

/** Keep a settled check job for a later recheck; the newest MAX_CHECK_JOB_RECORDS stay. */
export function recordCheckJob(
  state: DurableRunState,
  args: { job: JobSpec; operationId: string; confined: boolean; candidateDigest?: string | undefined; evidenceRefs: string[] },
): DurableRunState {
  if (!isCheckJob(args.job)) return state;
  const record: CheckJobRecord = {
    operationId: args.operationId,
    stageId: args.job.stageId,
    job: replayable(args.job),
    confined: args.confined,
    settledAt: new Date().toISOString(),
    ...(args.candidateDigest !== undefined ? { candidateDigest: args.candidateDigest } : {}),
    evidenceRefs: [...args.evidenceRefs],
  };
  return { ...state, checkJobs: [...(state.checkJobs ?? []), record].slice(-MAX_CHECK_JOB_RECORDS) };
}

/** The stage that declares the requirement and the check job a recheck of it would run, or why there is none. */
export function recheckTarget(state: DurableRunState, requirementId: string): { stageId: string; record: CheckJobRecord } | { refusal: string } {
  if (!state.definition.requirements.some((r) => r.id === requirementId)) {
    const known = state.definition.requirements.map((r) => r.id).join(", ");
    return { refusal: `the graph declares no requirement ${requirementId} (requirements: ${known})` };
  }
  const stage = state.definition.stages.find((s) => s.requirementIds.includes(requirementId));
  if (stage === undefined) return { refusal: `no stage of the graph names requirement ${requirementId}` };
  const record = [...(state.checkJobs ?? [])].reverse().find((r) => r.stageId === stage.id);
  if (record === undefined) {
    return {
      refusal: `no read-only command job of stage ${stage.id} has settled in this run, so there is no check of ${requirementId} to run again; let the graph run it first`,
    };
  }
  return { stageId: stage.id, record };
}

/**
 * Why a recheck of `requirementId` cannot be queued now, or undefined. The
 * job itself is admitted again when it is dispatched (stage, executor pin,
 * budgets), like any other.
 */
export function recheckRefusal(state: DurableRunState, requirementId: string, by: RecheckRequest["by"]): string | undefined {
  const target = recheckTarget(state, requirementId);
  if ("refusal" in target) return target.refusal;
  if (state.environmentBlock !== undefined) {
    return `jobs are blocked until a qualified repair updates the environment declaration: ${state.environmentBlock.reason}`;
  }
  if (state.pendingRecheck !== undefined) {
    return `a recheck of ${state.pendingRecheck.requirementId} is already queued`;
  }
  // The supervisor dispatches for the stage it is recovering only (as any recovery dispatch).
  if (by === "supervisor" && target.stageId !== state.current.stageId) {
    return `recovery may only re-run a check of the current stage ${state.current.stageId}; ${requirementId} belongs to ${target.stageId}`;
  }
  if (state.budgets.jobs <= 0) return "the run's jobs budget is exhausted";
  return undefined;
}

/** Queue the recheck (refusal already checked): its job runs before the graph or the supervisor is asked anything. */
export function queueRecheck(state: DurableRunState, requirementId: string, by: RecheckRequest["by"]): DurableRunState {
  const target = recheckTarget(state, requirementId);
  if ("refusal" in target) throw new Error(target.refusal);
  const pending: PendingRecheck = {
    requirementId,
    stageId: target.stageId,
    by,
    sourceOperationId: target.record.operationId,
    at: new Date().toISOString(),
    job: structuredClone(target.record.job),
    confined: target.record.confined,
  };
  return { ...state, pendingRecheck: pending, stateRevision: state.stateRevision + 1 };
}

/** Take the queued recheck off the run, returning it. */
export function takeRecheck(state: DurableRunState): { state: DurableRunState; pending?: PendingRecheck } {
  const pending = state.pendingRecheck;
  if (pending === undefined) return { state };
  const { pendingRecheck: _taken, ...rest } = state;
  void _taken;
  return { state: rest, pending };
}

/** The request a dispatched recheck carries on its pending dispatch. */
export function recheckRequest(pending: PendingRecheck): RecheckRequest {
  return {
    requirementId: pending.requirementId,
    stageId: pending.stageId,
    by: pending.by,
    sourceOperationId: pending.sourceOperationId,
    at: pending.at,
  };
}

/** One line of what a recheck did, for remedies, the supervisor's settlement and inspect. */
export function describeRecheck(record: RecheckRecord): string {
  const ran =
    record.job === "not-run"
      ? `the job of ${record.sourceOperationId} was not run`
      : `ran the job of ${record.sourceOperationId} again on the current candidate as ${record.operationId ?? "a new operation"} (${record.job}${
          record.evidenceRefs.length > 0 ? `; evidence ${record.evidenceRefs.join(", ")}` : ""
        })`;
  const validated =
    record.validation === undefined
      ? ""
      : record.validation.accepted
        ? `; stage ${record.stageId} validated and accepted`
        : `; stage ${record.stageId} not accepted: ${record.validation.reason}`;
  return `${ran}${validated}`;
}

/** Record what a recheck did: in the run's recheck history, as a remedy, and for the supervisor's next settlement. */
export function recordRecheck(state: DurableRunState, record: RecheckRecord, detail?: string): DurableRunState {
  const line = describeRecheck(record);
  const withRecord: DurableRunState = { ...state, rechecks: [...(state.rechecks ?? []), record].slice(-MAX_RECHECK_RECORDS) };
  const remedied = recordRemedy(withRecord, {
    condition: `recheck of ${record.requirementId} (${record.by})`,
    remedy: line,
    ...(detail !== undefined ? { detail: detail.slice(0, 500) } : {}),
    ...(state.recoveryEpisodeId !== undefined ? { episodeId: state.recoveryEpisodeId } : {}),
  });
  return noteOutcome(remedied, `recheck of ${record.requirementId}: ${line}${detail !== undefined ? ` (${detail.slice(0, 300)})` : ""}`);
}
