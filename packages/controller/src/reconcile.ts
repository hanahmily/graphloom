// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { writeScopeAllows, type JobSpec } from "@graphloom/sdk";
import type { DurableRunState, PendingDispatch } from "./state.js";
import { worktreeChangeFingerprints } from "./worktree.js";

/**
 * Settle a pending dispatch after stop/crash.
 * - If paths in the write scope differ from HEAD, treat the effect as done (do not re-dispatch).
 * - If no effect is visible, clear the intent and reset advisory writer flags
 *   so the graph can retry.
 * - Otherwise keep the intent and stop for operator reconcile.
 */
export async function reconcilePendingDispatch(
  state: DurableRunState,
): Promise<{ state: DurableRunState; settled: boolean; reason: string }> {
  if (state.pendingBatch !== undefined) return reconcilePendingBatch(state);
  const pending = state.pendingDispatch;
  if (pending?.status === "waiting") {
    return {
      state: dropWaitingDispatch(state, pending),
      settled: true,
      reason: `pending ${pending.operationId} never started; retry allowed`,
    };
  }
  if (!pending || pending.status !== "pending") {
    return { state, settled: true, reason: "no pending dispatch" };
  }

  const job = pending.job;
  const opId = pending.operationId;

  if (job.writeScope && job.writeScope.length > 0) {
    const scope = job.writeScope;
    const present = [...(await worktreeChangeFingerprints(state.worktreePath)).keys()]
      .filter((rel) => writeScopeAllows(rel, scope))
      .sort();
    if (present.length > 0) {
      const { pendingDispatch: _p, ...rest } = state;
      void _p;
      return {
        state: {
          ...rest,
          outstanding: state.outstanding.filter((o) => o.operationId !== opId),
          // Settlement establishes the writer's identity, not acceptance of
          // its output. Observe/Validate still verify the candidate, and a
          // separate reviewer must be distinct from this reconciled job.
          ...(job.purpose === "work" ? { lastWorkOperationId: opId } : {}),
        },
        settled: true,
        reason: `pending ${opId} settled: observed writes ${present.join(",")}`,
      };
    }
    // No visible effect — clear intent and allow retry.
    const { pendingDispatch: _p, privateState: _ps, ...rest } = state;
    void _p;
    void _ps;
    const clearedPrivate = resetWriterFlags(state.privateState);
    return {
      state: {
        ...rest,
        outstanding: state.outstanding.filter((o) => o.operationId !== opId),
        ...(clearedPrivate !== undefined ? { privateState: clearedPrivate } : {}),
      },
      settled: true,
      reason: `pending ${opId} cleared: no write effect; retry allowed`,
    };
  }

  // A read-only job with no write scope cannot have changed anything, so an
  // interrupted one is safe to run again: drop the intent and let the graph
  // dispatch it afresh. Its result was never recorded, so nothing is lost.
  if (job.readOnly === true) {
    const { pendingDispatch: _p, ...rest } = state;
    void _p;
    return {
      state: { ...rest, ...requeuedRecheck(state, pending), outstanding: state.outstanding.filter((o) => o.operationId !== opId) },
      settled: true,
      reason: `pending ${opId} cleared: read-only ${job.purpose} job has no effect to reconcile; retry allowed`,
    };
  }

  // Other non-write jobs: cannot safely infer completion from worktree.
  return {
    state,
    settled: false,
    reason: `pending ${opId} (${job.purpose}/${job.kind}) needs operator reconcile`,
  };
}

export function isUnsettled(pending: PendingDispatch): boolean {
  return pending.status === "pending" || pending.status === "waiting";
}

/** Whether a dispatch, or a batch of them, is outstanding and needs `reconcilePendingDispatch` before the run goes on. */
export function hasUnsettledDispatch(state: DurableRunState): boolean {
  return state.pendingBatch !== undefined || (state.pendingDispatch !== undefined && isUnsettled(state.pendingDispatch));
}

/**
 * An interrupted batch reconciles per operation, as single dispatches do. Its
 * jobs are read-only diagnostics (admission guarantees it), so one with no
 * receipt yet cannot have changed anything: each is dropped and the graph
 * dispatches what is still owed afresh. The jobs that settled before the
 * interruption are already receipts and stay.
 */
function reconcilePendingBatch(state: DurableRunState): { state: DurableRunState; settled: boolean; reason: string } {
  const batch = state.pendingBatch!;
  const { pendingBatch: _b, ...rest } = state;
  void _b;
  const ids = new Set(batch.entries.map((e) => e.operationId));
  // A wait the batch had charged and never used is given back, and the executor's retry time kept.
  const waiting = batch.entries.filter((e) => e.status === "waiting" && e.notBefore !== undefined);
  const unspent = waiting.length > 0 ? Math.max(0, Date.parse(waiting[0]!.notBefore!) - Date.now()) : 0;
  const retryAt = { ...state.executorRetryAt };
  for (const e of waiting) if (e.executor !== undefined) retryAt[e.executor.id] = e.notBefore!;
  return {
    state: {
      ...rest,
      outstanding: state.outstanding.filter((o) => !ids.has(o.operationId)),
      budgets: { ...state.budgets, waitMs: (state.budgets.waitMs ?? 0) + unspent },
      ...(Object.keys(retryAt).length > 0 ? { executorRetryAt: retryAt } : {}),
    },
    settled: true,
    reason: `batch ${batch.decisionId}: ${batch.entries.length} of ${batch.size} read-only jobs had no receipt and are dropped to run again; the ${batch.size - batch.entries.length} settled stay`,
  };
}

/**
 * A waiting dispatch never reached the runner. Drop it, keep any executor
 * retry time, and refund the wait not yet spent, so the next dispatch charges
 * only what remains.
 */
function dropWaitingDispatch(state: DurableRunState, pending: PendingDispatch): DurableRunState {
  const { pendingDispatch: _p, ...rest } = state;
  void _p;
  const unspent = pending.notBefore !== undefined ? Math.max(0, Date.parse(pending.notBefore) - Date.now()) : 0;
  const executorId = pending.executor?.id;
  return {
    ...rest,
    // An unstarted controller retry is queued again, so resume runs it
    // instead of asking the graph or supervisor what to do next.
    ...(pending.retry !== undefined ? { executorRetry: { job: pending.job, ...pending.retry, ...(pending.recheck !== undefined ? { recheck: pending.recheck } : {}) } } : requeuedRecheck(state, pending)),
    outstanding: state.outstanding.filter((o) => o.operationId !== pending.operationId),
    budgets: { ...state.budgets, waitMs: (state.budgets.waitMs ?? 0) + unspent },
    ...(executorId !== undefined && pending.notBefore !== undefined
      ? { executorRetryAt: { ...state.executorRetryAt, [executorId]: pending.notBefore } }
      : {}),
  };
}

/**
 * A recheck's dispatch that never ran, or was cut off, is queued again: the
 * recheck it carries is the operator's or the supervisor's request, which the
 * resume must still honour instead of asking the graph or supervisor anew.
 */
function requeuedRecheck(state: DurableRunState, pending: PendingDispatch): Pick<DurableRunState, "pendingRecheck"> | Record<string, never> {
  const recheck = pending.recheck;
  if (recheck === undefined || state.pendingRecheck !== undefined) return {};
  const { confined, ...request } = recheck;
  // The pin's digest resolves again when the recheck is dispatched.
  const job: JobSpec = { ...pending.job };
  if (job.executor !== undefined) job.executor = { id: job.executor.id, ...(job.executor.version !== undefined ? { version: job.executor.version } : {}) };
  return { pendingRecheck: { ...request, confined, job } };
}

function resetWriterFlags(privateState: string | undefined): string | undefined {
  if (!privateState) {
    return privateState;
  }
  try {
    const parsed = JSON.parse(privateState) as Record<string, unknown>;
    if ("writerDispatched" in parsed) {
      parsed.writerDispatched = false;
    }
    if ("observedWrite" in parsed) {
      parsed.observedWrite = false;
    }
    return JSON.stringify(parsed);
  } catch {
    return privateState;
  }
}

export type { JobSpec };
