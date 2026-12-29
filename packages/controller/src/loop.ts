// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { readStopRequest } from "./stop-request.js";
import { promisify } from "node:util";
import type {
  EvidenceOrigin,
  EvidenceOriginBy,
  CaseFinding,
  CaseFindingOutcome,
  EntryOffer,
  EvidenceRecord,
  ExecutorSession,
  GraphAction,
  GraphDecision,
  GraphDefinition,
  JobSpec,
  ObserveSpec,
  BaseRefreshRecord,
  QualifyRepairSpec,
  RefreshBaseSpec,
  RunView,
  ValidateSpec,
} from "@graphloom/sdk";
import {
  assertGraphDecision,
  BUILTIN_COMMAND_EXECUTOR_ID,
  checkReferences,
  isEvidenceUnavailable,
  dispatch,
  MAX_OUTCOME_SUMMARY_CHARS,
  isRunDelivery,
  MAX_TIMEOUT_CONTINUATIONS,
  STOP_NEEDS,
  returnToNormal,
  pinJobExecutor,
  validateResultShape,
  writeScopeProblem,
  type CheckoutSpec,
  type EnvironmentDeclaration,
} from "@graphloom/sdk";
import { launchMemoryPressure, sweepJobLeftovers, usableLaunchCgroup, type ExecutorSourceOverride, type JobConfinement, type JobContext, type LaunchMemoryPressure, type Runner } from "@graphloom/runner";
import { dropScratch, scratchDirOf } from "./scratch.js";
import { runEndTrigger, runTeardown, saveTeardownRecord, teardownOwed } from "./teardown.js";
import type { PluginHost } from "@graphloom/plugin-host";
import {
  bindingHarness,
  buildEpisodeRecord,
  createEpisodeRecorder,
  isModelSwitchRequest,
  isSupervisorProviderError,
  type AdmissionCheck,
  type RecoveryTrigger,
  type SupervisorRejection,
  type Supervisor,
  type SupervisorInspection,
  type SupervisorProposal,
} from "@graphloom/supervisor";
import { markProposal, noteOutcome, settleProposal } from "./settlement.js";
import { appendEpisode, nextEpisodeTurn, settleEpisode } from "./episodes.js";
import { budgetGranted, freshBudgetUsage } from "./budget-usage.js";
import { bookJobUsage, freshRunCost } from "./run-cost.js";
import { liveCaseFile, recordAttempt, recordFinding, refreshCaseFile } from "./case-file.js";
import {
  applyModelSwitch,
  clearSwitchRequest,
  readBinding,
  readSwitchRequest,
  type PendingSwitchRequest,
} from "./supervisor-switch.js";
import { alwaysAvailableExecutor, catalogEntry, describeInputShape, executorViews, resolveExecutorPin } from "./executor-catalog.js";
import { recordExecutorFailure } from "./executor-failure.js";
import {
  admitValidation,
  deliveryDrift,
  freshEvidence,
  invalidateFromStage,
  liveCandidateDigest,
  newEvidenceRef,
  stageRequirementsMet,
  type AdmissionValidator,
  type EvidenceProducer,
} from "./admit.js";
import { HostObservationError } from "./host-validators.js";
import { evidenceForHost, evidenceForView, externalizeRecord, hydrateEvidenceBestEffort, markExternalized } from "./evidence.js";
import { manifestRepairContract, type IntakePin } from "./intake.js";
import { startActiveClock, type ActiveClock } from "./active-time.js";
import { assertSafeRunId } from "./ids.js";
import { withDirectoryLock } from "./lock.js";
import {
  claimRunOwner,
  clearOwnerClaim,
  renewRunOwner,
  updateOwnerChildPid,
  type RunOwnerClaim,
} from "./owner.js";
import { isUnsettled, reconcilePendingDispatch } from "./reconcile.js";
import { createChildPort, reconcileChildOperations } from "./children.js";
import { agentSessionViews, continuationRefusal, dispatchKey, recordAgentSession, sessionForDispatch, wipeAgentSessions } from "./agent-sessions.js";
import { batchProblem } from "@graphloom/sdk";
import { citedEvidence, loadRunState, nextStageAttempt, pendingRecord, updatePendingRecord, type PendingBatchEntry, type ProbeRecord, NO_PROGRESS_STOP_REASON, MAX_HOST_CHANGE_RECORDS, recordRemedy, type DurableRunState, saveRunState } from "./state.js";
import { stopMarkOf } from "./stop-class.js";
import { carryToTerminal, completionProblem, forwardRefusal, latestAttempt, moveTo, pathIndex, reenterPath, reentryRefusal, sideVisitOf, startPath, topologyView, UNDECLARED_EDGE } from "./traversal.js";
import { closeSideVisit, enterNode, enterRefusal, recordSettlement, requiredEntryRefusal, settledSideVisit, settledTrigger, sideVisitRefusal, supervisorNodes, SUPERVISOR_NODE_SETTLED } from "./supervisor-node.js";
import { bumpGeneration } from "./generation.js";
import { boundStopBlocker, MAX_QUESTION_BLOCKER_CHARS, MAX_STOP_BLOCKER_CHARS, questionRefusal, recordQuestion, repeatedAfterAnswer } from "./questions.js";
import { noteGraphDecision, noteSupervisorProposal, progressMark, settleCorrectionTrial, settleSupervisorCorrection } from "./escalation.js";
import {
  applyActivateRepair,
  applyQualifyRepair,
  type RecreateHostFn,
  type RepairDeps,
} from "./repair-lifecycle.js";
import {
  changedPaths,
  pathsOutsideWriteScope,
  trackedAtHead,
  readWorktreeFile,
  workspaceChangeManifest,
  worktreeChangeFingerprints,
} from "./worktree.js";
import { clearCheckouts, runInCheckout } from "./checkout.js";
import {
  citedProbeEvidence,
  createRecoveryFence,
  createSupervisorInspection,
  DEFAULT_EPISODE_PROBES,
  episodeProbeAttempts,
  episodeProbeIds,
  episodeProbeResults,
  keepProbeResult,
} from "./inspection.js";
import { checkEnvironment, declaresEnvironment, planEnvironmentRepin, withEnvironmentRepins, type EnvironmentOutcome } from "./environment.js";
import {
  activateRefusal,
  admissionFacts,
  checkoutSpecRefusal,
  describeInadmissible,
  groundingRefusal,
  inadmissible,
  MAX_INADMISSIBLE_PER_TURN,
  qualifyRefusal,
  recordSupervisorOutcome,
  repeatRefusal,
  returnRefusal,
  safeDefault,
  sourceRepairable,
  type Inadmissible,
} from "./inadmissible.js";
import { citedRefs, needsReview, runReview, type OpenReviewInspection, type ProposalReviewer, type ReviewOutcome } from "./proposal-review.js";
import { citedInvestigationEvidence, episodeInvestigation } from "./investigation.js";
import { composedCheckRefusal, graphReference, queueRecheck, recheckJobsView, recheckRefusal, recheckRequest, recheckTarget, recordCheckJob, recordRecheck, staleVerdictRefusal, takeRecheck } from "./recheck.js";
import type { RecheckRecord, RecheckRequest } from "./state.js";
import { applyBaseMove, planRefresh, runBaseCommit } from "./run-base-move.js";

/**
 * Consecutive controller steps that charge no finite budget before the loop
 * stops itself. Every step that asks the graph or the supervisor for a decision
 * charges `decisions`, and every job charges `jobs` and `agentInvocations`, so
 * the finite budgets bound a healthy run and there is no cap on charged steps.
 * The steps that charge nothing are the environment check (no setup commands),
 * a plugin host failure that enters recovery, and a supervisor model switch;
 * a legitimate run strings together two or three of them (a host failure, then
 * a switch, then the restarted episode's first decision). 16 leaves several
 * times that room and still ends a real loop within moments.
 */
const MAX_UNCHARGED_STEPS = 16;

/** What the count budgets still hold; a step that charged one lowers it. Time budgets tick with the clock, so they do not count. */
function chargeableRemaining(budgets: DurableRunState["budgets"]): number {
  return budgets.agentInvocations + budgets.jobs + budgets.decisions + budgets.corrections + (budgets.probes ?? 0);
}

export interface LoopDeps {
  managed?: boolean;
  /** The launcher's command for resuming this run (`RunView.resumeCommand`); absent, `graphloom resume <runId>`. */
  resumeCommand?: string;
  managedInterruptionId?: string;
  managedDisconnect?: boolean;
  managedStateDir?: string;
  /** Plugin decisions go through the host seam (in-process scripted or child). */
  host: PluginHost;
  runner: Runner;
  validators: Record<string, AdmissionValidator>;
  /** Optional recovery decision source; required to continue past Supervise / host failure. */
  supervisor?: Supervisor;
  /** Qualified repair patch/review hooks (same supervisor session for patches). */
  repair?: RepairDeps;
  /** Independent review of a `stop` or validator/executor `qualify_repair` before admission (#121). */
  proposalReviewer?: ProposalReviewer;
  /**
   * Replace a dead child plugin process after crash/timeout, or after
   * ActivateRepair points the run at a candidate bundle.
   * Required when recovering past a host that exposes `childPid`.
   */
  recreateHost?: RecreateHostFn;
  /** Throwaway host on a candidate bundle, so QualifyRepair can check its describe(). */
  openCandidateHost?: RecreateHostFn;
  /** Operator stop: checked each loop turn before advance (sync or async). */
  shouldStop?: () => boolean | Promise<boolean>;
  /** Live revision bridge for host-backed validators. */
  revisionBridge?: { current: number };
  /** Set by runNormalLoop for the time this controller runs the run. */
  activeClock?: ActiveClock;
}

async function stopRequested(deps: LoopDeps): Promise<boolean> {
  const stopped = activeTimeExhausted(deps) || Boolean(await Promise.resolve(deps.shouldStop?.() ?? false));
  if (stopped && deps.managed === true && deps.managedStateDir !== undefined) {
    const request = await readStopRequest(deps.managedStateDir);
    const id = request?.interruptionCommandId;
    deps.managedDisconnect = request?.managedDisconnect === true;
    if (typeof id === "string") deps.managedInterruptionId = id;
    else delete deps.managedInterruptionId;
  }
  return stopped;
}

function syncRevision(deps: LoopDeps, state: DurableRunState): void {
  if (deps.revisionBridge) {
    deps.revisionBridge.current = state.stateRevision;
  }
}

export async function runNormalLoop(
  state: DurableRunState,
  deps: LoopDeps,
): Promise<DurableRunState> {
  deps = { ...deps, managedStateDir: state.stateDir };
  // Per-step lock so Stop can coordinate during long runner jobs.
  // Durable run.owner.json serializes which controller owns the loop.
  const timing: { clock?: ActiveClock } = {};
  let final: DurableRunState | undefined;
  try {
    final = await runNormalLoopSteps(state, deps, timing);
    final = await recordFinalAttempt(final);
  } finally {
    if (timing.clock !== undefined) {
      // Also on a throw: the time spent must not be given back on resume.
      const recorded = await recordActiveTime(final ?? state, timing.clock).catch(() => undefined);
      if (final !== undefined && recorded !== undefined) final = recorded;
      await timing.clock.close();
    }
    if (final !== undefined) final = await recordStopMark(final);
    // §20: a run that ended (succeeded, or a final stop) runs its declared teardown while it still owns the run. A hub
    // launch leaves it to the hub, which runs it once the launch drained: the hub's watchdog stops a launch whose run
    // is final and whose controller has not exited, and a teardown may take longer than that grace.
    if (final !== undefined && deps.managed !== true) {
      const ended = final;
      final = await teardownAtRunEnd(ended, deps.runner).catch(() => ended);
      // §22: a succeeded run's temporary files and caches go with it. What cannot be removed stays for the delete, which says why.
      await dropScratch(final).catch(() => false);
    }
    await clearOwnerClaim(state.stateDir);
  }
  await wipeAgentSessions(final);
  return final;
}

/**
 * §20: the run ended in this loop (it succeeded, or stopped with a final stop
 * other than an operator stop), so the teardown the graph declares runs now,
 * before ownership is released, and its outcome is recorded. A failure is
 * recorded and leaves the run's end as it was; the next trigger (the hub's,
 * a delete or purge) runs it again.
 */
async function teardownAtRunEnd(state: DurableRunState, runner: Runner): Promise<DurableRunState> {
  const trigger = runEndTrigger(state);
  if (trigger === undefined || !teardownOwed(state)) return state;
  const record = await runTeardown(state, runner, trigger);
  return withRunLock(state.stateDir, async () => {
    const saved = await saveTeardownRecord(state.stateDir, record);
    return { ...state, teardown: saved.teardown! };
  });
}

/**
 * §8: what a stop depends on, recorded once the run has stopped, so a resume
 * can tell whether anything changed since a final stop.
 */
async function recordStopMark(state: DurableRunState): Promise<DurableRunState> {
  if (state.status !== "stopped" || state.stopMark !== undefined) return state;
  return withRunLock(state.stateDir, async () => {
    const saved = await loadRunState(state.stateDir).catch(() => undefined);
    if (saved === undefined || saved.status !== "stopped" || saved.stopMark !== undefined) return state;
    const live = await liveCandidateDigest(saved).catch(() => saved.candidateDigest);
    const stopMark = stopMarkOf(saved, live);
    await saveRunState({ ...saved, stopMark });
    return { ...state, stopMark };
  });
}

/**
 * The supervisor's last proposal is otherwise settled into the case file only
 * before its next decision. When the loop ends first (a stop it proposed, or a
 * return after which the graph finished), settle it here, once, so the
 * durable case file and `inspect` show what came of it.
 */
async function recordFinalAttempt(state: DurableRunState): Promise<DurableRunState> {
  if (state.supervisorMark === undefined || state.supervisorMark.attemptRecorded === true) return state;
  return withRunLock(state.stateDir, async () => {
    const next = recordAttempt(state, settleProposal(state));
    await saveRunState(next);
    return next;
  });
}

function chargeActiveTime(state: DurableRunState, deps: LoopDeps): DurableRunState {
  if (deps.activeClock === undefined) return state;
  return { ...state, budgets: { ...state.budgets, activeMs: deps.activeClock.remaining() } };
}

/** Persist the time this controller spent before it gives up ownership. */
async function recordActiveTime(state: DurableRunState, clock: ActiveClock): Promise<DurableRunState> {
  return withRunLock(state.stateDir, async () => {
    const saved = await loadRunState(state.stateDir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw err;
    });
    const activeMs = clock.remaining();
    if (saved !== undefined) await saveRunState({ ...saved, budgets: { ...saved.budgets, activeMs } });
    return { ...state, budgets: { ...state.budgets, activeMs } };
  });
}

function activeTimeExhausted(deps: LoopDeps): boolean {
  return deps.activeClock !== undefined && deps.activeClock.remaining() === 0;
}

/** Why a run that was asked to stop, or ran out of time, stopped. */
function stopCause(deps: LoopDeps): { stopReason: string; blocker: string; managedContinuation?: NonNullable<DurableRunState["managedContinuation"]> } {
  return activeTimeExhausted(deps)
    ? { stopReason: "active time budget exhausted", blocker: "no active execution time remains" }
    : deps.managedInterruptionId !== undefined
      ? { stopReason: "managed scheduling yield", blocker: "hub service interruption", managedContinuation: { cause: "service-interruption", interruptionCommandId: deps.managedInterruptionId } }
      : deps.managedDisconnect === true
        ? { stopReason: "managed scheduling yield", blocker: "hub control channel disconnected", managedContinuation: { cause: "controller-crash" } }
        : { stopReason: "operator stop", blocker: "stop requested" };
}

async function withRunLock<T>(
  stateDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withDirectoryLock(stateDir, "run.exec.lock", fn);
}

async function runNormalLoopSteps(
  state: DurableRunState,
  deps: LoopDeps,
  timing: { clock?: ActiveClock },
): Promise<DurableRunState> {
  let owner: RunOwnerClaim | undefined;
  state = await withRunLock(state.stateDir, async () => {
    owner = await claimRunOwner(state.stateDir, {
      ...(deps.host.childPid !== undefined ? { childPid: deps.host.childPid } : {}),
    });
    timing.clock = await startActiveClock(state);
    deps = { ...deps, activeClock: timing.clock };
    const children = reconcileChildOperations(state);
    if (children.state !== state) {
      state = children.state;
      if (!children.settled) {
        state = { ...state, status: "stopped", stopReason: "reconcile required", blocker: children.reason };
        await saveRunState(state);
        return state;
      }
      await saveRunState(state);
    }
    if (state.pendingDispatch !== undefined && isUnsettled(state.pendingDispatch)) {
      const reconciled = await reconcilePendingDispatch(state);
      state = reconciled.state;
      if (!reconciled.settled) {
        state = {
          ...state,
          status: "stopped",
          stopReason: "reconcile required",
          blocker: reconciled.reason,
        };
        await saveRunState(state);
        return state;
      }
      await saveRunState(state);
    }
    await clearCheckouts(state.stateDir);
    const digest = await liveCandidateDigest(state);
    if (digest !== state.candidateDigest) {
      state = withCandidateDigest(state, digest);
      await saveRunState(state);
    }
    syncRevision(deps, state);
    return state;
  });

  // The environment is checked once per loop and active version: at the start
  // of a run, on every resume, and after a repair changes the version.
  let environmentReadyFor: string | undefined;
  let lastRemaining: number | undefined;
  let unchargedSteps = 0;
  let lastAction = "start";
  for (let step = 0; ; step += 1) {
    const remaining = chargeableRemaining(state.budgets);
    unchargedSteps = lastRemaining !== undefined && remaining >= lastRemaining ? unchargedSteps + 1 : 0;
    lastRemaining = remaining;
    if (unchargedSteps >= MAX_UNCHARGED_STEPS) {
      return withRunLock(state.stateDir, async () => {
        state = {
          ...state,
          status: "stopped",
          stopReason: NO_PROGRESS_STOP_REASON,
          blocker: `${unchargedSteps} consecutive controller steps charged no budget; last action: ${lastAction}`,
        };
        await saveRunState(state);
        syncRevision(deps, state);
        return state;
      });
    }
    if (
      state.status === "running" &&
      state.mode === "normal" &&
      environmentReadyFor !== state.activeVersion &&
      declaresEnvironment(state.definition.environment)
    ) {
      lastAction = "environment check";
      state = await preflightEnvironment(state, deps);
      if (state.status !== "running") return state;
      if (state.mode === "normal") environmentReadyFor = state.activeVersion;
      continue;
    }
    let holdElapsed = false;
    if (state.status === "running" && state.quotaHold !== undefined) {
      if (deps.managed === true && Date.parse(state.quotaHold.until) > Date.now()) {
        state = await withRunLock(state.stateDir, async () => {
          state = chargeActiveTime(await reloadRunState(state), deps);
          if (state.status !== "running") return state;
          if (await stopRequested(deps)) state = { ...state, status: "stopped", ...stopCause(deps) };
          else {
            const hold = state.quotaHold;
            // The persisted hold can have been cleared, shortened or replaced while acquiring the lock.
            if (hold === undefined || !(Date.parse(hold.until) > Date.now())) return state;
            state = { ...state, status: "stopped", stopReason: "managed scheduling yield", blocker: `waiting until ${hold.until}`, managedContinuation: { cause: "provider-cooldown", notBefore: hold.until }, stateRevision: state.stateRevision + 1 };
          }
          await saveRunState(state);
          return state;
        });
        if (state.status !== "running") return state;
        continue;
      }
      // A recovery episode held for a harness quota reset: wait it out (stop interrupts), then open it.
      lastAction = "quota hold";
      const abort = new AbortController();
      const stopWatch = watchForStop(state.stateDir, deps, abort);
      // The wait is charged to waitMs, not to the active-time budget.
      const resumeClock = deps.activeClock?.pause();
      try {
        await sleepUntil(state.quotaHold.until, abort.signal);
      } finally {
        resumeClock?.();
        stopWatch();
      }
      holdElapsed = !abort.signal.aborted;
    }
    const turn = await withRunLock(state.stateDir, async () => {
      // Reload before renewing: Stop may have cleared the owner claim and
      // persisted stopped while a runner job held no lock.
      state = chargeActiveTime(await reloadRunState(state), deps);
      syncRevision(deps, state);

      if (state.status !== "running") {
        return { done: true as const, state };
      }
      if (await stopRequested(deps)) {
        state = {
          ...state,
          status: "stopped",
          ...stopCause(deps),
        };
        await saveRunState(state);
        return { done: true as const, state };
      }

      const renewed = await tryRenewOwner(state.stateDir, owner, deps.host.childPid);
      if (!renewed) {
        state = {
          ...state,
          status: "stopped",
          stopReason: "operator stop",
          blocker: "run owner lease cleared",
        };
        await saveRunState(state);
        return { done: true as const, state };
      }
      owner = renewed;
      await updateOwnerChildPid(state.stateDir, owner.ownerId, deps.host.childPid);

      // A supervisor that returned the run to its graph has settled the partial job a usage limit left;
      // cleared from the reloaded state, so a stop that arrived meanwhile is not overwritten.
      if (state.mode === "normal" && state.reconciliationRequired !== undefined) {
        const { reconciliationRequired: _settled, ...settled } = state;
        void _settled;
        state = { ...settled, stateRevision: state.stateRevision + 1 };
        await saveRunState(state);
      }
      // The quota wait is over: release the hold from the reloaded state, which a stop that arrived meanwhile has already ended.
      if (holdElapsed && state.quotaHold !== undefined) {
        const { quotaHold: _held, ...released } = state;
        void _held;
        state = { ...released, stateRevision: state.stateRevision + 1 };
        await saveRunState(state);
      }

      // A finite decisions budget: once it is spent, neither the graph nor the
      // supervisor is asked for another decision.
      if (state.budgets.decisions <= 0) {
        state = {
          ...state,
          status: "stopped",
          stopReason: "decisions budget exhausted",
          blocker:
            state.mode === "recovery"
              ? `supervisor decision for the ${state.recoveryTrigger?.code ?? "unhandled"} trigger at stage ${state.current.stageId}`
              : `graph decision at stage ${state.current.stageId}`,
        };
        await saveRunState(state);
        syncRevision(deps, state);
        return { done: true as const, state };
      }

      let decision: GraphDecision;
      let priorNoProgress = state.noProgress;
      let retryFlags: RetryFlags | undefined;
      let recheckFlags: RecheckDispatch | undefined;
      const queuedRetry = state.executorRetry;
      if (queuedRetry !== undefined) {
        // §4.3: a failure its executor declared retryable runs again unchanged,
        // before the graph or the supervisor is asked anything.
        const { executorRetry: _queued, ...rest } = state;
        void _queued;
        state = rest;
        decision = dispatch(
          queuedRetry.job,
          queuedRetry.reason ?? `retry ${queuedRetry.attempt} of ${queuedRetry.limit} after a failure the executor declared retryable`,
        );
        retryFlags = {
          attempt: queuedRetry.attempt,
          limit: queuedRetry.limit,
          graphCorrectionTrial: queuedRetry.graphCorrectionTrial,
          supervisorWorkDispatch: queuedRetry.supervisorWorkDispatch,
          ...(queuedRetry.origin !== undefined ? { origin: queuedRetry.origin } : {}),
          ...(queuedRetry.reason !== undefined ? { reason: queuedRetry.reason } : {}),
          ...(queuedRetry.timeoutChain !== undefined ? { timeoutChain: queuedRetry.timeoutChain } : {}),
        };
        // A recheck's job retried is still that recheck: confined as before, its stage validated once it ran.
        if (queuedRetry.recheck !== undefined) {
          const { confined, ...request } = queuedRetry.recheck;
          recheckFlags = { request, confined };
        }
      } else if (state.pendingRecheck !== undefined) {
        // A recheck (`validate` with `rerun`, `resume --recheck`) runs its job before the graph or
        // the supervisor is asked anything; a job its stage no longer admits is recorded as not run.
        const taken = takeRecheck(state);
        const pending = taken.pending!;
        const admitted = dispatchPreconditions(taken.state, pending.job);
        const refused = "precondition" in admitted ? admitted : jobShapeRefusal(admitted.job);
        if (refused !== undefined) {
          lastAction = "recheck refused";
          state = recordRecheck(
            { ...taken.state, stateRevision: taken.state.stateRevision + 1 },
            { ...recheckRequest(pending), settledAt: new Date().toISOString(), job: "not-run", evidenceRefs: [] },
            describeInadmissible(refused),
          );
          await saveRunState(state);
          syncRevision(deps, state);
          return { done: false as const, state };
        }
        state = taken.state;
        decision = dispatch(pending.job, `recheck of ${pending.requirementId} (${pending.by}): run ${pending.sourceOperationId} again on the current candidate`);
        recheckFlags = { request: recheckRequest(pending), confined: pending.confined };
      } else if (state.mode === "recovery" && deps.supervisor !== undefined && stalledWithFreshEvidence(state)) {
        // §4.3: the run progressed since the last episode, so the stall the
        // trigger reports is already past; hand the run back to its graph.
        decision = returnToNormal(
          { summary: "the run produced new evidence since the last recovery episode" },
          "stalled trigger with new evidence since the last episode",
        );
        state = recordRemedy(
          { ...state, lastEpisodeMark: progressMark(state) },
          {
            condition: "stalled",
            remedy: "returned to normal without a model call: new evidence since the last recovery episode",
            detail: boundText(state.recoveryTrigger?.message ?? "stalled"),
            ...(state.recoveryEpisodeId !== undefined ? { episodeId: state.recoveryEpisodeId } : {}),
          },
        );
      } else if (state.mode === "recovery") {
        if (!deps.supervisor) {
          state = {
            ...state,
            status: "stopped",
            stopReason: state.recoveryTrigger?.message ?? "recovery required",
            blocker: "no supervisor configured",
          };
          await saveRunState(state);
          return { done: true as const, state };
        }
        if (!state.recoveryEpisodeId) {
          state = {
            ...state,
            recoveryEpisodeId: `ep-${randomUUID().slice(0, 8)}`,
          };
        }
        const episodeId = state.recoveryEpisodeId!;
        const trigger = state.recoveryTrigger ?? {
          code: "unhandled",
          message: "recovery",
        };
        const supervisor = deps.supervisor;
        state = await applyOperatorSwitch(state, supervisor);

        // A metered supervisor spends agent invocations; never prompt it without one left.
        const metered = supervisor.drainProviderCalls !== undefined;
        if (metered && state.budgets.agentInvocations <= 0) {
          state = {
            ...state,
            status: "stopped",
            stopReason: "agentInvocations budget exhausted",
            blocker: "supervisor decide",
          };
          await saveRunState(state);
          syncRevision(deps, state);
          return { done: true as const, state };
        }

        // The case file is the supervisor's only memory of earlier episodes
        // (each episode, and the first after a resume, starts a fresh model
        // session): findings made against a since-changed candidate or plugin
        // version are marked stale here, and the last proposal's settlement
        // becomes an attempt, written by the controller, not the model.
        const executors = executorViews(state);
        const view = { ...toRunView(state, { resumeCommand: deps.resumeCommand }), ...(executors !== undefined ? { executors } : {}) };
        // The graph's nodes, for a graph that declares edges: the prompt's topology section reads them with view.topology.
        const nodes = supervisorNodes(state);
        const lastSettlement = settleProposal(state);
        state = recordAttempt(refreshCaseFile(state), lastSettlement);
        const caseFile = liveCaseFile(state);
        // Every save during the supervisor's turn writes the latest state, one save after
        // another: probes, findings and rejections can overlap, and a save that runs late
        // must never put an older snapshot over a newer reservation.
        let turnSaves: Promise<void> = Promise.resolve();
        const saveLatest = (): Promise<void> => {
          const next = turnSaves.then(() => saveRunState(state));
          turnSaves = next.catch(() => undefined);
          return next;
        };
        // The episode's investigation steps: recorded, and the running turn's own (design-supervisor-harnesses.md §5.3).
        const investigationNow = () => episodeInvestigation(state, episodeId, supervisor.investigationSteps?.() ?? []);
        const recordCaseFinding = async (finding: CaseFinding): Promise<CaseFindingOutcome> => {
          const kept = recordFinding(state, finding, episodeId, investigationNow().ids);
          if (kept.outcome.kept) {
            state = { ...kept.state, stateRevision: state.stateRevision + 1 };
            await saveLatest();
            syncRevision(deps, state);
          }
          return kept.outcome;
        };
        // Admission feedback within the turn: the controller's own check, run
        // by the supervisor's tools before a proposal ends the turn and again
        // here on whatever decide() returns. Nothing in the run changes during
        // the turn, so the check reads the state as it stands now.
        const admittedAgainst = state;
        const rejections: SupervisorRejection[] = [];
        // Every inadmissible proposal this turn is charged here, whether the
        // controller's check found it or the supervisor's own tools did: to
        // the turn's allowance, and to the run's decisions budget, persisted
        // before the supervisor hears the rejection so a crash refunds nothing.
        let decisionsExhausted = false;
        const refuse = async (action: string, reason: string): Promise<SupervisorRejection> => {
          state = {
            ...state,
            budgets: { ...state.budgets, decisions: Math.max(0, state.budgets.decisions - 1) },
            stateRevision: state.stateRevision + 1,
          };
          await saveLatest();
          syncRevision(deps, state);
          if (state.budgets.decisions <= 0) decisionsExhausted = true;
          const rejection: SupervisorRejection = {
            action,
            reason,
            remaining: decisionsExhausted ? 0 : Math.max(0, MAX_INADMISSIBLE_PER_TURN - rejections.length - 1),
          };
          rejections.push(rejection);
          return rejection;
        };
        // Dry-run probes: each runs the real admission code on a copy of state.
        // Charged to budgets.probes when the task sets one (saved without a
        // revision bump: the probe itself changes nothing else), otherwise
        // capped per episode.
        let turnSignal: AbortSignal | undefined;
        let recoveryFence = createRecoveryFence();
        // The reservation is durable before the probe runs, so a probe that
        // throws still counts against the episode's cap and the run's budget.
        const reserveProbe = async (): Promise<{ id: string } | { refused: string }> => {
          const attempts = episodeProbeAttempts(state, episodeId);
          const left = state.budgets.probes;
          if (left === undefined && attempts >= DEFAULT_EPISODE_PROBES) {
            return { refused: `${DEFAULT_EPISODE_PROBES} probes already started this episode` };
          }
          if (left !== undefined && left <= 0) return { refused: "the run's probes budget is exhausted" };
          const id = `probe-${attempts + 1}`;
          state = {
            ...state,
            ...(left !== undefined ? { budgets: { ...state.budgets, probes: left - 1 } } : {}),
            probeLog: { episodeId, ids: [...episodeProbeIds(state, episodeId)], attempts: attempts + 1, ...episodeProbeResults(state, episodeId) },
          };
          await saveLatest();
          return { id };
        };
        // The log is durable (without a revision bump) so a later turn of the
        // episode, or a resume, can still cite what an earlier turn probed.
        const recordProbe = async (id: string, record: ProbeRecord): Promise<void> => {
          const ids = [...episodeProbeIds(state, episodeId), id];
          const results = keepProbeResult(episodeProbeResults(state, episodeId).results, id, record);
          state = { ...state, probeLog: { episodeId, ids, attempts: episodeProbeAttempts(state, episodeId), results } };
          await saveLatest();
        };
        // Alive until the run is stopped, through the fallback check after decide() returns.
        let reviewSignal: AbortSignal | undefined;
        const inspectionHooks: Parameters<typeof createSupervisorInspection>[0] = {
          state: () => state,
          validators: deps.validators,
          hasRepairHooks: deps.repair !== undefined,
          reserveProbe,
          recordProbe,
          signal: () => turnSignal,
          recoverHost: async (code) => {
            // Only while the supervisor's turn is running, and finished before the turn is
            // torn down: the fence is closed (and drained) when the turn ends.
            const running = recoveryFence.runOnce("plugin-host", async () => {
              const restarted = await restartDeadChildHost(state, deps, mapHostFailureCode(code));
              return restarted.ok ? undefined : restarted.blocker;
            });
            return running ?? "the supervisor's turn is over";
          },
        };
        const inspection = createSupervisorInspection(inspectionHooks);
        // The reviewer's tools are opened per review: they end with the run's stop, the review's
        // timeout and the review itself (not with the supervisor's turn: the fallback check runs
        // after decide() has returned), and every call is drained before the review returns.
        const openReviewInspection: OpenReviewInspection = (signal) => {
          const reviewFence = createRecoveryFence();
          const handle = createSupervisorInspection({
            ...inspectionHooks,
            signal: () => signal,
            // The supervisor's fence while its turn runs (so one dead host is replaced once);
            // this review's own once that turn is over, as in the fallback check.
            recoverHost: async (code) => {
              const replace = async () => {
                const restarted = await restartDeadChildHost(state, deps, mapHostFailureCode(code));
                return restarted.ok ? undefined : restarted.blocker;
              };
              const running = recoveryFence.runOnce("plugin-host", replace) ?? reviewFence.runOnce("plugin-host", replace);
              return running ?? "the review is over";
            },
          });
          const inFlight = new Set<Promise<unknown>>();
          const tracked = Object.fromEntries(
            Object.entries(handle.inspection).map(([name, fn]) => [
              name,
              (...args: unknown[]) => {
                const result = (fn as (...a: unknown[]) => unknown)(...args);
                if (result instanceof Promise) {
                  inFlight.add(result);
                  const done = () => inFlight.delete(result);
                  result.then(done, done);
                }
                return result;
              },
            ]),
          ) as unknown as SupervisorInspection;
          return {
            inspect: tracked,
            drain: async () => {
              while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
              await reviewFence.close();
            },
          };
        };
        // Whether the supervisor's prompt is still running: its calls are settled only when it ends.
        let turnRunning = false;
        // Confirmations are noted once the proposal is marked, which resets the notes.
        const confirmations: string[] = [];
        const noteConfirmations = () => {
          for (const note of confirmations.splice(0)) state = noteOutcome(state, note);
        };
        // #121: a high-impact proposal is reviewed once per turn (the supervisor's tools and
        // this loop both run the check), and a reviewer that cannot answer ends the turn.
        const reviews = new Map<string, Promise<ReviewOutcome>>();
        let reviewBlocker: string | undefined;
        // Provider calls reviews spent this turn: the running prompt's cap shrinks by them.
        let reviewSpent = 0;
        const review = async (candidate: GraphDecision): Promise<Inadmissible | { blocker: string } | undefined> => {
          const reviewer = deps.proposalReviewer;
          if (reviewer === undefined || !needsReview(candidate)) return undefined;
          const key = JSON.stringify([candidate.reason, candidate.action, candidate.evidence ?? []]);
          let pending = reviews.get(key);
          if (pending === undefined) {
            const refs = citedRefs(candidate);
            const cited = new Set(refs);
            const metered = reviewer.drainProviderCalls !== undefined;
            pending = (async (): Promise<ReviewOutcome> => {
              if (metered) {
                // What the supervisor has spent so far is charged first, so the reviewer is
                // never granted an invocation the supervisor already used this turn.
                const settled = settleSupervisorUsage(state, supervisor);
                if (settled !== state) {
                  state = settled;
                  await saveLatest();
                  syncRevision(deps, state);
                }
              }
              // A prompt still running has spent calls it has not reported yet; after settling,
              // only what is still outstanding is reserved, never also granted to the reviewer.
              const outstanding =
                metered && turnRunning && supervisor.drainProviderCalls !== undefined
                  ? Math.max(0, supervisor.outstandingProviderCalls?.() ?? 1)
                  : 0;
              const allowance = state.budgets.agentInvocations - outstanding;
              if (metered && allowance <= 0) {
                return { kind: "unavailable", reason: "no agentInvocations left in the run's budget for a review" };
              }
              const outcome = await runReview(
                reviewer,
                {
                  runId: state.runId,
                  episodeId,
                  triggerCode: trigger.code,
                  decision: candidate,
                  evidence: [
                    ...hydrateEvidenceBestEffort(state.stateDir, state.evidence.filter((e) => cited.has(e.ref))),
                    ...citedProbeEvidence(state, refs),
                    ...citedInvestigationEvidence(investigationNow(), refs),
                  ],
                  openInspection: openReviewInspection,
                  ...(metered ? { maxProviderCalls: allowance } : {}),
                },
                reviewSignal,
                supervisor.sessionId,
              );
              const spent = metered ? Math.max(0, reviewer.drainProviderCalls!()) : 0;
              reviewSpent += spent;
              if (spent > 0) {
                state = {
                  ...state,
                  budgets: { ...state.budgets, agentInvocations: Math.max(0, state.budgets.agentInvocations - spent) },
                  stateRevision: state.stateRevision + 1,
                };
                await saveLatest();
                syncRevision(deps, state);
              }
              return outcome;
            })();
            reviews.set(key, pending);
          }
          const outcome = await pending;
          if (outcome.kind === "unavailable") return { blocker: outcome.reason };
          const by = outcome.model !== undefined ? ` (${outcome.model})` : "";
          if (outcome.kind === "confirmed") {
            confirmations.push(`reviewer${by} confirmed ${candidate.action.type}: ${outcome.reason}`);
            return undefined;
          }
          const refs = outcome.evidenceRefs.length > 0 ? `; evidence: ${outcome.evidenceRefs.join(", ")}` : "";
          return { precondition: `${candidate.action.type} refuted by the independent reviewer${by}`, detail: `${outcome.reason}${refs}` };
        };
        const check: AdmissionCheck = async (candidate) => {
          if (reviewBlocker !== undefined) return { action: candidate.action.type, reason: reviewBlocker, remaining: 0 };
          // The grounding rule (#119) and the executor-input pre-check (#132)
          // share this one check, so either refusal is charged the same way.
          const refusal =
            supervisorAdmissionRefusal(
              admittedAgainst,
              candidate,
              deps,
              trigger.code,
              supervisor.requiresCitedEvidence === true ? episodeProbeIds(state, episodeId) : undefined,
              investigationNow().ids,
            ) ??
            (await executorInputRefusal(admittedAgainst, candidate, deps.runner)) ??
            (await hostScopeRefusal(admittedAgainst, candidate, deps.runner));
          if (refusal !== undefined) return refuse(candidate.action.type, describeInadmissible(refusal));
          const reviewed = await review(candidate);
          if (reviewed === undefined) return undefined;
          if ("blocker" in reviewed) {
            reviewBlocker = reviewed.blocker;
            return { action: candidate.action.type, reason: reviewBlocker, remaining: 0 };
          }
          const refused = await refuse(candidate.action.type, describeInadmissible(reviewed));
          // The running prompt cannot be told its allowance shrank, so a refute that spent the
          // last of it ends the turn here (`remaining: 0`) instead of inviting another call.
          if (
            refused.remaining > 0 &&
            turnRunning &&
            deps.proposalReviewer?.drainProviderCalls !== undefined &&
            supervisor.drainProviderCalls !== undefined &&
            state.budgets.agentInvocations - Math.max(0, supervisor.outstandingProviderCalls?.() ?? 1) <= 0
          ) {
            const ended = { ...refused, remaining: 0 };
            rejections[rejections.length - 1] = ended;
            return ended;
          }
          return refused;
        };
        // Input paths the supervisor normalized this decide() call; reset with each turn.
        let normalizedPaths: string[] = [];
        const admission = {
          facts: admissionFacts(state, deps.repair !== undefined),
          check,
          refuse,
          normalized: (paths: string[]) => {
            normalizedPaths.push(...paths);
          },
          reservedProviderCalls: () => reviewSpent,
        };
        let decided: SupervisorProposal | undefined;
        let decideError: unknown;
        let rejection: SupervisorRejection | undefined;
        // The decide() call being recorded (see episodes.ts); 0 until the first returns.
        let episodeTurn = 0;
        // The supervisor never starts next to what earlier jobs of the run left running in the
        // launch's cgroup (job containment): their memory would throttle it, and its stall would
        // read as the provider's.
        {
          const swept = await sweepJobLeftovers(state.runId, { cgroupParent: await usableLaunchCgroup(), processes: false });
          if (swept.cgroups > 0) {
            state = recordRemedy(state, {
              condition: "leftover job processes in the launch's cgroup",
              remedy: `killed ${swept.cgroups} job cgroup${swept.cgroups === 1 ? "" : "s"} an earlier job of the run left running, before the supervisor turn`,
              episodeId,
            });
          }
        }
        const episodeRejections = (from: number) => rejections.slice(from).map((r) => `${r.action}: ${r.reason}`);
        for (;;) {
          const recorder = createEpisodeRecorder();
          const rejectedBefore = rejections.length;
          const budgetBefore = state.budgets.agentInvocations;
          const waitBefore = state.budgets.waitMs ?? 0;
          const abort = new AbortController();
          // Ends with the run's stop and with this turn, so a probe still running afterwards is cancelled.
          const turnEnded = new AbortController();
          turnSignal = AbortSignal.any([abort.signal, turnEnded.signal]);
          reviewSignal = abort.signal;
          recoveryFence = createRecoveryFence();
          const fence = recoveryFence;
          const stopWatch = watchForStop(state.stateDir, deps, abort);
          decided = undefined;
          decideError = undefined;
          normalizedPaths = [];
          // maxProviderCalls below is the balance now, which already has earlier reviews' spend.
          reviewSpent = 0;
          turnRunning = true;
          try {
            const proposal = await supervisor.decide({
              runId: state.runId,
              episodeId,
              trigger: {
                code: trigger.code as RecoveryTrigger["code"],
                message: trigger.message,
                ...(trigger.evidenceRefs !== undefined ? { evidenceRefs: [...trigger.evidenceRefs] } : {}),
                ...(trigger.offers !== undefined ? { offers: trigger.offers.map((o) => ({ ...o })) } : {}),
              },
              view,
              ...(nodes !== undefined ? { nodes } : {}),
              signal: abort.signal,
              admission,
              ...(rejection !== undefined ? { rejection } : {}),
              ...(lastSettlement !== undefined ? { lastSettlement } : {}),
              ...(metered ? { maxProviderCalls: state.budgets.agentInvocations } : {}),
              maxWaitMs: state.budgets.waitMs ?? 0,
              caseFile,
              recordFinding: recorder.recordFinding(recordCaseFinding),
              inspect: recorder.inspect(inspection.inspection),
              priorInvestigationSteps: episodeInvestigation(state, episodeId).numbered,
            });
            decided = isModelSwitchRequest(proposal) ? proposal : assertGraphDecision(proposal);
          } catch (err) {
            decideError = err;
          } finally {
            turnRunning = false;
            turnEnded.abort();
            // A host replacement the supervisor's probe began is finished before anything tears the run down.
            await fence.close();
            // Saves a probe or finding began are finished before the turn's own saves follow.
            await turnSaves;
            stopWatch();
            state = settleSupervisorUsage(state, supervisor);
            state = settleSupervisorRemedies(state, supervisor, episodeId);
            // Recorded for every decide() call, however it ended; the controller's
            // admission outcome is settled onto the record below.
            episodeTurn = nextEpisodeTurn(state, episodeId);
            state = appendEpisode(
              state,
              buildEpisodeRecord({
                episodeId,
                turn: episodeTurn,
                runId: state.runId,
                trigger: {
                  code: trigger.code as RecoveryTrigger["code"],
                  message: trigger.message,
                  ...(trigger.evidenceRefs !== undefined ? { evidenceRefs: [...trigger.evidenceRefs] } : {}),
                  ...(trigger.offers !== undefined ? { offers: trigger.offers.map((o) => ({ ...o })) } : {}),
                },
                view,
                ...(nodes !== undefined ? { nodes } : {}),
                ...(caseFile !== undefined ? { caseFile } : {}),
                ...(lastSettlement !== undefined ? { lastSettlement } : {}),
                ...(rejection !== undefined ? { rejection } : {}),
                ...(metered ? { maxProviderCalls: budgetBefore } : {}),
                maxWaitMs: waitBefore,
                recorder,
                ...(supervisor.drainInvestigation !== undefined ? { investigation: supervisor.drainInvestigation() } : {}),
                ...episodeHarness(supervisor),
                ...(decided !== undefined ? { proposal: decided } : {}),
                ...(decideError !== undefined ? { error: decideError } : {}),
                admission: {
                  facts: admission.facts,
                  rejections: episodeRejections(rejectedBefore),
                  ...(normalizedPaths.length > 0 ? { normalized: [...normalizedPaths] } : {}),
                  outcome:
                    decided !== undefined
                      ? isModelSwitchRequest(decided)
                        ? "model_switch"
                        : "pending"
                      : abort.signal.aborted
                        ? "aborted"
                        : rejections.length > rejectedBefore
                          ? "inadmissible"
                          : "error",
                },
                providerCalls: metered ? Math.max(0, budgetBefore - state.budgets.agentInvocations - reviewSpent) : 0,
              }),
            );
            const binding = readBinding(supervisor);
            if (binding) {
              state = { ...state, supervisorBinding: binding };
            }
          }
          if (abort.signal.aborted || (await stopRequested(deps))) {
            state = settleEpisode(state, episodeId, episodeTurn, "aborted", episodeRejections(rejectedBefore));
            state = {
              ...state,
              status: "stopped",
              ...stopCause(deps),
            };
            await saveRunState(state);
            syncRevision(deps, state);
            return { done: true as const, state };
          }
          if (decisionsExhausted || rejections.length >= MAX_INADMISSIBLE_PER_TURN) break;
          if (decideError !== undefined || decided === undefined || isModelSwitchRequest(decided)) break;
          // A supervisor that ran the check in its tools only returns proposals
          // that passed it; any other (scripted, or one ignoring the check) is
          // re-asked here, within the same turn, with the rejection.
          // A review in this check must end with the operator's stop too, so the watch outlives decide().
          const reviewWatch = watchForStop(state.stateDir, deps, abort);
          const refused = await check(decided).finally(reviewWatch);
          state = settleEpisode(state, episodeId, episodeTurn, refused === undefined ? "admitted" : "inadmissible", episodeRejections(rejectedBefore));
          if (refused === undefined || refused.remaining <= 0) break;
          rejection = refused;
          if (metered && state.budgets.agentInvocations <= 0) {
            state = {
              ...state,
              status: "stopped",
              stopReason: "agentInvocations budget exhausted",
              blocker: "supervisor decide",
            };
            await saveRunState(state);
            syncRevision(deps, state);
            return { done: true as const, state };
          }
        }
        // A turn that ended before the fallback check ran (the rejection limit, an
        // exhausted decisions budget, an unavailable reviewer) admitted nothing.
        if (episodeTurn > 0 && (decisionsExhausted || reviewBlocker !== undefined || rejections.length >= MAX_INADMISSIBLE_PER_TURN)) {
          const last = state.supervisorEpisodes?.find((r) => r.episodeId === episodeId && r.turn === episodeTurn);
          if (last?.admission.outcome === "pending") state = settleEpisode(state, episodeId, episodeTurn, "inadmissible");
        }
        if (reviewBlocker !== undefined && ((await stopRequested(deps)) || reviewSignal?.aborted === true)) {
          // The operator's stop cancelled the review: the run is stopped, not blocked on a reviewer.
          state = { ...state, status: "stopped", ...stopCause(deps) };
          await saveRunState(state);
          syncRevision(deps, state);
          return { done: true as const, state };
        }
        if (reviewBlocker !== undefined) {
          // Never a silent approval: with no verdict the proposal is not admitted and the run stops.
          state = {
            ...state,
            status: "stopped",
            stopReason: "reviewer_unavailable",
            blocker: boundText(`independent reviewer unavailable, proposal not admitted: ${reviewBlocker}`),
          };
          await saveRunState(state);
          syncRevision(deps, state);
          return { done: true as const, state };
        }
        if (decisionsExhausted) {
          // A blocking stop: the rejections spent the last of the decisions budget.
          const last = rejections[rejections.length - 1]!;
          state = {
            ...state,
            status: "stopped",
            stopReason: "decisions budget exhausted",
            blocker: boundText(`supervisor proposal rejected with no decisions left: ${last.action}: ${last.reason}`),
          };
          await saveRunState(state);
          syncRevision(deps, state);
          return { done: true as const, state };
        }
        if (rejections.length >= MAX_INADMISSIBLE_PER_TURN) {
          // The episode ends with the trigger's safe default, recorded for the operator.
          const last = rejections[rejections.length - 1]!;
          const outcome = safeDefault(state, trigger.code);
          state = recordSupervisorOutcome(state, {
            outcome: "supervisor_inadmissible",
            rejections: rejections.map((r) => `${r.action}: ${r.reason}`),
            applied: outcome,
          });
          if (outcome === "stop") {
            // A settled side visit the supervisor did not leave: the stop names its node (docs/design-graph-topology.md §10).
            const unleft = trigger.code === SUPERVISOR_NODE_SETTLED ? settledSideVisit(state) : undefined;
            const node = unleft !== undefined ? `supervisor-only node ${unleft.stageId} settled and was not left; ` : "";
            state = {
              ...state,
              status: "stopped",
              stopReason: "supervisor_inadmissible",
              blocker: boundText(`${node}${rejections.length} inadmissible proposals this turn; last: ${last.action}: ${last.reason}`),
            };
            await saveRunState(state);
            syncRevision(deps, state);
            return { done: true as const, state };
          }
          decided = {
            reason: `controller safe default: ${rejections.length} inadmissible supervisor proposals this turn`,
            action: {
              type: "return",
              return: { summary: `supervisor_inadmissible; last rejection: ${last.action}: ${last.reason}` },
            },
          };
          state = markProposal({ ...state, lastEpisodeMark: progressMark(state) }, decided);
          for (const r of rejections) state = noteOutcome(state, `inadmissible, not applied: ${r.action}: ${r.reason}`);
          noteConfirmations();
          decision = decided;
        } else {
          if (decideError !== undefined || decided === undefined) {
            state = {
              ...state,
              status: "stopped",
              // A refuted review that spent the turn's last call ends it without a decision.
              ...(metered && state.budgets.agentInvocations <= 0 && rejections.length > 0
                ? { stopReason: "agentInvocations budget exhausted", blocker: "supervisor decide" }
                : decideFailureStop(decideError, await stallPressure(decideError))),
            };
            await saveRunState(state);
            syncRevision(deps, state);
            return { done: true as const, state };
          }
          if (isModelSwitchRequest(decided)) {
            lastAction = "supervisor switch_model";
            state = markProposal(state, decided);
            state = await applyModelSwitch(state, supervisor, decided, "supervisor");
            await saveRunState(state);
            syncRevision(deps, state);
            return { done: false as const, state };
          }
          const notedProposal = noteSupervisorProposal({ ...state, lastEpisodeMark: progressMark(state) }, trigger.code, decided);
          state = markProposal(
            notedProposal.state,
            decided,
            notedProposal.count >= 2 ? { count: notedProposal.count, triggerCode: trigger.code } : undefined,
          );
          // The next turn's settlement says what this turn refused before admitting it.
          for (const r of rejections) state = noteOutcome(state, `refused earlier this turn: ${r.action}: ${r.reason}`);
          noteConfirmations();
          decision = decided;
        }
      } else {
        // §5.2: before the graph is asked, a settled side visit hands the run
        // to the supervisor (also after a resume that found it settled).
        const settled = openSettledEpisode(state);
        if (settled !== undefined) {
          lastAction = "supervisor-only node settled";
          state = { ...settled, stateRevision: settled.stateRevision + 1 };
          await saveRunState(state);
          syncRevision(deps, state);
          return { done: false as const, state };
        }
        // A graph may check the input it composes against the limits an executor declares.
        const declared = executorViews(state);
        const view = { ...toRunView(state, { resumeCommand: deps.resumeCommand }), ...(declared !== undefined ? { executors: declared } : {}) };
        const advanced = await advanceWithEvidence(deps.host, state, view, {
          runId: state.runId,
          operationId: `adv-${state.stateRevision}-${step}`,
          expectedStateRevision: state.stateRevision,
        });
        if (!advanced.ok) {
          lastAction = `plugin host failure (${advanced.observation.code})`;
          const contained = await containHostFailure(
            state,
            deps,
            advanced.observation.code,
            advanced.observation.message,
          );
          await saveRunState(contained.state);
          syncRevision(deps, contained.state);
          return { done: contained.done, state: contained.state };
        }
        decision = assertGraphDecision(advanced.value);
        const noted = noteGraphDecision(state, decision);
        state = noted.state;
        if (noted.stalled !== undefined) {
          state = enterRecovery(
            {
              ...state,
              budgets: { ...state.budgets, decisions: Math.max(0, state.budgets.decisions - 1) },
              stateRevision: state.stateRevision + 1,
            },
            "stalled",
            noted.stalled,
          );
          await saveRunState(state);
          syncRevision(deps, state);
          return { done: false as const, state };
        }
      }

      lastAction = `${state.mode === "recovery" ? "supervisor" : "graph"} ${decision.action.type}`;
      // The callback that proposed this decision may have used up the time left.
      if (activeTimeExhausted(deps)) {
        state = { ...chargeActiveTime(state, deps), status: "stopped", ...stopCause(deps) };
        await saveRunState(state);
        syncRevision(deps, state);
        return { done: true as const, state };
      }

      if (decision.action.type === "dispatch_batch") {
        const prepared = prepareBatch(state, decision, deps);
        prepared.state = escalateUndeclaredEdge(prepared.state, deps);
        if (deps.managed === true && prepared.batch?.notBefore !== undefined && Date.parse(prepared.batch.notBefore) > Date.now()) {
          prepared.state = await stopRequested(deps)
            ? { ...prepared.state, status: "stopped", ...stopCause(deps) }
            : { ...prepared.state, status: "stopped", stopReason: "managed scheduling yield", blocker: `waiting until ${prepared.batch.notBefore}`, managedContinuation: { cause: "executor-retry", notBefore: prepared.batch.notBefore }, stateRevision: prepared.state.stateRevision + 1 };
        }
        await saveRunState(prepared.state);
        syncRevision(deps, prepared.state);
        if (prepared.state.status !== "running") return { done: true as const, state: prepared.state };
        if (prepared.batch === undefined) return { done: false as const, state: prepared.state };
        return { done: false as const, state: prepared.state, pendingBatch: prepared.batch };
      }

      if (decision.action.type === "dispatch") {
        const prepared = await prepareDispatch(state, decision, deps, retryFlags, recheckFlags);
        prepared.state = escalateUndeclaredEdge(prepared.state, deps);
        // A recheck the budgets stopped before it ran is recorded as not run.
        if (recheckFlags !== undefined && prepared.pending === undefined) {
          prepared.state = recordRecheck(
            prepared.state,
            { ...recheckFlags.request, settledAt: new Date().toISOString(), job: "not-run", evidenceRefs: [] },
            prepared.state.stopReason !== undefined ? `${prepared.state.stopReason}: ${prepared.state.blocker ?? ""}` : undefined,
          );
        }
        if (deps.managed === true && prepared.pending?.notBefore !== undefined && Date.parse(prepared.pending.notBefore) > Date.now()) {
          prepared.state = await stopRequested(deps)
            ? { ...prepared.state, status: "stopped", ...stopCause(deps) }
            : { ...prepared.state, status: "stopped", stopReason: "managed scheduling yield", blocker: `waiting until ${prepared.pending.notBefore}`, managedContinuation: { cause: "executor-retry", notBefore: prepared.pending.notBefore }, stateRevision: prepared.state.stateRevision + 1 };
        }
        await saveRunState(prepared.state);
        syncRevision(deps, prepared.state);
        if (prepared.state.status !== "running") {
          return { done: true as const, state: prepared.state };
        }
        if (!prepared.pending) {
          return { done: false as const, state: prepared.state };
        }
        return {
          done: false as const,
          state: prepared.state,
          pendingJob: prepared.pending,
        };
      }

      // A qualified repair's patch is a long supervisor episode; Stop must abort it.
      const applyAbort = new AbortController();
      const applyWatch =
        decision.action.type === "qualify_repair" ? watchForStop(state.stateDir, deps, applyAbort) : undefined;
      try {
        state = escalateUndeclaredEdge(await applyDecision(state, decision, deps, applyAbort.signal), deps);
      } catch (err) {
        if (err instanceof HostObservationError) {
          // The decision never took effect, so proposing it again is not a repeat.
          const { noProgress: _counted, ...uncounted } = state;
          void _counted;
          const contained = await containHostFailure(
            priorNoProgress !== undefined ? { ...uncounted, noProgress: priorNoProgress } : uncounted,
            deps,
            err.code,
            err.message,
          );
          await saveRunState(contained.state);
          syncRevision(deps, contained.state);
          return { done: contained.done, state: contained.state };
        }
        throw err;
      } finally {
        applyWatch?.();
      }
      syncRevision(deps, state);
      if ((await stopRequested(deps)) && state.status === "running") {
        state = {
          ...state,
          status: "stopped",
          ...stopCause(deps),
        };
      }
      await saveRunState(state);
      return { done: state.status !== "running", state };
    });

    state = turn.state;
    if (turn.done) {
      return state;
    }

    if (turn.pendingBatch) {
      const ran = await runBatch(state, turn.pendingBatch, deps, owner);
      state = ran.state;
      owner = ran.owner;
      if (state.status !== "running") return state;
      continue;
    }

    if (turn.pendingJob) {
      const { job, operationId, generation, isCorrection, graphCorrectionTrial, supervisorWorkDispatch, confined, hostChange, source, notBefore, session, recheck } =
        turn.pendingJob;
      const { result, outOfScope, worktreeChanged, checkedDigest, staleIdentity, afterDigest, endedAt } = await executePendingJob(state, turn.pendingJob, deps);

      state = await withRunLock(state.stateDir, async () => {
        // What the job's model requests used, as its executor reported it, whatever becomes of its result (run-cost.ts):
        // a job stopped or fenced mid-flight still spent its tokens.
        state = bookJobUsage(chargeActiveTime(await reloadRunState(state), deps), job, result.usage);
        syncRevision(deps, state);
        if (await stopRequested(deps) || state.status !== "running") {
          if (state.status === "running") {
            state = {
              ...state,
              status: "stopped",
              ...stopCause(deps),
            };
          }
          await saveRunState(state);
          return state;
        }

        const renewed = await tryRenewOwner(state.stateDir, owner, deps.host.childPid);
        if (!renewed) {
          if (state.status === "running") {
            state = {
              ...state,
              status: "stopped",
              stopReason: "operator stop",
              blocker: "run owner lease cleared",
            };
            await saveRunState(state);
          }
          return state;
        }
        owner = renewed;

        if (state.generation !== generation) {
          state = {
            ...state,
            status: "stopped",
            stopReason: "stale job result identity",
            blocker: `generation ${generation} != ${state.generation}`,
          };
          await saveRunState(state);
          return state;
        }
        if (staleIdentity !== undefined) {
          const { pendingDispatch, ...rest } = state;
          state = {
            ...rest,
            ...(pendingDispatch ? { pendingDispatch: { ...pendingDispatch, status: "failed" as const } } : {}),
            status: "stopped",
            stopReason: "stale job result identity",
            blocker: staleIdentity,
          };
          await saveRunState(state);
          return state;
        }
        state = applyDispatchResult(withCandidateDigest(state, afterDigest), {
          job,
          operationId,
          generation,
          isCorrection,
          graphCorrectionTrial,
          supervisorWorkDispatch,
          result: outOfScope.length > 0 ? scopeViolation(result, job, outOfScope) : result,
          canRecover: deps.supervisor !== undefined,
          candidateDigest: checkedDigest ?? afterDigest,
          worktreeChanged,
          confined,
          hostChange,
          endedAt,
        });
        if (recheck !== undefined) {
          // A retry the controller queued for this job carries the recheck on; the last try settles it.
          if (state.executorRetry !== undefined && state.executorRetry.recheck === undefined) {
            state = { ...state, executorRetry: { ...state.executorRetry, recheck: { ...recheck, confined } } };
          } else {
            state = await settleRecheck(state, recheck, operationId, outOfScope.length > 0 ? "failed" : result.status, deps);
          }
        }
        syncRevision(deps, state);
        if ((await stopRequested(deps)) && state.status === "running") {
          state = {
            ...state,
            status: "stopped",
            ...stopCause(deps),
          };
        }
        await saveRunState(state);
        return state;
      });

      if (state.status !== "running") {
        return state;
      }
    }
  }
}

/** What running one admitted job to its end produced, before the run records it. */
interface JobOutcome {
  result: Awaited<ReturnType<Runner["runJob"]>>;
  outOfScope: string[];
  worktreeChanged: boolean | undefined;
  checkedDigest: string | undefined;
  staleIdentity: string | undefined;
  afterDigest: string | undefined;
  /** When the job's run ended (ISO 8601): its session's `settledAt`, so a batch entry recorded after earlier ones is not dated by them. */
  endedAt: string;
}

/**
 * Run one admitted job through the runner and judge what it changed against its
 * scope. No run lock is held while it runs; recording the outcome is the caller's.
 */
async function executePendingJob(state: DurableRunState, pending: PendingJob, deps: LoopDeps, outer?: AbortSignal): Promise<JobOutcome> {
  const { job, operationId, generation, confined, hostChange, source, notBefore, session, recheck } = pending;
  void recheck;
  const abort = new AbortController();
  // A job of a batch also ends when the batch does.
  if (outer?.aborted) abort.abort();
  else outer?.addEventListener("abort", () => abort.abort(), { once: true });
  const stopWatch = watchForStop(state.stateDir, deps, abort);
  let result: Awaited<ReturnType<Runner["runJob"]>>;
  let children: ReturnType<typeof createChildPort> | undefined;
  let before: Map<string, string> | undefined;
  let checkedDigest: string | undefined;
  let staleIdentity: string | undefined;
  try {
    if (notBefore !== undefined) {
      // A wait on the clock is charged to waitMs when admitted, not to active time.
      const resumeClock = deps.activeClock?.pause();
      try {
        await sleepUntil(notBefore, abort.signal);
      } finally {
        resumeClock?.();
      }
    }
    const unchanged = abort.signal.aborted ? undefined : await worktreeChangeFingerprints(state.worktreePath);
    if (!abort.signal.aborted && !(await startDispatch(state, operationId, deps))) abort.abort();
    if (abort.signal.aborted) {
      result = { status: "failed", summary: "executor cancelled before start", runId: state.runId, operationId, generation };
    } else {
      before = unchanged;
      // A job that asks for a bwrap sandbox runs within the run's scope too: its writes stay in the workspace.
      const confinedRun = confined || job.confinement?.kind === "bwrap";
      const confinement = confinedRun ? await jobConfinement(state) : undefined;
      children =
        job.kind === "agent" || job.tools !== undefined
          ? createChildPort(
              { job, operationId, generation },
              {
                stateDir: state.stateDir,
                runner: deps.runner,
                shouldStop: () => stopRequested(deps),
                signal: abort.signal,
                ...(confinement !== undefined ? { confinement } : {}),
              },
            )
          : undefined;
      if (job.checkout !== undefined) {
        const ran = await runInCheckout({
          job: job as JobSpec & { checkout: CheckoutSpec },
          operationId,
          generation,
          runId: state.runId,
          repoPath: state.intake.repoPath,
          worktreePath: state.worktreePath,
          pinnedHead: runBaseCommit(state),
          ...(runBaseCommit(state) !== state.intake.pinnedHead ? { identityBase: runBaseCommit(state) } : {}),
          stateDir: state.stateDir,
          artifactDir: state.artifactDir,
          ...(confinedRun ? { scratchDir: scratchDirOf(state) } : {}),
          runScratchDir: scratchDirOf(state),
          checks: state.definition.environment?.checks ?? [],
          prepare: state.definition.environment?.prepare ?? [],
          bundlePath: state.intake.bundle.bundlePath,
          runner: deps.runner,
          signal: abort.signal,
          ...(source !== undefined ? { source } : {}),
        });
        result = ran.result;
        checkedDigest = ran.candidateDigest;
        staleIdentity = ran.staleIdentity;
      } else {
        const resultContract = resolveResultContract(state, job);
        result = await deps.runner.runJob(job, {
          runId: state.runId,
          operationId,
          generation,
          worktreePath: state.worktreePath,
          artifactDir: state.artifactDir,
          scratchDir: scratchDirOf(state),
          signal: abort.signal,
          ...(confinement !== undefined ? { confinement } : {}),
          ...(children !== undefined ? { children } : {}),
          ...(source !== undefined ? { executorSource: source } : {}),
          ...(session !== undefined ? { session } : {}),
          ...(resultContract !== undefined ? { resultContract } : {}),
        });
      }
    }
  } finally {
    // A parent that stopped, timed out, or returned early can leave a child running.
    await children?.close();
    stopWatch();
  }
  const endedAt = new Date().toISOString();
  if (hostChange) {
    result = {
      ...result,
      evidence: [
        ...(result.evidence ?? []),
        {
          kind: "other",
          payload: {
            hostChange: { operationId, executorId: job.executor?.id ?? job.kind, reason: "ran outside the run's scope under the operator's hostRepair grant" },
          },
        },
      ],
    };
  }
  // Executors may run unconfined, so scope is checked against what actually changed.
  let outOfScope: string[] = [];
  // Whether the job changed the worktree at all: a timed-out agent that did made progress worth continuing.
  let worktreeChanged: boolean | undefined;
  if (before !== undefined) {
    const changed = changedPaths(before, await worktreeChangeFingerprints(state.worktreePath));
    worktreeChanged = changed.length > 0;
    // New means absent before the job: neither dirty in the pre-job
    // snapshot nor a clean file tracked at HEAD.
    const tracked = job.readOnly === true ? await trackedAtHead(state.worktreePath, changed) : new Set<string>();
    outOfScope = pathsOutsideWriteScope(changed, job, (rel) => !before.has(rel) && !tracked.has(rel));
  }
  const afterDigest = await liveCandidateDigest(state);
  return { result, outOfScope, worktreeChanged, checkedDigest, staleIdentity, afterDigest, endedAt };
}

const STOP_POLL_MS = 200;

/** Resolve at `until`, or as soon as the run stops. */
function sleepUntil(until: string, signal: AbortSignal): Promise<void> {
  const target = Date.parse(until);
  if (!(target - Date.now() > 0) || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout;
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    // Sleep in steps no longer than MAX_TIMER_MS: Node fires a longer timer after 1ms.
    const arm = () => {
      const left = target - Date.now();
      if (!(left > 0)) return done();
      timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
    };
    arm();
    signal.addEventListener("abort", done, { once: true });
  });
}

/** The longest delay setTimeout honours; a longer one is replaced by 1ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Mark an admitted dispatch as handed to the runner, while it is still the
 * run's outstanding job and the run may still act. Until then a restart may
 * drop it as never started.
 */
async function startDispatch(state: DurableRunState, operationId: string, deps: LoopDeps): Promise<boolean> {
  return withRunLock(state.stateDir, async () => {
    const current = await reloadRunState(state);
    const pending = pendingRecord(current, operationId);
    if (current.status !== "running" || pending === undefined || pending.status !== "waiting") {
      return false;
    }
    if (await stopRequested(deps)) return false;
    const started: DurableRunState = updatePendingRecord(current, operationId, (p) => ({ ...p, status: "pending", startedAt: new Date().toISOString() }));
    await saveRunState(started);
    syncRevision(deps, started);
    return true;
  });
}

/** Environment checks and preparation commands the graph declares. */
function setupCommands(env: EnvironmentDeclaration | undefined): number {
  return (env?.checks?.length ?? 0) + (env?.prepare?.length ?? 0);
}

/** A checkout job's own checks and preparation run before its commands, and count as a job of their own. */
function jobCost(state: DurableRunState, job: JobSpec): number {
  return job.checkout !== undefined && setupCommands(state.definition.environment) > 0 ? 2 : 1;
}

/**
 * B1/B2: resolves `job.resultSchema` against the run's own plugin-declared
 * contracts, so the executor receives real schema text (and any reference id
 * sets the job supplied) instead of a bare name. Admission already refused a
 * name the plugin did not declare, so a miss here just means no contract
 * applies to this job.
 */
function resolveResultContract(state: DurableRunState, job: JobSpec): JobContext["resultContract"] {
  if (job.resultSchema === undefined) return undefined;
  const contract = state.definition.resultContracts?.find((c) => c.name === job.resultSchema);
  if (contract === undefined) return undefined;
  return {
    name: contract.name,
    schema: contract.schema,
    ...(contract.references !== undefined ? { references: contract.references } : {}),
    ...(job.knownReferences !== undefined ? { knownReferences: job.knownReferences } : {}),
  };
}

function withCandidateDigest(state: DurableRunState, digest: string | undefined): DurableRunState {
  if (digest === undefined) {
    const { candidateDigest: _dropped, ...rest } = state;
    void _dropped;
    return refreshCaseFile(rest);
  }
  // A finding the supervisor made against the previous candidate goes stale now.
  return refreshCaseFile({ ...state, candidateDigest: digest });
}

/**
 * Check the graph's declared environment before normal work, outside the run
 * lock so Stop is not held up by slow preparation. A missing tool or failed
 * preparation stops the run; a changed pinned file blocks normal jobs and
 * hands the run to the supervisor, once per active version.
 */
async function preflightEnvironment(state: DurableRunState, deps: LoopDeps): Promise<DurableRunState> {
  const env = state.definition.environment!;
  if (setupCommands(env) > 0) {
    // Reserved and saved before anything runs, so a crash or another resume cannot run it for free.
    state = await withRunLock(state.stateDir, async () => {
      let next = chargeActiveTime(await reloadRunState(state), deps);
      syncRevision(deps, next);
      if (next.status !== "running") return next;
      next =
        next.budgets.jobs <= 0
          ? { ...next, status: "stopped", stopReason: "budgets exhausted", blocker: "jobs" }
          : { ...next, budgets: { ...next.budgets, jobs: next.budgets.jobs - 1 } };
      await saveRunState(next);
      return next;
    });
    if (state.status !== "running") return state;
  }
  const abort = new AbortController();
  const stopWatch = watchForStop(state.stateDir, deps, abort);
  let outcome: EnvironmentOutcome;
  try {
    outcome = await checkEnvironment({ state, env, runner: deps.runner, signal: abort.signal });
  } catch (err) {
    outcome = {
      kind: "failed",
      operationId: `env-${state.stateRevision}`,
      evidence: [],
      stopReason: "environment check failed",
      blocker: err instanceof Error ? err.message : String(err),
    };
  } finally {
    stopWatch();
  }
  return withRunLock(state.stateDir, async () => {
    state = chargeActiveTime(await reloadRunState(state), deps);
    syncRevision(deps, state);
    if (state.status !== "running") return state;
    if (abort.signal.aborted || (await stopRequested(deps))) {
      state = { ...state, status: "stopped", ...stopCause(deps) };
      await saveRunState(state);
      return state;
    }
    const job: JobSpec = {
      stageId: state.current.stageId,
      kind: "command",
      purpose: "diagnostic",
      instruction: "environment check",
      readOnly: true,
    };
    const producer: EvidenceProducer = {
      operationId: outcome.operationId,
      stageId: job.stageId,
      attempt: state.current.attempt,
      purpose: job.purpose,
      readOnly: true,
      kind: job.kind,
      executorId: BUILTIN_COMMAND_EXECUTOR_ID,
    };
    const before = state.evidence.length;
    state = recordJobEvidence(state, job, producer, outcome.evidence, state.candidateDigest);
    const refs = state.evidence.slice(before).map((e) => e.ref);
    const { environmentBlock, ...unblocked } = state;
    switch (outcome.kind) {
      case "ready":
        state = unblocked;
        break;
      case "failed":
        state = { ...state, status: "stopped", stopReason: outcome.stopReason, blocker: boundText(outcome.blocker), stopEvidenceRefs: refs };
        break;
      case "changed":
        if (environmentBlock?.activeVersion === state.activeVersion) {
          state = {
            ...state,
            status: "stopped",
            stopReason: "environment changed",
            blocker: boundText(`no repair updated the environment declaration: ${outcome.reason}`),
            stopEvidenceRefs: refs,
          };
        } else if (deps.supervisor === undefined) {
          state = { ...state, status: "stopped", stopReason: "environment changed", blocker: boundText(outcome.reason), stopEvidenceRefs: refs };
        } else {
          state = enterRecovery(
            { ...state, environmentBlock: { activeVersion: state.activeVersion, reason: outcome.reason } },
            "environment_changed",
            boundText(outcome.reason),
            refs,
          );
        }
        break;
    }
    state = { ...state, stateRevision: state.stateRevision + 1 };
    await saveRunState(state);
    syncRevision(deps, state);
    return state;
  });
}

/**
 * `qualify_repair` target `environment` (sourceRepair): re-pin each pinned
 * file that drifted in the pinned base to the digest observed there, then run
 * the declaration's checks and preparation against it. Passing checks admit
 * the re-pin, recorded with its evidence, and lift the block; a failing check
 * stops the run as the preflight would, with the declaration unchanged. A file
 * missing at the base or touched by the run's own change is refused in-turn.
 */
async function applyEnvironmentRepin(
  state: DurableRunState,
  qualify: QualifyRepairSpec,
  deps: LoopDeps,
  signal?: AbortSignal,
): Promise<DurableRunState> {
  const plan = await planEnvironmentRepin(state);
  if ("refusal" in plan) return inadmissible(state, { precondition: "qualify_repair environment rejected", detail: plan.refusal });
  const env = withEnvironmentRepins(state.definition.environment!, plan.repins);
  if (setupCommands(env) > 0) {
    if (state.budgets.jobs <= 0) return { ...state, status: "stopped", stopReason: "budgets exhausted", blocker: "jobs" };
    // Reserved and saved before the checks run, as the preflight does.
    state = { ...state, budgets: { ...state.budgets, jobs: state.budgets.jobs - 1 } };
    await saveRunState(state);
  }
  let outcome: EnvironmentOutcome;
  try {
    outcome = await checkEnvironment({ state, env, runner: deps.runner, signal: signal ?? new AbortController().signal });
  } catch (err) {
    outcome = {
      kind: "failed",
      operationId: `env-${state.stateRevision}`,
      evidence: [],
      stopReason: "environment check failed",
      blocker: err instanceof Error ? err.message : String(err),
    };
  }
  const job: JobSpec = {
    stageId: state.current.stageId,
    kind: "command",
    purpose: "diagnostic",
    instruction: "environment check of the re-pinned declaration",
    readOnly: true,
  };
  const producer: EvidenceProducer = {
    operationId: outcome.operationId,
    stageId: job.stageId,
    attempt: state.current.attempt,
    purpose: job.purpose,
    readOnly: true,
    kind: job.kind,
    executorId: BUILTIN_COMMAND_EXECUTOR_ID,
  };
  const repin = { kind: "other" as const, payload: { environment: { repin: plan.repins, reason: boundText(qualify.reason) } } };
  const before = state.evidence.length;
  state = recordJobEvidence(state, job, producer, [repin, ...outcome.evidence], state.candidateDigest);
  const refs = state.evidence.slice(before).map((e) => e.ref);
  const paths = plan.repins.map((r) => r.path).join(", ");
  // An operator stop or the active-time budget aborts the checks: that is the stop, not a failed check
  // (the caller applies stopCause only to a still-running state). The declaration stays unchanged.
  if (signal?.aborted === true || (await stopRequested(deps))) {
    return { ...state, status: "stopped", ...stopCause(deps) };
  }
  if (outcome.kind !== "ready") {
    const blocker = outcome.kind === "failed" ? outcome.blocker : outcome.reason;
    return {
      ...state,
      status: "stopped",
      stopReason: outcome.kind === "failed" ? outcome.stopReason : "environment changed",
      blocker: boundText(`re-pinning ${paths} was not applied: ${blocker}`),
      stopEvidenceRefs: refs,
    };
  }
  const at = new Date().toISOString();
  const { environmentBlock: _block, ...unblocked } = state;
  void _block;
  const next: DurableRunState = {
    ...unblocked,
    definition: { ...state.definition, environment: env },
    environmentRepins: [
      ...(state.environmentRepins ?? []),
      ...plan.repins.map((r) => ({
        ...r,
        reason: boundText(qualify.reason),
        evidenceRefs: refs,
        activeVersion: state.activeVersion,
        ...(state.recoveryEpisodeId !== undefined ? { episodeId: state.recoveryEpisodeId } : {}),
        at,
      })),
    ],
  };
  return noteOutcome(
    next,
    `re-pinned ${plan.repins.map((r) => `${r.path} ${r.from.slice(0, 12)} -> ${r.to.slice(0, 12)}`).join(", ")} to the digest at the pinned base commit; the environment checks passed (${refs.join(", ")}) and jobs are no longer blocked`,
  );
}

/** Abort an outstanding job, and any child it is waiting on, once the run stops or its time runs out. Returns the disposer. */
function watchForStop(stateDir: string, deps: LoopDeps, abort: AbortController): () => void {
  // Timers can fire before the monotonic deadline, so recheck before aborting.
  let deadline: NodeJS.Timeout | undefined;
  const armDeadline = (clock: ActiveClock) => {
    const left = clock.remaining();
    if (left === 0) return abort.abort();
    // Node fires a timer whose delay exceeds MAX_TIMER_MS after 1ms; a long
    // budget re-arms in steps instead (the clock is rechecked each time).
    deadline = setTimeout(() => armDeadline(clock), Math.min(left + 1, MAX_TIMER_MS));
    deadline.unref();
  };
  if (deps.activeClock !== undefined) armDeadline(deps.activeClock);
  let checking = false;
  const timer = setInterval(() => {
    if (checking || abort.signal.aborted) return;
    checking = true;
    void (async () => {
      try {
        const stopped =
          (await stopRequested(deps)) || (await loadRunState(stateDir)).status !== "running";
        if (stopped) abort.abort();
      } catch {
        /* state briefly unavailable during an atomic rename; check again */
      } finally {
        checking = false;
      }
    })();
  }, STOP_POLL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    clearTimeout(deadline);
  };
}

async function tryRenewOwner(
  stateDir: string,
  owner: RunOwnerClaim | undefined,
  childPid: number | undefined,
): Promise<RunOwnerClaim | undefined> {
  if (!owner) {
    return undefined;
  }
  try {
    return await renewRunOwner(stateDir, owner.ownerId, {
      ...(childPid !== undefined ? { childPid } : {}),
    });
  } catch {
    // Stop may clear the durable claim while a runner job is in flight.
    return undefined;
  }
}

async function reloadRunState(state: DurableRunState): Promise<DurableRunState> {
  try {
    return await loadRunState(state.stateDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return state;
    }
    throw err;
  }
}

/**
 * docs/design-graph-topology.md §4.3.1 (decided): a graph that acts for a node no declared edge reaches stops the run final as a
 * plugin defect, unless the task grants source repair (a repairable bundle, repair hooks, corrections left) and a supervisor is
 * configured: then the run enters recovery with the cause (trigger `plugin_inadmissible`) instead. The supervisor may re-decide along
 * the declared edges, end the run `needs-repair` with its evidence, or qualify a code repair; nodes, edges and outcomes stay fixed.
 * Without the grant nothing changes and no model is called.
 */
function escalateUndeclaredEdge(next: DurableRunState, deps: LoopDeps): DurableRunState {
  if (next.status !== "stopped" || next.mode === "recovery" || next.stopReason !== UNDECLARED_EDGE) return next;
  if (deps.supervisor === undefined || deps.repair === undefined || !sourceRepairable(next) || next.budgets.corrections <= 0) return next;
  const { stopReason: _r, blocker, stopEvidenceRefs, stopClass: _c, ...rest } = next;
  void _r;
  void _c;
  return enterRecovery({ ...rest, status: "running" }, "plugin_inadmissible", `${UNDECLARED_EDGE}: ${blocker ?? "the graph named a node no declared edge reaches"}`, stopEvidenceRefs ?? []);
}

function enterRecovery(
  state: DurableRunState,
  code: string,
  message: string,
  evidenceRefs: string[] = [],
  offers: EntryOffer[] = [],
): DurableRunState {
  return {
    ...state,
    mode: "recovery",
    status: "running",
    recoveryEpisodeId: `ep-${randomUUID().slice(0, 8)}`,
    recoveryTrigger: {
      code,
      message,
      ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
      ...(offers.length > 0 ? { offers: offers.map((o) => ({ ...o })) } : {}),
    },
  };
}

/**
 * §5.2: when the open side visit is settled, the recovery episode the
 * controller opens (trigger `supervisor_node_settled`), citing the receipts
 * and each requirement's validation reason; undefined when it is not.
 */
function openSettledEpisode(state: DurableRunState): DurableRunState | undefined {
  const side = settledSideVisit(state);
  if (side === undefined) return undefined;
  const trigger = settledTrigger(state, side, boundText);
  return enterRecovery(state, SUPERVISOR_NODE_SETTLED, trigger.message, trigger.evidenceRefs);
}

/**
 * After crash/timeout the child process is dead. Replace it before recovery
 * continues so Return can advance again. In-process hosts need no restart.
 */
async function restartDeadChildHost(
  state: DurableRunState,
  deps: LoopDeps,
  code: "plugin_crash" | "plugin_timeout" | "plugin_malformed" | "unhandled",
): Promise<{ ok: true } | { ok: false; stopReason: string; blocker: string }> {
  if (code !== "plugin_crash" && code !== "plugin_timeout") {
    return { ok: true };
  }
  if (deps.host.childPid === undefined) {
    return { ok: true };
  }
  if (!deps.recreateHost) {
    return {
      ok: false,
      stopReason: `plugin host: ${code === "plugin_crash" ? "crash" : "timeout"}`,
      blocker: "host restart unavailable after child failure",
    };
  }
  await deps.host.close().catch(() => undefined);
  try {
    deps.host = await deps.recreateHost({
      intake: state.intake,
      activeVersion: state.activeVersion,
      generation: state.generation,
    });
  } catch (err) {
    return {
      ok: false,
      stopReason: "plugin host restart failed",
      blocker: err instanceof Error ? err.message : String(err),
    };
  }
  return { ok: true };
}

/** Shared advance/evaluate host-failure containment → recovery or concrete stop. */
/**
 * Calls the plugin's `advance` with the view's evidence in the form the host reads: externalized for a host that
 * hydrates lazily (the plugin worker), hydrated here for any other. A blob that cannot be read is the host
 * observation `evidence_unavailable`, not a crash.
 */
async function advanceWithEvidence(
  host: PluginHost,
  state: DurableRunState,
  view: RunView,
  ctx: { runId: string; operationId: string; expectedStateRevision: number },
): ReturnType<PluginHost["advance"]> {
  let sent = view;
  try {
    sent = { ...view, evidence: evidenceForHost(host, state.stateDir, view.evidence) };
  } catch (err) {
    if (!isEvidenceUnavailable(err)) throw err;
    return { ok: false, observation: { kind: "child_observation", code: "evidence_unavailable", message: err instanceof Error ? err.message : String(err) } };
  }
  return host.advance(ctx, sent);
}

async function containHostFailure(
  state: DurableRunState,
  deps: LoopDeps,
  observationCode: string,
  message: string,
): Promise<{ done: boolean; state: DurableRunState }> {
  if (await stopRequested(deps)) {
    return {
      done: true,
      state: {
        ...state,
        status: "stopped",
        ...stopCause(deps),
      },
    };
  }
  const code = mapHostFailureCode(observationCode);
  if (deps.supervisor) {
    const restarted = await restartDeadChildHost(state, deps, code);
    if (!restarted.ok) {
      return {
        done: true,
        state: {
          ...state,
          status: "stopped",
          stopReason: restarted.stopReason,
          blocker: restarted.blocker,
        },
      };
    }
    return {
      done: false,
      state: enterRecovery(state, code, message),
    };
  }
  return {
    done: true,
    state: {
      ...state,
      status: "stopped",
      stopReason: `plugin host: ${observationCode}`,
      blocker: message,
    },
  };
}

function mapHostFailureCode(
  code: string,
): "plugin_crash" | "plugin_timeout" | "plugin_malformed" | "unhandled" {
  switch (code) {
    case "crash":
      return "plugin_crash";
    case "timeout":
      return "plugin_timeout";
    case "malformed":
      return "plugin_malformed";
    default:
      return "unhandled";
  }
}

/**
 * `inline` is for a read-only consumer whose evidence is already hydrated (replay): the records are sent as they
 * are, with no safety-valve externalization, so building the view never writes into the run's evidence store.
 */
export function toRunView(state: DurableRunState, options: { inline?: boolean; resumeCommand?: string | undefined } = {}): RunView {
  const view: RunView = {
    runId: state.runId,
    resumeCommand: options.resumeCommand ?? `graphloom resume ${state.runId}`,
    task: {
      request: state.intake.task.request,
      ...(state.intake.task.repo !== undefined ? { repo: state.intake.task.repo } : {}),
    },
    current: structuredClone(state.current),
    receipts: structuredClone(state.receipts),
    evidence: structuredClone(options.inline === true ? state.evidence : evidenceForView(state.stateDir, state.evidence)),
    outstanding: structuredClone(state.outstanding),
    budgets: { ...state.budgets },
    validatorBindings: structuredClone(state.validatorBindings),
    generation: state.generation,
    stateRevision: state.stateRevision,
    activeVersion: state.activeVersion,
  };
  if (state.candidateDigest !== undefined) {
    view.candidateDigest = state.candidateDigest;
  }
  if (state.privateState !== undefined) {
    view.privateState = state.privateState;
  }
  if (state.recoveryEpisodeId !== undefined) {
    view.recoveryEpisodeId = state.recoveryEpisodeId;
  }
  if (state.openAttempt !== undefined && Object.keys(state.openAttempt).length > 0) {
    view.openAttempt = { ...state.openAttempt };
  }
  view.topology = topologyView(state);
  const recheckable = state.definition.requirements.map((r) => r.id).filter((id) => !("refusal" in recheckTarget(state, id)));
  if (recheckable.length > 0) {
    view.recheckable = recheckable;
    view.recheckJobs = recheckJobsView(state);
  }
  if (state.lastResume !== undefined) {
    view.resume = { ...state.lastResume };
  }
  const correctionTrials = state.correctionTrials ?? {};
  const handoff = state.handoff ?? {};
  const mark = progressMark(state);
  const repeatedProposals = state.repeatedProposals?.mark === mark ? state.repeatedProposals.entries : {};
  if (Object.keys(correctionTrials).length > 0 || Object.keys(handoff).length > 0 || Object.keys(repeatedProposals).length > 0) {
    view.escalation = {
      correctionTrials: { ...correctionTrials },
      handoff: structuredClone(handoff),
      repeatedProposals: structuredClone(repeatedProposals),
    };
  }
  if (state.repairCandidates !== undefined && state.repairCandidates.length > 0) {
    view.repairCandidates = state.repairCandidates.map((c) => ({
      artifactId: c.artifactId,
      status: c.status,
      target: c.target,
      ...(c.executorId !== undefined ? { executorId: c.executorId } : {}),
      reason: c.reason,
      ...(c.candidateDigest !== undefined ? { candidateDigest: c.candidateDigest } : {}),
      ...(c.qualifiedAt !== undefined ? { qualifiedAt: c.qualifiedAt } : {}),
      ...(c.rejectionReason !== undefined ? { rejectionReason: c.rejectionReason } : {}),
      ...(c.preflightSummary !== undefined ? { preflightSummary: c.preflightSummary } : {}),
      ...(c.patchSummary !== undefined ? { patchSummary: c.patchSummary } : {}),
    }));
  }
  const sessions = agentSessionViews(state);
  if (sessions !== undefined) view.agentSessions = sessions;
  const answers = state.caseFile?.answers;
  if (answers !== undefined && answers.length > 0) {
    view.operatorAnswers = answers.map((a) => ({ questionId: a.questionId, question: a.question, answer: a.answer, at: a.at, operator: a.operator }));
  }
  const { grants } = state.intake;
  view.repairAuthority = {
    contract: manifestRepairContract(state.intake.bundle.manifestRaw),
    grants: {
      sourceRepair: grants.sourceRepair,
      validatorSubstitution: grants.validatorSubstitution,
      executorRepair: grants.executorRepair === true,
      hostRepair: grants.hostRepair === true,
    },
  };
  return view;
}

/**
 * The harness a decide() call ran on, from the supervisor's binding (a
 * binding without one is Pi's), and the token usage it reported, for the
 * episode record; `graphloom stats` reports both per harness. A supervisor
 * without a binding (scripted) records neither.
 */
function episodeHarness(supervisor: Supervisor): { harness?: string; usage?: NonNullable<ReturnType<NonNullable<Supervisor["drainUsage"]>>> } {
  const binding = readBinding(supervisor);
  const usage = supervisor.drainUsage?.();
  return {
    ...(binding !== undefined ? { harness: bindingHarness(binding) } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function settleSupervisorUsage(
  state: DurableRunState,
  supervisor: Supervisor,
): DurableRunState {
  const calls = supervisor.drainProviderCalls?.() ?? 0;
  if (calls <= 0) {
    return state;
  }
  return {
    ...state,
    budgets: {
      ...state.budgets,
      agentInvocations: Math.max(0, state.budgets.agentInvocations - calls),
    },
    stateRevision: state.stateRevision + 1,
  };
}

/**
 * Record the remedies the supervisor host applied to failed provider turns,
 * charging any time it spent waiting out a quota reset or a transient-error
 * backoff to `waitMs`.
 */
function settleSupervisorRemedies(state: DurableRunState, supervisor: Supervisor, episodeId: string): DurableRunState {
  const applied = supervisor.drainRemedies?.() ?? [];
  if (applied.length === 0) return state;
  let next = state;
  let waited = 0;
  for (const r of applied) {
    const waitedMs = r.waitedMs !== undefined && r.waitedMs > 0 ? Math.ceil(r.waitedMs) : undefined;
    if (waitedMs !== undefined) waited += waitedMs;
    next = recordRemedy(next, {
      at: r.at,
      condition: `supervisor provider ${r.failureClass}`,
      remedy:
        r.remedy === "wait_and_retry"
          ? r.waitBasis === "operator"
            ? `waited ${Math.ceil((waitedMs ?? 0) / 1000)}s (the operator's quotaRetryMs; the provider gave no reset time) and retried the turn`
            : `waited ${Math.ceil((waitedMs ?? 0) / 1000)}s for the provider's reset and retried the turn`
          : r.remedy === "backoff_and_retry"
            ? r.waitBasis === "provider"
              ? `waited ${Math.ceil((waitedMs ?? 0) / 1000)}s for the provider's stated retry time after a transient error and retried the turn`
              : `backed off ${Math.ceil((waitedMs ?? 0) / 1000)}s after a transient provider error and retried the turn`
          : r.remedy === "compact_and_retry"
            ? "compacted the supervisor session and retried the turn"
            : r.remedy === "fresh_session_retry"
              ? "retried the turn once in a fresh supervisor session"
              : r.remedy === "resend_interrupted"
                ? "resent the identical prompt after the provider dropped the reply's output"
                : r.remedy === "model_retry"
                  ? `retried the turn once on the next configured model${r.model !== undefined ? ` ${r.model.provider}/${r.model.modelId}` : ""}`
                  : "re-asked the supervisor once to call exactly one tool",
      detail: boundText(r.message),
      episodeId,
      ...(waitedMs !== undefined ? { waitedMs } : {}),
    });
  }
  if (waited > 0) {
    next = { ...next, budgets: { ...next.budgets, waitMs: Math.max(0, (next.budgets.waitMs ?? 0) - waited) } };
  }
  return { ...next, stateRevision: next.stateRevision + 1 };
}

/**
 * Why a decide() call stopped the run. A classified provider failure names
 * its class and the provider's own message (and why no remedy applied);
 * anything else keeps the generic reason.
 */
export function decideFailureStop(err: unknown, pressure?: LaunchMemoryPressure): { stopReason: string; blocker: string } {
  if (isSupervisorProviderError(err)) {
    const named = `supervisor provider ${err.failureClass}: ${err.providerMessage}`;
    if (pressure?.underPressure === true) {
      // The launch's cgroup was throttled when the supervisor stalled: the stall is the host's, not the provider's.
      const stall = `supervisor stalled under memory pressure: ${err.providerMessage}`;
      return {
        stopReason: boundText(stall),
        blocker: boundText(`${stall} (${describePressure(pressure)}; the provider was not shown to fail: kill what holds the memory, or raise the launch's memory.high, and resume)`),
      };
    }
    return {
      stopReason: boundText(named),
      blocker: boundText(err.unremedied !== undefined ? `${named} (not remedied: ${err.unremedied})` : named),
    };
  }
  return { stopReason: "supervisor decide failed", blocker: err instanceof Error ? err.message : String(err) };
}

/** The launch's memory pressure when a supervisor turn timed out (a stall), else undefined. */
async function stallPressure(err: unknown): Promise<LaunchMemoryPressure | undefined> {
  if (!isSupervisorProviderError(err) || err.failureClass !== "timeout") return undefined;
  return launchMemoryPressure().catch(() => undefined);
}

function describePressure(p: LaunchMemoryPressure): string {
  const mib = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MiB`;
  return [
    p.current !== undefined ? `launch memory ${mib(p.current)}` : undefined,
    p.high !== undefined ? `memory.high ${p.high === null ? "max" : mib(p.high)}` : undefined,
    p.highEvents !== undefined ? `memory.events high ${p.highEvents}` : undefined,
    p.fullAvg60 !== undefined ? `memory pressure full avg60 ${p.fullAvg60}%` : undefined,
  ].filter(Boolean).join(", ");
}

/**
 * §4.3: a `stalled` episode's first turn, when the run's progress mark has
 * moved since the last recovery episode decided anything. Only the episode's
 * first turn qualifies, so a supervisor already working the episode keeps it.
 */
function stalledWithFreshEvidence(state: DurableRunState): boolean {
  if (state.recoveryTrigger?.code !== "stalled") return false;
  if (state.lastEpisodeMark === undefined) return false;
  if (state.supervisorMark?.episodeId !== undefined && state.supervisorMark.episodeId === state.recoveryEpisodeId) return false;
  return progressMark(state) !== state.lastEpisodeMark;
}

/** Most consecutive retries the controller grants one executor, whatever it declares. */
const MAX_EXECUTOR_RETRY_LIMIT = 10;
const EXECUTOR_RETRY_BASE_MS = 1_000;
const EXECUTOR_RETRY_MAX_BACKOFF_MS = 60_000;

function retryKey(job: JobSpec): string {
  return `${job.stageId}:${job.purpose}:${job.executor?.id ?? job.kind}`;
}

function clearRetryCount(state: DurableRunState, job: JobSpec): DurableRunState {
  const key = retryKey(job);
  if (state.executorRetryCounts?.[key] === undefined) return state;
  const { [key]: _cleared, ...rest } = state.executorRetryCounts;
  void _cleared;
  return { ...state, executorRetryCounts: rest };
}

/**
 * §4.3: a failure the executor declared retryable (`retryLimit`) is queued to
 * run again unchanged, waiting the executor's own `retryAfterMs` or an
 * exponential backoff, charged to `waitMs` when the retry is admitted.
 * `exhausted` says why a declared-retryable failure is not retried again.
 */
function scheduleExecutorRetry(
  state: DurableRunState,
  job: JobSpec,
  result: Awaited<ReturnType<Runner["runJob"]>>,
  operationId: string,
  flags: Omit<RetryFlags, "attempt" | "limit">,
): { state?: DurableRunState; exhausted?: string; cleared: DurableRunState } {
  const declared = result.retryLimit;
  if (result.status !== "failed" || result.failureKind !== undefined || declared === undefined || !(declared > 0)) {
    return { cleared: state };
  }
  const limit = Math.min(Math.floor(declared), MAX_EXECUTOR_RETRY_LIMIT);
  const key = retryKey(job);
  const done = state.executorRetryCounts?.[key] ?? 0;
  const cleared = clearRetryCount(state, job);
  if (done >= limit) return { exhausted: `after ${done} retries, the executor's limit`, cleared };
  const attempt = done + 1;
  const executorId = job.executor?.id ?? job.kind;
  const askedFor = state.executorRetryAt?.[executorId];
  const retryAt =
    askedFor ?? new Date(Date.now() + Math.min(EXECUTOR_RETRY_BASE_MS * 2 ** (attempt - 1), EXECUTOR_RETRY_MAX_BACKOFF_MS)).toISOString();
  const waitMs = Math.max(0, Date.parse(retryAt) - Date.now());
  const remaining = state.budgets.waitMs ?? 0;
  if (waitMs > remaining) {
    return {
      exhausted: `retry ${attempt} needs a ${Math.ceil(waitMs / 1000)}s wait; ${Math.floor(remaining / 1000)}s of the run's wait budget remain`,
      cleared,
    };
  }
  const queued = queueRetry(state, job, operationId, { key, attempt, limit, executorId, retryAt, flags });
  return {
    cleared,
    state: recordRemedy(queued, {
      condition: `executor ${executorId} ${result.status} (declared retryable)`,
      remedy: `retry ${attempt} of ${limit} after ${Math.ceil(waitMs / 1000)}s, without a model call`,
      detail: boundText(result.summary),
      ...(state.recoveryEpisodeId !== undefined ? { episodeId: state.recoveryEpisodeId } : {}),
      ...(waitMs > 0 ? { waitedMs: waitMs } : {}),
    }),
  };
}

/** Queue `job` to run again unchanged, no earlier than `retryAt` (charged to `waitMs` when it is admitted). */
function queueRetry(
  state: DurableRunState,
  job: JobSpec,
  operationId: string,
  q: { key: string; attempt: number; limit: number; executorId: string; retryAt?: string; flags: Omit<RetryFlags, "attempt" | "limit"> },
): DurableRunState {
  // A continued agent job that failed with a session of its own became that
  // session's successor; continuing the same predecessor again would fork the
  // chain, so the retry continues the failed attempt's session instead.
  const continuedByFailure =
    job.continueFrom !== undefined && (state.agentSessions ?? []).some((r) => r.operationId === operationId);
  const retryJob: JobSpec = continuedByFailure ? { ...job, continueFrom: operationId } : job;
  return {
    ...state,
    executorRetryCounts: { ...state.executorRetryCounts, [q.key]: q.attempt },
    executorRetry: { job: retryJob, attempt: q.attempt, limit: q.limit, ...q.flags },
    ...(q.retryAt !== undefined ? { executorRetryAt: { ...state.executorRetryAt, [q.executorId]: q.retryAt } } : {}),
  };
}

/**
 * A job that asked for it (`JobSpec.timeoutContinuations`) and ran out of its
 * wall clock after changing the worktree has its own agent session continued
 * (`continueFrom` the timed-out operation) instead of going to recovery: the
 * agent made progress and its transcript holds what is left. At most the
 * job's count (and `MAX_TIMEOUT_CONTINUATIONS`) per attempt: the dispatch the
 * graph or supervisor made and every continuation or retry the controller
 * chained from it (`flags.timeoutChain`) share one allowance, counted in run
 * state under the attempt's operation id, so a later attempt of the same
 * stage gets its own and a resume never resets one. The
 * continuation is queued like a retry: it is admitted through the same
 * budget checks as any dispatch, and continues, not repeats, a correction
 * the timed-out try already counted. `declined` says why an opted-in
 * timeout still goes to recovery.
 */
function continueAfterTimeout(
  state: DurableRunState,
  job: JobSpec,
  result: Awaited<ReturnType<Runner["runJob"]>>,
  operationId: string,
  flags: Omit<RetryFlags, "attempt" | "limit">,
  worktreeChanged: boolean | undefined,
): { state?: DurableRunState; declined?: string } {
  if (result.failureKind !== "timeout" || job.kind !== "agent") return {};
  const allowed = Math.min(job.timeoutContinuations ?? 0, MAX_TIMEOUT_CONTINUATIONS);
  if (!(allowed > 0)) return {};
  const key = flags.timeoutChain ?? operationId;
  const used = state.timeoutContinuations?.[key] ?? 0;
  if (worktreeChanged !== true) {
    return { declined: worktreeChanged === false ? "the timed-out try left the worktree unchanged" : "whether the timed-out try changed the worktree is unknown" };
  }
  if (!(state.agentSessions ?? []).some((r) => r.operationId === operationId)) {
    return { declined: "the executor kept no resumable session while it stopped" };
  }
  if (used >= allowed) {
    return { declined: `the attempt dispatched as ${key} already continued ${used} timed-out ${used === 1 ? "session" : "sessions"}, its limit` };
  }
  const executorId = job.executor?.id ?? job.kind;
  const attempt = used + 1;
  const reason = `continue the agent session of ${operationId}, which ran out of time after changing the worktree (continuation ${attempt} of ${allowed})`;
  return {
    state: recordRemedy(
      {
        ...state,
        timeoutContinuations: { ...state.timeoutContinuations, [key]: attempt },
        executorRetry: { job: { ...job, continueFrom: operationId }, attempt, limit: allowed, ...flags, timeoutChain: key, reason },
      },
      {
        condition: `executor ${executorId} timed out after changing the worktree`,
        remedy: `continuing its agent session (${attempt} of ${allowed}) instead of opening a recovery episode`,
        detail: boundText(result.summary),
        ...(state.recoveryEpisodeId !== undefined ? { episodeId: state.recoveryEpisodeId } : {}),
      },
    ),
  };
}

/** Slack after a stated reset time before the job runs again. */
const QUOTA_RESET_MARGIN_MS = 30_000;
/** Consecutive pauses for one job; a reset that keeps passing without relief is not the environment waiting. */
const QUOTA_PAUSE_LIMIT = 3;
export const QUOTA_STOP_PREFIX = "harness quota exhausted until ";
export const QUOTA_RECONCILE_STOP_REASON = "harness quota hit after possible effects; reconcile before resuming";

/** Opens the instruction of a job continued after a usage limit. */
export const QUOTA_CONTINUATION_NOTE =
  "You hit the harness usage limit partway through this job, and it has since reset. Continue where you stopped: observe the worktree and re-check external state before relying on earlier results.";

type QuotaPause = { state?: DurableRunState; stop?: { stopReason: string; blocker: string }; cleared: DurableRunState };

/**
 * A harness out of usage allowance is a condition of the environment, not
 * something recovery can fix: the executor reports `failureKind: "quota"`,
 * when it renews and whether the failed try may have had effects (as data).
 * After the reset (when the run's remaining `waitMs` covers it) the job:
 * - no effects: runs again unchanged;
 * - possible effects, agent session resumable: continues that session, not
 *   its original assignment;
 * - possible effects, not resumable: one recovery episode (`quota_partial`).
 * Otherwise the run stops retryable and a resume applies the same rule. No
 * supervisor episode is opened for the limit itself.
 */
function pauseForQuota(
  state: DurableRunState,
  job: JobSpec,
  result: Awaited<ReturnType<Runner["runJob"]>>,
  operationId: string,
  flags: Omit<RetryFlags, "attempt" | "limit">,
  canRecover: boolean,
): QuotaPause {
  const key = retryKey(job);
  const done = state.executorRetryCounts?.[key] ?? 0;
  const executorId = job.executor?.id ?? job.kind;
  const resetAt = result.resetAt;
  const stopReason = `${QUOTA_STOP_PREFIX}${resetAt ?? "unknown"}`;
  const clean = (result.effects ?? "unknown") === "none";
  const resumable = !clean && job.kind === "agent" && (state.agentSessions ?? []).some((r) => r.operationId === operationId);
  const continued: JobSpec = { ...job, continueFrom: operationId, instruction: `${QUOTA_CONTINUATION_NOTE}\n\n${job.instruction}` };
  // What a resume must not replay: recorded durably wherever the job cannot be continued.
  const cleared: DurableRunState = {
    ...clearRetryCount(state, job),
    ...(!clean && !resumable
      ? {
          reconciliationRequired: {
            operationId,
            stageId: job.stageId,
            reason: boundText(`executor ${executorId} hit a usage limit after a try that may have had effects: ${result.summary}`),
            since: new Date().toISOString(),
          },
        }
      : {}),
  };
  // A partial effect with no session to continue goes to the supervisor (a run already in recovery returns it to that
  // episode as the settlement); the job is never replayed from its original assignment.
  const recovers = !clean && !resumable && canRecover;
  const partial = `executor ${executorId} hit a usage limit after a try that ${result.effects === "some" ? "had" : "may have had"} effects, and its session cannot be continued: ${result.summary}`;
  const stopWith = (blocker: string): QuotaPause => {
    const base = { stopReason, blocker: boundText(blocker) };
    // A resume applies the same rule to the partial effects, with no wait: the operator resumes when ready.
    if (resumable) {
      const queued = queueRetry(cleared, continued, operationId, { key, attempt: 1, limit: QUOTA_PAUSE_LIMIT, executorId, flags });
      return { cleared, stop: base, state: { ...queued, status: "stopped", ...base } };
    }
    if (recovers) return { cleared, stop: base, state: { ...enterRecovery(cleared, "quota_partial", boundText(partial)), status: "stopped", ...base } };
    return { cleared, stop: base };
  };
  if (!clean && !resumable && !canRecover) {
    return {
      cleared,
      stop: {
        stopReason: QUOTA_RECONCILE_STOP_REASON,
        blocker: boundText(`executor ${executorId} hit a usage limit after a try that may have had effects (reset ${resetAt ?? "unknown"}): ${result.summary}`),
      },
    };
  }
  if (resetAt === undefined) {
    return stopWith(`executor ${executorId} reported a usage limit with no reset time: ${result.summary}`);
  }
  const retryAt = new Date(Date.parse(resetAt) + QUOTA_RESET_MARGIN_MS).toISOString();
  const waitMs = Math.max(0, Date.parse(retryAt) - Date.now());
  const remaining = state.budgets.waitMs ?? 0;
  if (done >= QUOTA_PAUSE_LIMIT || waitMs > remaining) {
    const why =
      done >= QUOTA_PAUSE_LIMIT
        ? `still limited after ${done} waits`
        : `the ${Math.ceil(waitMs / 1000)}s wait exceeds the ${Math.floor(remaining / 1000)}s of waitMs left`;
    return stopWith(`executor ${executorId} usage limit (${why}): ${result.summary}`);
  }
  const remedy = (what: string, next: DurableRunState): DurableRunState =>
    recordRemedy(next, {
      condition: `harness quota (executor ${executorId})`,
      remedy: `waiting ${Math.ceil(waitMs / 1000)}s until the harness quota resets at ${resetAt}, then ${what}, without a model call`,
      detail: boundText(result.summary),
      ...(state.recoveryEpisodeId !== undefined ? { episodeId: state.recoveryEpisodeId } : {}),
      ...(waitMs > 0 ? { waitedMs: waitMs } : {}),
    });
  if (recovers) {
    // The episode starts once the loop has waited out the reset.
    const held = enterRecovery(
      { ...cleared, quotaHold: { until: retryAt }, budgets: { ...cleared.budgets, waitMs: remaining - waitMs } },
      "quota_partial",
      boundText(partial),
    );
    return { cleared, state: remedy("opening one recovery episode (the try's effects are unknown and its session cannot be continued)", held) };
  }
  const queued = queueRetry(state, resumable ? continued : job, operationId, { key, attempt: done + 1, limit: QUOTA_PAUSE_LIMIT, executorId, retryAt, flags });
  return { cleared, state: remedy(resumable ? "continuing the agent session" : "running the job again", queued) };
}

/** Apply a pending operator model switch before the next supervisor prompt. */
async function applyOperatorSwitch(state: DurableRunState, supervisor: Supervisor): Promise<DurableRunState> {
  let pending: PendingSwitchRequest | undefined;
  try {
    pending = await readSwitchRequest(state.stateDir);
  } catch (err) {
    await clearSwitchRequest(state.stateDir);
    return noteOutcome(state, `operator model switch request ignored: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (pending === undefined) return state;
  const { id, ...order } = pending;
  if (state.supervisorMark === undefined) {
    state = markProposal(state, { type: "switch_model", ...order, reason: `operator request: ${order.reason}` });
  }
  const stateDir = state.stateDir;
  state = await applyModelSwitch(state, supervisor, order, "operator", () => clearSwitchRequest(stateDir, id));
  await saveRunState(state);
  return state;
}

async function applyDecision(
  state: DurableRunState,
  decision: GraphDecision,
  deps: LoopDeps,
  signal?: AbortSignal,
): Promise<DurableRunState> {
  // Recovery decisions must not overwrite graph-owned private bookkeeping.
  if (decision.privateState !== undefined && state.mode !== "recovery") {
    state = { ...state, privateState: decision.privateState };
  }

  state = {
    ...state,
    budgets: {
      ...state.budgets,
      decisions: Math.max(0, state.budgets.decisions - 1),
    },
    stateRevision: state.stateRevision + 1,
  };

  const action = decision.action;
  switch (action.type) {
    case "dispatch":
    case "dispatch_batch":
      // Handled by prepareDispatch / prepareBatch and applyDispatchResult in the loop so the
      // exec lock is not held across runner.runJob.
      throw new Error("dispatch must be prepared outside applyDecision");
    case "observe":
      return observeWorkspace(state, action.observe);
    case "refresh_base":
      return refreshRunBase(state, action.refreshBase);
    case "validate": {
      // A recovery proposal that names no stage means the one it is recovering;
      // a graph-authored action always names its own, so this never masks a
      // real plugin bug — only normal mode's own stopForUndeclaredStage does.
      const stageId = action.validate.stageId || (state.mode === "recovery" ? state.current.stageId : action.validate.stageId);
      const undeclared = stopForUndeclaredStage(state, stageId);
      if (undeclared) return undeclared;
      if (action.validate.rerun !== undefined) {
        // Re-running a check is the supervisor's (the graph dispatches its own checks): queued, run next.
        const refused = rerunRefusal(state, stageId, action.validate.rerun.requirementId, action.validate.rerun.operationId);
        if (refused !== undefined) return inadmissible(state, refused);
        const queued = queueRecheck(state, action.validate.rerun.requirementId, "supervisor", action.validate.rerun.operationId);
        return noteOutcome(
          queued,
          `recheck of ${action.validate.rerun.requirementId} queued: ${queued.pendingRecheck!.sourceOperationId} runs again on the current candidate, then stage ${queued.pendingRecheck!.stageId} is validated`,
        );
      }
      // A node no forward move reaches (§4.3): a plugin defect in normal mode, an in-turn rejection in recovery.
      const validated = await applyValidation(state, { ...action.validate, stageId }, deps);
      return "refusal" in validated ? inadmissible(state, validated.refusal) : validated.state;
    }
    case "reenter": {
      const stageId = action.reenter.stageId || (state.mode === "recovery" ? state.current.stageId : action.reenter.stageId);
      const undeclared = stopForUndeclaredStage(state, stageId);
      if (undeclared) return undeclared;
      // §5.2: out of an open side visit, only the supervisor, along the node's out-edges.
      const side = sideVisitOf(state);
      if (side !== undefined) {
        const refused = sideVisitRefusal(state, action);
        if (refused !== undefined) return inadmissible(state, refused);
      }
      const leaving = side !== undefined ? (settledSideVisit(state) !== undefined ? `routed to ${stageId}` : "left without receipt") : undefined;
      if (leaving !== undefined && pathIndex(state, stageId) < 0) {
        // Leaving to a node off the live path is a forward move from the tail: no correction (§5.2).
        const attempt = nextStageAttempt(state, stageId);
        const moved = moveTo(closeSideVisit(state, leaving), stageId, attempt, "reenter");
        if ("refusal" in moved) return inadmissible(state, moved.refusal);
        return {
          ...moved.state,
          current: { stageId, attempt },
          stageAttempts: { ...moved.state.stageAttempts, [stageId]: attempt },
        };
      }
      // §4.4: the graph reenters along a declared edge from the tail; the supervisor any live-path node.
      const offEdge = side !== undefined ? undefined : reentryRefusal(state, stageId);
      if (offEdge !== undefined) return inadmissible(state, offEdge);
      if (state.budgets.corrections <= 0) {
        return {
          ...state,
          status: "stopped",
          stopReason: "corrections budget exhausted",
          blocker: "reenter",
        };
      }
      let next = await invalidateFromStage(state);
      const { workspaceRevision: _wr, ...withoutRev } = next;
      void _wr;
      next = {
        ...withoutRev,
        budgets: {
          ...withoutRev.budgets,
          corrections: withoutRev.budgets.corrections - 1,
        },
        current: { stageId, attempt: nextStageAttempt(state, stageId) },
        stageAttempts: { ...withoutRev.stageAttempts, [stageId]: nextStageAttempt(state, stageId) },
        // Reentry means this stage's execution needs another attempt,
        // regardless of whether anything above actually invalidated — stage
        // selection must dispatch its work again rather than trust an
        // unchanged candidate's still-valid receipts.
        openAttempt: { ...withoutRev.openAttempt, [stageId]: true },
      };
      // The live path is truncated after the node's earlier visit, which a new one replaces (§4.4).
      next = bumpGeneration(next, "reenter");
      // Leaving a side visit to a live-path node is a reentry entered from the side visit (§5.2).
      if (side !== undefined && leaving !== undefined) return reenterPath(closeSideVisit(next, leaving), stageId, next.current.attempt, "reenter", side.seq);
      return reenterPath(next, stageId, next.current.attempt, "reenter");
    }
    case "enter": {
      // §5.2: the supervisor's, in recovery; a graph decision with `enter` is a plugin defect.
      const stageId = action.enter.stageId;
      const refused = enterRefusal(state, stageId);
      if (refused !== undefined) return inadmissible(state, refused);
      return enterNode(state, stageId, nextStageAttempt(state, stageId));
    }
    case "supervise": {
      if (!deps.supervisor) {
        return {
          ...state,
          status: "stopped",
          mode: "recovery",
          stopReason: action.supervise.reason,
          blocker: "no supervisor configured",
        };
      }
      return enterRecovery(
        state,
        "supervise",
        action.supervise.reason,
        citedEvidence(state, action.supervise.evidenceRefs),
        action.supervise.offers ?? [],
      );
    }
    case "return": {
      const outside = returnRefusal(state);
      if (outside !== undefined) return inadmissible(state, { ...outside, detail: action.return.summary });
      const {
        recoveryEpisodeId: _ep,
        recoveryTrigger: _tr,
        stopReason: _sr,
        blocker: _bl,
        stopEvidenceRefs: _se,
        stopClass: _sc,
        stopMark: _sm,
        ...rest
      } = state;
      void _sc;
      void _sm;
      void _ep;
      void _tr;
      void _sr;
      void _bl;
      void _se;
      return {
        ...rest,
        mode: "normal",
        status: "running",
      };
    }
    case "qualify_repair": {
      if (action.qualify.target === "environment") {
        const refused = qualifyRefusal(state, action.qualify, deps.repair !== undefined);
        if (refused !== undefined) return inadmissible(state, refused);
        return applyEnvironmentRepin(state, action.qualify, deps, signal);
      }
      if (!deps.repair) {
        return inadmissible(state, { precondition: "qualify_repair requires repair hooks", detail: "this controller has no repair hooks configured" });
      }
      // What the supervisor cited anywhere on the proposal reaches the independent reviewer.
      const cited = [...new Set([...(Array.isArray(action.qualify.evidenceRefs) ? action.qualify.evidenceRefs : []), ...(decision.evidence ?? [])])];
      return applyQualifyRepair(state, { ...action.qualify, target: action.qualify.target, ...(cited.length > 0 ? { evidenceRefs: cited } : {}) }, {
        ...(deps.supervisor !== undefined ? { supervisor: deps.supervisor } : {}),
        repair: deps.repair,
        validators: deps.validators,
        ...(signal !== undefined ? { signal } : {}),
        ...(deps.openCandidateHost !== undefined ? { openCandidateHost: deps.openCandidateHost } : {}),
      });
    }
    case "activate_repair": {
      if (!deps.repair) {
        return inadmissible(state, { precondition: "activate_repair requires repair hooks", detail: "this controller has no repair hooks configured" });
      }
      const activated = await applyActivateRepair(state, action.activate, {
        repair: deps.repair,
        validators: deps.validators,
        ...(deps.recreateHost !== undefined
          ? { recreateHost: deps.recreateHost }
          : {}),
      });
      // Swap validators in place for the remainder of this loop.
      if (activated.validators !== deps.validators) {
        const next = { ...activated.validators };
        for (const key of Object.keys(deps.validators)) {
          delete deps.validators[key];
        }
        Object.assign(deps.validators, next);
      }
      if (activated.host) {
        await deps.host.close().catch(() => undefined);
        deps.host = activated.host;
      }
      return activated.state;
    }
    case "stop": {
      // §4.6: a `complete` stop first carries the live path forward across
      // accepted nodes to a terminal one; it succeeds when the path ends at a
      // terminal node with every node on it accepted, and the tail's receipts
      // still describe the workspace. A carry that does not end in success
      // leaves the path as it was. The graph may not stop `complete` inside a side visit (§5.2).
      const insideSide = sideVisitRefusal(state, action);
      if (insideSide !== undefined) return inadmissible(state, insideSide);
      const badQuestion = questionRefusal(state, action);
      if (badQuestion !== undefined) return inadmissible(state, badQuestion);
      const carried = action.stop.reason === "complete" ? carryToTerminal(state) : state;
      const complete = action.stop.reason === "complete" && completionProblem(carried) === undefined;
      // What admitted the stop is what the report shows: recorded evidence and probes of this episode.
      const named = [...(Array.isArray(action.stop.evidenceRefs) ? action.stop.evidenceRefs : []), ...(decision.evidence ?? [])];
      const probed = new Set(state.probeLog?.episodeId === state.recoveryEpisodeId ? state.probeLog?.ids : []);
      const cited = [...new Set([...citedEvidence(state, named), ...named.filter((ref) => probed.has(ref))])];
      const drift = complete ? await deliveryDrift(carried) : undefined;
      if (drift !== undefined) {
        return {
          ...state,
          status: "stopped",
          stopReason: "delivery changed after acceptance",
          blocker: drift,
          ...(cited.length > 0 ? { stopEvidenceRefs: cited } : {}),
        };
      }
      // Every stop that is not a success says why and what is in the operator's way: a stop that
      // names no reason or blocker of its own records the decision's stated reason for both.
      const stated = (text: unknown): string | undefined => (typeof text === "string" && text.trim() !== "" ? text : undefined);
      const stopReason = complete ? action.stop.reason : stated(action.stop.reason) ?? stated(decision.reason) ?? "stopped";
      const statedBlocker = complete ? action.stop.blocker : stated(action.stop.blocker) ?? stated(decision.reason) ?? stopReason;
      // A long blocker is never cut silently: it is recorded whole as evidence, and the blocker keeps its first sentences and names it.
      const bounded = complete
        ? { state: carried, blocker: statedBlocker }
        : boundStopBlocker(state, stopReason, statedBlocker, action.stop.question !== undefined ? MAX_QUESTION_BLOCKER_CHARS : MAX_STOP_BLOCKER_CHARS);
      // §8.1: a stop that repeats the blocker the operator already answered is a loop: it asks nothing again and is a possible defect.
      const repeated = !complete ? repeatedAfterAnswer(bounded.state, stopReason, [bounded.blocker, ...(action.stop.question !== undefined ? [action.stop.question.text] : [])]) : undefined;
      // §19: a question (the supervisor's, or the graph's own) makes the stop wait for the operator's answer (final until answered).
      const asked = !complete && action.stop.question !== undefined && repeated === undefined
        ? recordQuestion(bounded.state, action.stop.question, bounded.blocker, deps.resumeCommand ?? `graphloom resume ${state.runId}`)
        : undefined;
      // A plugin-defined outcome of a success (`skipped`, say) is recorded opaquely, with the blocker as its result.
      const { outcome: _earlier, ...unlabeled } = bounded.state;
      const outcome = complete && typeof action.stop.outcome === "string" ? { label: action.stop.outcome, summary: String(action.stop.blocker ?? "").slice(0, MAX_OUTCOME_SUMMARY_CHARS), ...(action.stop.nothingToDeliver === true ? { nothingToDeliver: true as const } : {}), ...(isRunDelivery(action.stop.delivery) ? { delivery: { ...action.stop.delivery } } : {}) } : undefined;
      const looped = repeated === undefined ? bounded.blocker
        : `Possible defect, a loop: this stop repeats the blocker the operator already answered (question ${repeated.questionId}, answer ${repeated.answerRef}); it is not asked again. Triage it as a bug first (graphloom inspect ${state.runId}).\n${bounded.blocker}${action.stop.question !== undefined ? `\nQuestion not asked again: ${action.stop.question.text.slice(0, 400)}` : ""}`;
      const blocker = asked?.blocker ?? looped;
      const stopRefs = "ref" in bounded && bounded.ref !== undefined ? [...cited, bounded.ref] : cited;
      return {
        ...unlabeled,
        ...(outcome !== undefined ? { outcome } : {}),
        status: complete ? "succeeded" : "stopped",
        stopReason,
        blocker,
        ...(stopRefs.length > 0 ? { stopEvidenceRefs: stopRefs } : {}),
        // §8: the graph or supervisor classifies its own stop; unmarked, it is retryable.
        ...(complete
          ? {}
          : {
              stopClass: {
                by: state.mode === "recovery" ? ("supervisor" as const) : ("graph" as const),
                retryable: asked === undefined && repeated === undefined && action.stop.retryable !== false,
                reason: stopReason,
                ...(asked !== undefined ? { question: asked.question } : {}),
                ...(repeated !== undefined ? { loop: repeated } : {}),
                ...(asked === undefined && repeated === undefined && STOP_NEEDS.includes(action.stop.needs as never) ? { needs: action.stop.needs! } : {}),
              },
            }),
      };
    }
    default: {
      const unexpected = action as { type: string };
      return {
        ...state,
        status: "stopped",
        stopReason: `unsupported action in ${state.mode} mode: ${unexpected.type}`,
        blocker: unexpected.type,
      };
    }
  }
}

/** Why a supervisor's stop or question that cites a stale recheck verdict is refused, or undefined. */
function staleVerdictStop(state: DurableRunState, decision: GraphDecision, action: GraphAction): Inadmissible | undefined {
  if (action.type !== "stop" || action.stop.reason === "complete") return undefined;
  const named = [...(Array.isArray(action.stop.evidenceRefs) ? action.stop.evidenceRefs : []), ...(decision.evidence ?? [])];
  const text = [action.stop.blocker, action.stop.question?.text, decision.reason].filter((t): t is string => typeof t === "string").join("\n");
  const detail = staleVerdictRefusal(state, named, text);
  return detail !== undefined ? { precondition: "stale verdict", detail: `stop: ${detail}` } : undefined;
}

/** Why `validate` with `rerun` is not admitted: a supervisor action, for a requirement of the named stage whose check can run again. */
function rerunRefusal(state: DurableRunState, stageId: string, requirementId: string, operationId?: string): Inadmissible | undefined {
  if (state.mode !== "recovery") {
    return { precondition: "recheck rejected", detail: "validate with rerun is a supervisor action; a graph dispatches its own checks" };
  }
  const target = recheckTarget(state, requirementId, operationId);
  if (!("refusal" in target) && target.stageId !== stageId) {
    return { precondition: "recheck rejected", detail: `requirement ${requirementId} belongs to stage ${target.stageId}, not ${stageId}` };
  }
  const refused = recheckRefusal(state, requirementId, "supervisor", operationId);
  return refused !== undefined ? { precondition: "recheck rejected", detail: refused } : undefined;
}

/**
 * Validate a stage and apply what follows from it (the correction trial it
 * settles, the open attempt it closes, a settled side visit's episode), or
 * the refusal of a node no forward move reaches (§4.3).
 */
async function applyValidation(
  state: DurableRunState,
  spec: ValidateSpec,
  deps: LoopDeps,
): Promise<{ state: DurableRunState; result: Awaited<ReturnType<typeof admitValidation>> } | { refusal: Inadmissible }> {
  const { stageId } = spec;
  const result = await admitValidation(state, spec, deps.validators);
  if (result.refusal !== undefined) return { refusal: result.refusal };
  const settled = settleCorrectionTrial(result.state, stageId, {
    evaluated: result.evaluated,
    accepted: result.accepted,
  });
  const validated = clearOpenAttempt(settled, stageId);
  // §5.2: a validation that settles the open side visit hands the run to the supervisor.
  if (result.accepted && sideVisitOf(validated)?.stageId === stageId) {
    const before = new Set(state.receipts.map((r) => r.id));
    const minted = validated.receipts.filter((r) => r.stageId === stageId && r.valid && !before.has(r.id)).map((r) => r.id);
    const recorded = recordSettlement(validated, minted, result.requirements ?? []);
    return { state: openSettledEpisode(recorded) ?? recorded, result };
  }
  return { state: validated, result };
}

/**
 * After a recheck's job settled: validate its stage on what the run recorded
 * (when the job ran and the run goes on) and record the recheck. The job's
 * own settlement (evidence, budgets, recovery on a failure) is already applied.
 */
async function settleRecheck(
  state: DurableRunState,
  request: RecheckRequest,
  operationId: string,
  status: string,
  deps: LoopDeps,
): Promise<DurableRunState> {
  const evidenceRefs = state.evidence
    .filter((e) => {
      const payload = e.payload as { producer?: { operationId?: unknown } } | null | undefined;
      return payload !== null && typeof payload === "object" && payload.producer?.operationId === operationId;
    })
    .map((e) => e.ref);
  const record: RecheckRecord = {
    ...request,
    operationId,
    settledAt: new Date().toISOString(),
    job: status === "ok" ? "ok" : "failed",
    evidenceRefs,
  };
  if (status !== "ok" || state.status !== "running") return recordRecheck(state, record);
  let validated: Awaited<ReturnType<typeof applyValidation>>;
  try {
    validated = await applyValidation(state, { stageId: request.stageId }, deps);
  } catch (err) {
    if (err instanceof HostObservationError) {
      return recordRecheck(state, { ...record, validation: { accepted: false, reason: `the validators could not be asked: ${err.message}` } });
    }
    throw err;
  }
  if ("refusal" in validated) {
    return recordRecheck(state, { ...record, validation: { accepted: false, reason: describeInadmissible(validated.refusal) } });
  }
  const { result } = validated;
  return recordRecheck(validated.state, {
    ...record,
    validation: { accepted: result.accepted, reason: result.reason, ...(result.requirements !== undefined ? { requirements: result.requirements } : {}) },
  });
}

interface PendingJob {
  job: JobSpec;
  operationId: string;
  generation: number;
  isCorrection: boolean;
  /** Was a graph-authored (not supervisor) correction-eligible work dispatch at admission. */
  graphCorrectionTrial: boolean;
  /** Was a supervisor-authored work dispatch at admission. */
  supervisorWorkDispatch: boolean;
  /** The supervisor originated it without a `hostRepair` grant: the runner confines its writes to the run's scope. */
  confined: boolean;
  /** The supervisor originated it under the `hostRepair` grant: it runs unconfined and is recorded as a host change. */
  hostChange: boolean;
  source?: ExecutorSourceOverride;
  notBefore?: string;
  session?: ExecutorSession;
  /** Set when the job re-runs a requirement's check; its stage is validated once it settles. */
  recheck?: RecheckRequest;
}

/** A recheck's dispatch: the request it carries, and whether the job it runs again ran confined. */
interface RecheckDispatch {
  request: RecheckRequest;
  confined: boolean;
}

/**
 * A controller retry of a failed dispatch carries the original's correction
 * flags: it is the same attempt run again, not a new correction to charge.
 */
interface RetryFlags {
  attempt: number;
  limit: number;
  graphCorrectionTrial: boolean;
  supervisorWorkDispatch: boolean;
  /** Who dispatched the job the first time, kept across its retries. */
  origin?: EvidenceOriginBy;
  /** The dispatch reason, when the controller runs the job again for another cause than a declared-retryable failure. */
  reason?: string;
  /**
   * The operation id of the attempt this run belongs to, for a job that may
   * have its timed-out session continued: the continuations and retries
   * chained from one dispatch share its `timeoutContinuations` allowance.
   */
  timeoutChain?: string;
}

async function prepareDispatch(
  state: DurableRunState,
  decision: GraphDecision,
  _deps: LoopDeps,
  retry?: RetryFlags,
  recheck?: RecheckDispatch,
): Promise<{ state: DurableRunState; pending?: PendingJob }> {
  const priorPrivateState = state.privateState;
  // Recovery decisions must not overwrite graph-owned private bookkeeping.
  if (decision.privateState !== undefined && state.mode !== "recovery") {
    state = { ...state, privateState: decision.privateState };
  }
  state = {
    ...state,
    budgets: {
      ...state.budgets,
      decisions: Math.max(0, state.budgets.decisions - 1),
    },
    stateRevision: state.stateRevision + 1,
  };

  const rawJob = decision.action.type === "dispatch" ? decision.action.job : undefined;
  if (!rawJob) {
    throw new Error("prepareDispatch requires dispatch action");
  }

  const admitted = dispatchPreconditions(state, rawJob);
  if ("precondition" in admitted) return { state: inadmissible(state, admitted) };
  let job = admitted.job;
  const source = admitted.source;
  // A supervisor's agent job carries the graph's own words for its stage, verbatim, beside the supervisor's summary.
  if (state.mode === "recovery" && retry === undefined && recheck === undefined && job.kind === "agent" && job.purpose !== "diagnostic") {
    const reference = graphReference(state, job.stageId);
    if (reference !== undefined) job = { ...job, instruction: `${job.instruction}\n${reference}` };
  }

  // An executor that asked for a wait runs no earlier than that, and the wait spends the run's budget.
  const executorId = job.executor!.id;
  const retryAt = state.executorRetryAt?.[executorId];
  let notBefore: string | undefined;
  if (retryAt !== undefined) {
    const waitMs = Math.max(0, Date.parse(retryAt) - Date.now());
    const remaining = state.budgets.waitMs ?? 0;
    if (waitMs > remaining) {
      return {
        state: {
          ...state,
          status: "stopped",
          stopReason: "wait budget exhausted",
          blocker: `executor ${executorId} asks to wait ${Math.ceil(waitMs / 1000)}s; ${Math.floor(remaining / 1000)}s of the run's wait budget remain`,
        },
      };
    }
    const { [executorId]: _waited, ...otherRetries } = state.executorRetryAt!;
    void _waited;
    state = {
      ...state,
      budgets: { ...state.budgets, waitMs: remaining - waitMs },
      executorRetryAt: otherRetries,
    };
    if (waitMs > 0) notBefore = retryAt;
  }

  if (state.budgets.jobs < jobCost(state, job)) {
    return {
      state: {
        ...state,
        status: "stopped",
        stopReason: "budgets exhausted",
        blocker: "jobs",
      },
    };
  }
  if (job.kind === "agent" && state.budgets.agentInvocations <= 0) {
    return {
      state: {
        ...state,
        status: "stopped",
        stopReason: "budgets exhausted",
        blocker: budgetExhaustionBlocker(state, job.stageId, job.purpose),
      },
    };
  }
  // §4.7: a normal-mode agent dispatch must not spend into the reserve
  // children.ts's own reserveModelCall floor protects (recovery, including a
  // metered supervisor decide() call, may spend down to zero) — refused here,
  // before any pendingDispatch exists, so a denied reservation never reaches
  // applyDispatchResult's fallback charge (which cannot tell "the floor
  // refused this" from "the executor failed before ever trying," and would
  // otherwise spend one of the reserved invocations on a dispatch children.ts
  // never actually let happen).
  if (job.kind === "agent" && state.mode === "normal" && state.budgets.agentInvocations <= (state.budgets.recoveryReserve ?? 0)) {
    return {
      state: enterRecovery(
        state,
        "recovery_budget_reached",
        `agentInvocations (${state.budgets.agentInvocations}) has reached the recovery reserve (${state.budgets.recoveryReserve ?? 0}); normal-mode dispatch stops here so recovery still has budget to act`,
      ),
    };
  }

  // A correction is a work dispatch while its stage's own target requirement
  // is still unresolved — a fact about current requirement state, not about
  // whether a validate call has run: a plugin that recognizes a known defect
  // itself and redispatches without ever asking the controller to validate
  // it is still correcting. The graph's own first-ever attempt at a stage is
  // not a correction (nothing has been tried yet to redo); a supervisor's
  // work dispatch has no such exemption — recovery-mode work is exceptional
  // repair by construction, charged even as the stage's very first attempt
  // (e.g. recovering from a launch failure the graph never got to attempt
  // normal work for).
  const correctionStage = job.purpose === "work" ? state.definition.stages.find((s) => s.id === job.stageId) : undefined;
  const isCorrection =
    retry === undefined &&
    correctionStage !== undefined &&
    !stageRequirementsMet(state, job.stageId, correctionStage.requirementIds) &&
    (state.mode === "recovery" || state.workDispatched?.[job.stageId] === true);
  if (isCorrection && state.budgets.corrections <= 0) {
    return {
      state: {
        ...state,
        status: "stopped",
        stopReason: "corrections budget exhausted",
        blocker: "dispatch correction",
      },
    };
  }
  const graphCorrection = retry?.graphCorrectionTrial ?? (isCorrection && state.mode === "normal");
  const handoff = graphCorrection && retry === undefined ? state.handoff?.[job.stageId] : undefined;
  if (handoff !== undefined) {
    const observed = freshEvidence(state).filter((e) => e.kind === "file" || e.kind === "workspace").map((e) => e.ref);
    // The graph's bookkeeping for a dispatch that never happened is not kept.
    const { privateState: _proposed, ...refused } = state;
    void _proposed;
    const restored = priorPrivateState !== undefined ? { ...refused, privateState: priorPrivateState } : refused;
    return { state: enterRecovery(restored, "correction_limit", handoff.reason, observed.slice(-10)) };
  }
  const supervisorWorkDispatch = retry?.supervisorWorkDispatch ?? (job.purpose === "work" && state.mode === "recovery");
  // Recovery is the supervisor's, so every job dispatched in it is the supervisor's, whatever its purpose.
  // A recheck runs the graph's (or an earlier supervisor's) own job again, confined as that job ran.
  const supervisorOriginated = recheck !== undefined ? recheck.confined : state.mode === "recovery";
  const hostGranted = state.intake.grants.hostRepair === true;
  const hostChange = recheck === undefined && supervisorOriginated && hostGranted;

  const shapeProblem = jobShapeRefusal(job);
  if (shapeProblem !== undefined) return { state: inadmissible(state, shapeProblem) };

  const operationId = `op-${state.stateRevision}-${randomUUID().slice(0, 8)}`;
  const session = sessionForDispatch(state, job, operationId);
  // A job for a node on the live path is supporting work; one for a node ahead moves the run forward (§4.3).
  const moved = moveTo(state, job.stageId, state.current.attempt, "dispatch");
  if ("refusal" in moved) return { state: inadmissible(state, moved.refusal) };
  const next: DurableRunState = {
    ...moved.state,
    outstanding: [
      ...state.outstanding,
      { operationId, kind: "dispatch", stageId: job.stageId },
    ],
    pendingDispatch: {
      operationId,
      generation: state.generation,
      stageId: job.stageId,
      job,
      status: "waiting",
      origin: admissionOrigin(state, retry, recheck),
      ...(job.executor !== undefined ? { executor: job.executor } : {}),
      ...(notBefore !== undefined ? { notBefore } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(retry !== undefined ? { retry: { ...retry } } : {}),
      ...(recheck !== undefined ? { recheck: { ...recheck.request, confined: recheck.confined } } : {}),
    },
    current: { stageId: job.stageId, attempt: state.current.attempt },
    stageAttempts: { ...state.stageAttempts, [job.stageId]: Math.max(state.stageAttempts?.[job.stageId] ?? 0, state.current.attempt) },
    ...(job.purpose === "work" ? { workDispatched: { ...state.workDispatched, [job.stageId]: true as const } } : {}),
    ...(hostChange
      ? {
          hostChanges: [
            ...(state.hostChanges ?? []),
            {
              operationId,
              stageId: job.stageId,
              ...(job.executor !== undefined ? { executorId: job.executor.id } : {}),
              at: new Date().toISOString(),
              reason: "supervisor-originated job ran outside the run's scope under the hostRepair grant",
            },
          ].slice(-MAX_HOST_CHANGE_RECORDS),
        }
      : {}),
  };

  return {
    state: next,
    pending: {
      job,
      operationId,
      generation: state.generation,
      isCorrection,
      graphCorrectionTrial: graphCorrection,
      supervisorWorkDispatch,
      confined: recheck !== undefined ? recheck.confined : supervisorOriginated && !hostGranted,
      hostChange,
      ...(source !== undefined ? { source } : {}),
      ...(notBefore !== undefined ? { notBefore } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(recheck !== undefined ? { recheck: recheck.request } : {}),
    },
  };
}

/** An admitted batch on its way to the runner: the jobs in index order, and how many run at once. */
interface PendingBatchRun {
  decisionId: string;
  limit: number;
  notBefore?: string;
  entries: PendingJob[];
}

/**
 * Admit a `dispatch_batch` whole or not at all: every job's preconditions, then
 * the jobs and agent-invocation budgets for all of them together, so a batch that
 * does not fit stops the run with the blocker a single dispatch gets. Each job is
 * its own operation, `<decision id>#<index>`; nothing is charged until it settles.
 */
function prepareBatch(state: DurableRunState, decision: GraphDecision, deps: LoopDeps): { state: DurableRunState; batch?: PendingBatchRun } {
  const priorPrivateState = state.privateState;
  if (decision.privateState !== undefined && state.mode !== "recovery") {
    state = { ...state, privateState: decision.privateState };
  }
  state = {
    ...state,
    budgets: { ...state.budgets, decisions: Math.max(0, state.budgets.decisions - 1) },
    stateRevision: state.stateRevision + 1,
  };
  const action = decision.action;
  if (action.type !== "dispatch_batch") throw new Error("prepareBatch requires a dispatch_batch action");
  if (state.mode === "recovery") {
    return { state: inadmissible(state, { precondition: "recovery dispatch rejected", detail: "a recovery episode dispatches one job at a time, not a batch" }) };
  }
  const problem = batchProblem(action.jobs, action.limit);
  if (problem !== undefined) return { state: inadmissible(state, { precondition: "batch rejected", detail: problem }) };

  const jobs: JobSpec[] = [];
  const sources: (ExecutorSourceOverride | undefined)[] = [];
  for (const raw of action.jobs) {
    const admitted = dispatchPreconditions(state, raw);
    if ("precondition" in admitted) return { state: inadmissible(state, admitted) };
    const shape = jobShapeRefusal(admitted.job);
    if (shape !== undefined) return { state: inadmissible(state, shape) };
    jobs.push(admitted.job);
    sources.push(admitted.source);
  }
  const stageId = jobs[0]!.stageId;

  // The whole batch has to fit, before anything is charged for waiting.
  const cost = jobs.reduce((n, j) => n + jobCost(state, j), 0);
  if (state.budgets.jobs < cost) {
    return { state: { ...state, status: "stopped", stopReason: "budgets exhausted", blocker: "jobs" } };
  }
  const agents = jobs.filter((j) => j.kind === "agent").length;
  if (agents > 0 && state.budgets.agentInvocations < agents) {
    return {
      state: { ...state, status: "stopped", stopReason: "budgets exhausted", blocker: budgetExhaustionBlocker(state, stageId, "diagnostic") },
    };
  }
  if (agents > 0 && state.budgets.agentInvocations - agents < (state.budgets.recoveryReserve ?? 0)) {
    return {
      state: enterRecovery(
        state,
        "recovery_budget_reached",
        `agentInvocations (${state.budgets.agentInvocations}) cannot cover ${agents} jobs and stay at the recovery reserve (${state.budgets.recoveryReserve ?? 0}); normal-mode dispatch stops here so recovery still has budget to act`,
      ),
    };
  }

  // Executors that asked for a wait: the batch starts after the latest, and the wait is charged once.
  let notBefore: string | undefined;
  const retryAts = jobs.flatMap((j) => {
    const at = state.executorRetryAt?.[j.executor!.id];
    return at !== undefined ? [{ id: j.executor!.id, at }] : [];
  });
  if (retryAts.length > 0) {
    const latest = retryAts.map((r) => r.at).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1)!;
    const waitMs = Math.max(0, Date.parse(latest) - Date.now());
    const remaining = state.budgets.waitMs ?? 0;
    if (waitMs > remaining) {
      return {
        state: {
          ...state,
          status: "stopped",
          stopReason: "wait budget exhausted",
          blocker: `executor ${retryAts[0]!.id} asks to wait ${Math.ceil(waitMs / 1000)}s; ${Math.floor(remaining / 1000)}s of the run's wait budget remain`,
        },
      };
    }
    const retryLeft = { ...state.executorRetryAt };
    for (const r of retryAts) delete retryLeft[r.id];
    state = { ...state, budgets: { ...state.budgets, waitMs: remaining - waitMs }, executorRetryAt: retryLeft };
    if (waitMs > 0) notBefore = latest;
  }

  const decisionId = `op-${state.stateRevision}-${randomUUID().slice(0, 8)}`;
  const moved = moveTo(state, stageId, state.current.attempt, "dispatch");
  if ("refusal" in moved) return { state: inadmissible(state, moved.refusal) };
  const cap = Math.max(1, Math.floor(deps.runner.maxConcurrentJobs ?? 1));
  const limit = Math.min(action.limit ?? jobs.length, cap, jobs.length);
  const entries: PendingJob[] = [];
  const records: PendingBatchEntry[] = [];
  for (const [index, job] of jobs.entries()) {
    const operationId = `${decisionId}#${index}`;
    const session = sessionForDispatch(state, job, operationId);
    const source = sources[index];
    entries.push({
      job,
      operationId,
      generation: state.generation,
      isCorrection: false,
      graphCorrectionTrial: false,
      supervisorWorkDispatch: false,
      confined: false,
      hostChange: false,
      ...(source !== undefined ? { source } : {}),
      ...(notBefore !== undefined ? { notBefore } : {}),
      ...(session !== undefined ? { session } : {}),
    });
    records.push({
      index,
      operationId,
      generation: state.generation,
      stageId,
      job,
      status: "waiting",
      ...(job.executor !== undefined ? { executor: job.executor } : {}),
      ...(notBefore !== undefined ? { notBefore } : {}),
      ...(session !== undefined ? { session } : {}),
    });
  }
  void priorPrivateState;
  return {
    state: {
      ...moved.state,
      outstanding: [...state.outstanding, ...records.map((r) => ({ operationId: r.operationId, kind: "dispatch" as const, stageId }))],
      pendingBatch: { decisionId, stageId, limit, size: jobs.length, entries: records },
      current: { stageId, attempt: state.current.attempt },
      stageAttempts: { ...state.stageAttempts, [stageId]: Math.max(state.stageAttempts?.[stageId] ?? 0, state.current.attempt) },
    },
    batch: { decisionId, limit, ...(notBefore !== undefined ? { notBefore } : {}), entries },
  };
}

/**
 * Run an admitted batch: at most `limit` jobs at once, each settled into the run
 * exactly as a single dispatch is, but in job index order whatever order the jobs
 * finish in. A job that finishes early waits in memory for every earlier index, so
 * the receipts and evidence are the same on every run. A settlement that leaves the
 * run anywhere but plainly running (a stop, a recovery episode, a retry or a session
 * continuation queued for the job) ends the batch: the jobs after it are dropped
 * unsettled and the graph dispatches what is still owed once the run is back.
 */
async function runBatch(
  initial: DurableRunState,
  batch: PendingBatchRun,
  deps: LoopDeps,
  owner: RunOwnerClaim | undefined,
): Promise<{ state: DurableRunState; owner: RunOwnerClaim | undefined }> {
  const { entries } = batch;
  const outcomes = new Map<number, JobOutcome>();
  const abort = new AbortController();
  const stopWatch = watchForStop(initial.stateDir, deps, abort);
  let state = initial;
  let halted = false;
  let failure: unknown;
  let next = 0;
  let settling = 0;
  let settlement: Promise<void> = Promise.resolve();

  const settleReady = (): Promise<void> => {
    settlement = settlement.then(async () => {
      while (!halted && settling < entries.length && outcomes.has(settling)) {
        const index = settling;
        settling += 1;
        const outcome = outcomes.get(index)!;
        outcomes.delete(index);
        const settled = await settleBatchEntry(state, entries[index]!, outcome, deps, owner);
        state = settled.state;
        owner = settled.owner;
        if (settled.halt) {
          halted = true;
          abort.abort();
        }
      }
    });
    return settlement;
  };

  const worker = async (): Promise<void> => {
    while (!halted && !abort.signal.aborted && failure === undefined) {
      const index = next;
      if (index >= entries.length) return;
      next += 1;
      try {
        // The wait for an executor's retry time is the batch's, taken once before the first job starts.
        const { notBefore: _waited, ...entry } = entries[index]!;
        void _waited;
        outcomes.set(index, await executePendingJob(state, entry, deps, abort.signal));
        await settleReady();
      } catch (err) {
        failure ??= err;
        abort.abort();
      }
    }
  };

  try {
    if (batch.notBefore !== undefined) {
      const resumeClock = deps.activeClock?.pause();
      try {
        await sleepUntil(batch.notBefore, abort.signal);
      } finally {
        resumeClock?.();
      }
    }
    await Promise.all(Array.from({ length: Math.min(batch.limit, entries.length) }, () => worker()));
    await settlement;
  } finally {
    stopWatch();
  }
  if (failure !== undefined) throw failure;
  // Jobs cut short by a stop or a halt are left as they are: the run's state says which settled.
  return { state: await finishBatch(state, deps), owner };
}

/** The batch is over (settled in full, halted, or stopped): drop what never settled when the run goes on, and save. */
async function finishBatch(state: DurableRunState, deps: LoopDeps): Promise<DurableRunState> {
  return withRunLock(state.stateDir, async () => {
    const current = await reloadRunState(state);
    const batch = current.pendingBatch;
    if (batch === undefined) return current;
    // A run that stopped keeps its batch as the stop found it: a resume reconciles it, and refunds a wait it never served.
    if (current.status !== "running") return current;
    if (await stopRequested(deps)) {
      const stopped: DurableRunState = { ...current, status: "stopped", ...stopCause(deps), stateRevision: current.stateRevision + 1 };
      await saveRunState(stopped);
      syncRevision(deps, stopped);
      return stopped;
    }
    const ids = new Set(batch.entries.map((e) => e.operationId));
    const { pendingBatch: _b, ...rest } = current;
    void _b;
    const dropped: DurableRunState = {
      ...rest,
      outstanding: current.outstanding.filter((o) => !ids.has(o.operationId)),
      stateRevision: current.stateRevision + 1,
    };
    await saveRunState(dropped);
    syncRevision(deps, dropped);
    return dropped;
  });
}

/**
 * Record one batch job's outcome under the run lock, as a single dispatch's is:
 * the entry leaves the batch and becomes the run's one settling dispatch, so the
 * receipt path is the same for both. `halt` is set when the run is not plainly
 * running afterwards.
 */
async function settleBatchEntry(
  initial: DurableRunState,
  pending: PendingJob,
  outcome: JobOutcome,
  deps: LoopDeps,
  ownerIn: RunOwnerClaim | undefined,
): Promise<{ state: DurableRunState; owner: RunOwnerClaim | undefined; halt: boolean }> {
  let owner = ownerIn;
  const { job, operationId, generation } = pending;
  const state = await withRunLock(initial.stateDir, async () => {
    // Booked whatever becomes of the result, as a single dispatch's is.
    let state = bookJobUsage(chargeActiveTime(await reloadRunState(initial), deps), job, outcome.result.usage);
    syncRevision(deps, state);
    const stopped = async (): Promise<DurableRunState> => {
      if (state.status === "running") state = { ...state, status: "stopped", ...stopCause(deps) };
      await saveRunState(state);
      return state;
    };
    if ((await stopRequested(deps)) || state.status !== "running") return stopped();
    const renewed = await tryRenewOwner(state.stateDir, owner, deps.host.childPid);
    if (!renewed) {
      if (state.status === "running") {
        state = { ...state, status: "stopped", stopReason: "operator stop", blocker: "run owner lease cleared" };
        await saveRunState(state);
      }
      return state;
    }
    owner = renewed;
    if (state.generation !== generation) {
      state = { ...state, status: "stopped", stopReason: "stale job result identity", blocker: `generation ${generation} != ${state.generation}` };
      await saveRunState(state);
      return state;
    }
    const batch = state.pendingBatch;
    const entry = batch?.entries.find((e) => e.operationId === operationId);
    if (batch === undefined || entry === undefined) return state;
    // The entry becomes the settling dispatch, atomically with leaving the batch.
    const { pendingBatch: _b, ...rest } = state;
    void _b;
    const remaining = batch.entries.filter((e) => e.operationId !== operationId);
    const { index: _i, ...record } = entry;
    void _i;
    const settling: DurableRunState = {
      ...rest,
      ...(remaining.length > 0 ? { pendingBatch: { ...batch, entries: remaining } } : {}),
      pendingDispatch: { ...record, status: "pending" },
    };
    state = applyDispatchResult(withCandidateDigest(settling, outcome.afterDigest), {
      job,
      operationId,
      generation,
      isCorrection: false,
      graphCorrectionTrial: false,
      supervisorWorkDispatch: false,
      result: outcome.outOfScope.length > 0 ? scopeViolation(outcome.result, job, outcome.outOfScope) : outcome.result,
      canRecover: deps.supervisor !== undefined,
      candidateDigest: outcome.checkedDigest ?? outcome.afterDigest,
      worktreeChanged: outcome.worktreeChanged,
      confined: false,
      hostChange: false,
      deferPacing: remaining.length > 0,
      endedAt: outcome.endedAt,
    });
    syncRevision(deps, state);
    if ((await stopRequested(deps)) && state.status === "running") {
      state = { ...state, status: "stopped", ...stopCause(deps) };
    }
    await saveRunState(state);
    return state;
  });
  const plain =
    state.status === "running" &&
    state.mode === "normal" &&
    state.pendingDispatch === undefined &&
    state.executorRetry === undefined &&
    state.quotaHold === undefined &&
    state.reconciliationRequired === undefined;
  return { state, owner, halt: !plain };
}

/**
 * Dispatch preconditions decided by state alone: the executor pin resolves,
 * the stage is declared (and current, in recovery), the contract and
 * continuation are admissible. Budgets are checked after, as blocking.
 */
function dispatchPreconditions(
  state: DurableRunState,
  rawJob: JobSpec,
): { job: JobSpec; source?: ExecutorSourceOverride } | Inadmissible {
  let job: JobSpec;
  let source: ExecutorSourceOverride | undefined;
  try {
    job = pinJobExecutor(rawJob);
    const resolved = resolveExecutorPin(state, job.executor!);
    if ("error" in resolved) throw new Error(resolved.error);
    job = { ...job, executor: resolved.pin };
    source = resolved.source;
  } catch (err) {
    return { precondition: "executor pin rejected", detail: err instanceof Error ? err.message : String(err) };
  }
  const undeclared = undeclaredStage(state, job.stageId) ?? forwardRefusal(state, job.stageId);
  if (undeclared !== undefined) return undeclared;
  const contractProblem = contractAdmissionRefusal(state, job);
  if (contractProblem !== undefined) return { precondition: "contract rejected", detail: contractProblem };
  if (state.mode === "recovery") {
    const refused = recoveryDispatchRefusal(state, job);
    if (refused !== undefined) return { precondition: "recovery dispatch rejected", detail: refused };
  }
  const discontinued = continuationRefusal(state, job);
  if (discontinued !== undefined) return { precondition: "continuation rejected", detail: discontinued };
  return { job, ...(source !== undefined ? { source } : {}) };
}

/** Write scope and checkout shape: mutable work declares non-empty paths; read-only must not. */
function jobShapeRefusal(job: JobSpec): Inadmissible | undefined {
  if (job.readOnly === true) {
    if (job.writeScope !== undefined && job.writeScope.length > 0) {
      return { precondition: "scope rejected", detail: "readOnly jobs must not declare writeScope" };
    }
  } else if (job.purpose === "work") {
    if (!job.writeScope || job.writeScope.length === 0) {
      return { precondition: "scope rejected", detail: "work jobs require a non-empty writeScope" };
    }
  }
  const scopeProblem = job.writeScope !== undefined && job.writeScope.length > 0 ? writeScopeProblem(job.writeScope) : undefined;
  if (scopeProblem !== undefined) return { precondition: "scope rejected", detail: scopeProblem };
  const checkoutProblem = job.checkout !== undefined ? checkoutRefusal(job) : undefined;
  if (checkoutProblem !== undefined) return { precondition: "checkout rejected", detail: checkoutProblem };
  return undefined;
}

/**
 * The controller's pre-admission check for a supervisor proposal: the first
 * precondition that fails, with its current value, or undefined. Pure; the
 * supervisor's tools run it within the turn, and the controller runs it again
 * on whatever decide() returns. Budgets are not preconditions: running out
 * stays blocking at admission.
 */
export function supervisorAdmissionRefusal(
  state: DurableRunState,
  decision: GraphDecision,
  deps: Pick<LoopDeps, "repair">,
  triggerCode: string,
  /** The probes that ran this episode; given only for a supervisor that must ground its claims. */
  probeIds?: ReadonlySet<string>,
  /** The investigation steps (`inv-<n>`) the episode observed, citable with the probes. */
  stepIds?: ReadonlySet<string>,
): Inadmissible | undefined {
  const repeated = repeatRefusal(state, triggerCode, decision);
  if (repeated !== undefined) return repeated;
  const ungrounded = probeIds !== undefined ? groundingRefusal(state, decision, probeIds, stepIds) : undefined;
  if (ungrounded !== undefined) return ungrounded;
  const action = decision.action;
  const hasRepair = deps.repair !== undefined;
  switch (action.type) {
    case "dispatch": {
      const admitted = dispatchPreconditions(state, action.job);
      if ("precondition" in admitted) return admitted;
      const composed = composedCheckRefusal(state, admitted.job);
      if (composed !== undefined) return { precondition: "graph check recomposed", detail: composed };
      return jobShapeRefusal(admitted.job);
    }
    case "observe": {
      const escaping = (action.observe.paths ?? []).find((p) => path.isAbsolute(p) || p.split(/[/\\]/).includes(".."));
      return escaping === undefined
        ? undefined
        : { precondition: "observe rejected", detail: `observe paths are relative to the run worktree; ${escaping} is not` };
    }
    case "validate": {
      const stageId = action.validate.stageId || state.current.stageId;
      return (
        undeclaredStage(state, stageId) ??
        forwardRefusal(state, stageId) ??
        (action.validate.rerun !== undefined ? rerunRefusal(state, stageId, action.validate.rerun.requirementId, action.validate.rerun.operationId) : undefined)
      );
    }
    case "reenter": {
      const stageId = action.reenter.stageId || state.current.stageId;
      const undeclared = undeclaredStage(state, stageId);
      if (undeclared !== undefined) return undeclared;
      // Out of an open side visit: along the node's out-edges only (§5.2).
      return sideVisitOf(state) !== undefined ? sideVisitRefusal(state, action) : reentryRefusal(state, stageId);
    }
    case "enter":
      return enterRefusal(state, action.enter.stageId);
    case "return":
      return returnRefusal(state);
    case "qualify_repair":
      return qualifyRefusal(state, action.qualify, hasRepair);
    case "activate_repair":
      return activateRefusal(state, action.activate, hasRepair);
    case "stop":
      return requiredEntryRefusal(state) ?? questionRefusal(state, action) ?? staleVerdictStop(state, decision, action);
    default:
      return { precondition: "unsupported action", detail: `${action.type} is not a supervisor action in ${state.mode} mode` };
  }
}

const execFileAsync = promisify(execFile);

/**
 * Where a supervisor-originated job may write: the run's worktree (and the git
 * administrative directory of that worktree, so git works in it) and the
 * run's scratch directory. Everything else stays read-only for it.
 */
async function jobConfinement(state: DurableRunState): Promise<JobConfinement> {
  const writablePaths = [state.worktreePath];
  const dirs = await worktreeGitDirs(state.intake.repoPath, state.worktreePath);
  if (dirs !== undefined) writablePaths.push(dirs.admin);
  return { scratchDir: scratchDirOf(state), writablePaths, repository: state.intake.repoPath, ...(dirs !== undefined ? { readPaths: [dirs.common] } : {}) };
}

/**
 * The administrative directory of the run's linked worktree, derived from the
 * source repository and the worktree path the controller chose, never from the
 * worktree's own `.git` file, which a job can rewrite to point anywhere. It
 * must be `<commonDir>/worktrees/<name>` and name this worktree back.
 */
async function worktreeGitDirs(repoPath: string, worktreePath: string): Promise<{ admin: string; common: string } | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--git-common-dir"], { cwd: repoPath });
    const common = await realpath(path.resolve(repoPath, stdout.trim()));
    const admin = path.join(common, "worktrees", path.basename(worktreePath));
    const owner = (await readFile(path.join(admin, "gitdir"), "utf8")).trim();
    return (await realpath(owner)) === (await realpath(path.join(worktreePath, ".git"))) ? { admin, common } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A supervisor dispatch whose effect would leave the run's scope is
 * inadmissible in-turn unless the operator granted `hostRepair`: the runner
 * says whether it can confine the job and the executor whether its input names
 * a change outside the scope, so the controller reads no executor field. Even
 * without this check the runner confines the job when it runs.
 */
export async function hostScopeRefusal(
  state: DurableRunState,
  decision: GraphDecision,
  runner: Runner,
): Promise<Inadmissible | undefined> {
  if (state.mode !== "recovery" || state.intake.grants.hostRepair === true) return undefined;
  if (decision.action.type !== "dispatch" || runner.checkJob === undefined) return undefined;
  const admitted = dispatchPreconditions(state, decision.action.job);
  if ("precondition" in admitted) return undefined;
  let refused: string | undefined;
  try {
    refused = await runner.checkJob(admitted.job, {
      confinement: await jobConfinement(state),
      ...(admitted.source !== undefined ? { executorSource: admitted.source } : {}),
    });
  } catch {
    return undefined;
  }
  if (refused === undefined) return undefined;
  return {
    precondition: "host change needs the operator",
    detail: `${refused}; the job was not run. Jobs you originate may change only the run's worktree and run-scoped directories. Report this as a blocker with evidence (stop with retryable false) instead of repairing the host: the operator may grant hostRepair.`,
  };
}

/** Most characters of a declared input shape a refusal repeats. */
const MAX_REFUSAL_SHAPE_CHARS = 2_000;

/**
 * A supervisor dispatch whose pinned executor would refuse it (its input
 * fails the executor's own schema, say) is inadmissible in-turn, instead of
 * being admitted and failing inside the executor as executor_failed. The
 * runner asks the executor, so the controller learns no executor field
 * names; a runner that cannot tell admits the job as before, and the
 * executor still checks its input when the job runs.
 */
export async function executorInputRefusal(
  state: DurableRunState,
  decision: GraphDecision,
  runner: Runner,
): Promise<Inadmissible | undefined> {
  if (decision.action.type !== "dispatch" || runner.checkJob === undefined) return undefined;
  const admitted = dispatchPreconditions(state, decision.action.job);
  if ("precondition" in admitted) return undefined;
  let refused: string | undefined;
  try {
    refused = await runner.checkJob(admitted.job, admitted.source !== undefined ? { executorSource: admitted.source } : {});
  } catch {
    return undefined;
  }
  if (refused === undefined) return undefined;
  // The executor's own reason (first failing path and rule), then the shape it
  // declared at intake, passed through as data: the controller reads no field of it.
  const shape = catalogEntry(state, admitted.job.executor!.id)?.inputShape;
  return {
    precondition: "executor input rejected",
    detail: `${refused}; the job was not run: compose its input as ${admitted.job.executor!.id} requires${
      shape !== undefined ? `. Declared input shape: ${describeInputShape(shape, MAX_REFUSAL_SHAPE_CHARS)}` : ""
    }`,
  };
}

/**
 * The supervisor may retry the current stage's work or pick another admitted
 * executor for it, but cannot add steps or run code the run did not pin.
 */
function recoveryDispatchRefusal(state: DurableRunState, job: JobSpec): string | undefined {
  if (state.environmentBlock !== undefined) {
    return `jobs are blocked until a qualified repair updates the environment declaration: ${state.environmentBlock.reason}`;
  }
  if (job.stageId !== state.current.stageId) {
    return `recovery may only dispatch work for the current stage ${state.current.stageId}, not ${job.stageId}`;
  }
  const pins = [job.executor!, ...(job.tools ?? []).map((t) => t.executor)];
  for (const pin of pins) {
    if (!alwaysAvailableExecutor(pin.id) && catalogEntry(state, pin.id) === undefined) {
      return state.executorCatalog === undefined
        ? `executor ${pin.id} cannot be used in recovery: the runner did not describe its executors, so none were pinned`
        : `executor ${pin.id} is not pinned for this run`;
    }
  }
  return undefined;
}

/** Only read-only command jobs run in a disposable checkout; agents and tools stay in the worktree. */
function checkoutRefusal(job: JobSpec): string | undefined {
  if (job.kind !== "command" || job.readOnly !== true || job.tools !== undefined || job.continueFrom !== undefined) {
    return "only read-only command jobs without tools or continuations may run in a checkout";
  }
  return checkoutSpecRefusal(job.checkout);
}

/** A job that changed paths it was not allowed to write fails, whatever it reported; the changes stay for recovery to handle. */
function scopeViolation(
  result: Awaited<ReturnType<Runner["runJob"]>>,
  job: JobSpec,
  paths: string[],
): Awaited<ReturnType<Runner["runJob"]>> {
  const shown = paths.slice(0, 10).join(", ") + (paths.length > 10 ? ` (+${paths.length - 10} more)` : "");
  const violation = job.readOnly === true ? `read-only job modified or removed ${shown}` : `changed paths outside the job's write scope: ${shown}`;
  const reported = result.status === "ok" ? "" : `; the executor also reported ${result.status}: ${result.summary}`;
  // The controller found this failure, not the executor: whatever the
  // executor declared retryable, rerunning the job unchanged would repeat it.
  // A usage limit the agent hit after the violation is not what stopped the job either: scope recovery comes first.
  // Nor is a timeout: a session that wrote out of scope is not continued.
  // Nor is the executor's word that its try changed nothing: it changed paths it may not.
  const { retryLimit: _declared, resetAt: _reset, effects: _effects, ...kept } = result;
  void _declared;
  void _reset;
  void _effects;
  const { failureKind, ...rest } = kept;
  const failure = failureKind === "quota" || failureKind === "timeout" ? {} : failureKind !== undefined ? { failureKind } : {};
  return { ...rest, ...failure, status: "failed", summary: boundText(`${violation}${reported}`) };
}

function applyDispatchResult(
  state: DurableRunState,
  args: {
    job: JobSpec;
    operationId: string;
    generation: number;
    isCorrection: boolean;
    graphCorrectionTrial: boolean;
    supervisorWorkDispatch: boolean;
    result: Awaited<ReturnType<Runner["runJob"]>>;
    /** A supervisor can take over; failures enter recovery instead of stopping. */
    canRecover: boolean;
    /** The workspace change the job ran against, stamped on its evidence. */
    candidateDigest?: string | undefined;
    /** Whether the job changed the worktree; undefined when it could not be observed. */
    worktreeChanged?: boolean | undefined;
    /** Whether the job ran confined to the run's scope, and whether it ran outside it as a host change; a recheck runs it again the same way. */
    confined?: boolean;
    hostChange?: boolean;
    /** Not the last job of a batch: its pacing is judged when the last settles. */
    deferPacing?: boolean;
    /** When the job's run ended; its agent session's `settledAt` (now when absent). */
    endedAt?: string;
  },
): DurableRunState {
  const { job, operationId, generation, isCorrection, result, candidateDigest } = args;
  let next = state;
  // Who dispatched the job, read before settling can change the run's mode (a failure enters recovery).
  const origin = dispatchOrigin(state, job);
  /** A read-only command job, settled either way, is kept for a recheck to run again (recheck.ts). */
  const keepCheckJob = (s: DurableRunState, evidenceBefore: number): DurableRunState =>
    args.hostChange === true
      ? s
      : recordCheckJob(s, {
          job,
          operationId,
          confined: args.confined === true,
          candidateDigest,
          evidenceRefs: s.evidence.slice(evidenceBefore).map((e) => e.ref),
        });

  if (
    result.runId !== state.runId ||
    result.operationId !== operationId ||
    result.generation !== generation
  ) {
    const { pendingDispatch, ...rest } = next;
    return {
      ...rest,
      ...(pendingDispatch
        ? { pendingDispatch: { ...pendingDispatch, status: "failed" as const } }
        : {}),
      status: "stopped",
      stopReason: "stale job result identity",
      blocker: `${result.runId}/${result.operationId}/g${result.generation}`,
    };
  }

  // Jobs that reserved their actual model requests were charged per request
  // (and counted for their stage then); any other agent job costs one call
  // here, which is its stage's too, so per-stage counts stay complete.
  const settlementCall = job.kind === "agent" && !((next.pendingDispatch?.modelCalls ?? 0) > 0);
  next = {
    ...next,
    ...(settlementCall
      ? { agentInvocationsByStage: { ...next.agentInvocationsByStage, [job.stageId]: (next.agentInvocationsByStage?.[job.stageId] ?? 0) + 1 } }
      : {}),
    budgets: {
      ...next.budgets,
      jobs: next.budgets.jobs - jobCost(next, job),
      agentInvocations: settlementCall ? next.budgets.agentInvocations - 1 : next.budgets.agentInvocations,
      corrections: isCorrection
        ? next.budgets.corrections - 1
        : next.budgets.corrections,
    },
    ...(next.pendingDispatch
      ? { pendingDispatch: { ...next.pendingDispatch, status: "completed" as const } }
      : {}),
    outstanding: next.outstanding.filter((o) => o.operationId !== operationId),
  };
  // A failed attempt's session is worth continuing too: its transcript is the context a retry lacks.
  const session = next.pendingDispatch?.session;
  if (session !== undefined) {
    const startedAt = next.pendingDispatch?.startedAt;
    next = recordAgentSession(next, { job, operationId, generation, session, result, ...(startedAt !== undefined ? { startedAt } : {}), ...(args.endedAt !== undefined ? { settledAt: args.endedAt } : {}) });
  }

  const producer: EvidenceProducer = {
    operationId,
    stageId: job.stageId,
    attempt: producerAttempt(next, job.stageId),
    purpose: job.purpose,
    readOnly: job.readOnly === true,
    kind: job.kind,
    ...(job.executor?.id !== undefined ? { executorId: job.executor.id } : {}),
    ...(job.tag !== undefined ? { tag: job.tag } : {}),
  };

  // A work dispatch settling — success or failure both count — is this
  // attempt's chance at the stage's own work. A graph-authored correction
  // trial awaits the next validate to learn whether it resolved anything; a
  // supervisor-authored one clears the streak immediately, regardless of
  // outcome, handing the stage back to the graph.
  if (args.graphCorrectionTrial) {
    next = { ...next, correctionPendingTrial: { ...next.correctionPendingTrial, [job.stageId]: true as const } };
  }
  if (args.supervisorWorkDispatch) {
    next = settleSupervisorCorrection(next, job.stageId);
  }

  // §4.6: every settlement, success or failure, counts toward its stage's
  // own dispatch-without-acceptance clock — independent of any plugin
  // evidence lookup, unlike the plugin's own round caps.
  next = recordDispatchSettlement(next, job);

  const evidenceBefore = next.evidence.length;
  if (result.status !== "ok") {
    next = recordExecutorFailure(recordJobEvidence(next, job, producer, result.evidence, candidateDigest, origin), {
      producer,
      origin,
      stageId: job.stageId,
      attempt: next.current.attempt,
      executor: job.executor,
      status: result.status,
      summary: result.summary,
      retryAfterMs: result.retryAfterMs,
      failureKind: result.failureKind,
      resetAt: result.resetAt,
      effects: result.effects,
    });
    const failureRef = next.evidence.at(-1)!.ref;
    next = keepCheckJob(next, evidenceBefore);
    // A run that failed outright (a quota stop, a crash) produced no result to
    // judge: its null output is the executor's failure, handled below, not a
    // contract-invalid answer, so it neither extends nor clears the streak.
    const { pendingDispatch, ...unsettled } = next;
    // Whatever the controller queues next for this job (a continuation, a
    // retry, a resume after a usage limit) belongs to the same attempt and
    // shares its timeout-continuation allowance: the attempt is the dispatch
    // the graph or supervisor made, whose operation id the chain carries.
    const timeoutChain =
      job.kind === "agent" && (job.timeoutContinuations ?? 0) > 0 ? (pendingDispatch?.retry?.timeoutChain ?? operationId) : undefined;
    const retryFlags = {
      graphCorrectionTrial: args.graphCorrectionTrial,
      supervisorWorkDispatch: args.supervisorWorkDispatch,
      origin: origin.by,
      ...(timeoutChain !== undefined ? { timeoutChain } : {}),
    };
    if (result.failureKind === "quota") {
      const paused = pauseForQuota(unsettled, job, result, operationId, retryFlags, args.canRecover);
      if (paused.state !== undefined) return paused.state;
      return {
        ...paused.cleared,
        ...(pendingDispatch ? { pendingDispatch: { ...pendingDispatch, status: "failed" as const } } : {}),
        status: "stopped",
        stopReason: paused.stop!.stopReason,
        blocker: paused.stop!.blocker,
      };
    }
    const timedOut = continueAfterTimeout(unsettled, job, result, operationId, retryFlags, args.worktreeChanged);
    if (timedOut.state !== undefined) return timedOut.state;
    const retried = scheduleExecutorRetry(unsettled, job, result, operationId, retryFlags);
    if (retried.state !== undefined) return retried.state;
    const rest = retried.cleared;
    if (returnsFailure(state, job, result, args.supervisorWorkDispatch)) {
      return returnFailure(rest, job, result, failureRef, retried.exhausted, args.canRecover, args.deferPacing === true);
    }
    if (args.canRecover) {
      const executorId = job.executor?.id ?? job.kind;
      if (timedOut.declined !== undefined) {
        return enterRecovery(
          rest,
          "executor_failed",
          boundText(`executor ${executorId} ${result.status} (its session was not continued: ${timedOut.declined}): ${result.summary}`),
        );
      }
      if (retried.exhausted !== undefined) {
        return enterRecovery(
          rest,
          "executor_failed",
          boundText(`executor ${executorId} ${result.status} (${retried.exhausted}): ${result.summary}`),
        );
      }
      if (result.failureKind === "contract_violation") {
        return enterRecovery(
          rest,
          "contract_violation",
          boundText(`executor ${executorId} could not produce a result satisfying its declared contract (${job.resultSchema ?? "unknown"}): ${result.summary}`),
        );
      }
      return enterRecovery(rest, "executor_failed", boundText(`executor ${executorId} ${result.status}: ${result.summary}`));
    }
    return {
      ...rest,
      ...(pendingDispatch
        ? { pendingDispatch: { ...pendingDispatch, status: "failed" as const } }
        : {}),
      status: "stopped",
      stopReason: `job failed: ${result.summary}`,
      blocker: result.status,
    };
  }

  next = clearRetryCount(recordJobEvidence(next, job, producer, result.evidence, candidateDigest, origin), job);
  next = keepCheckJob(next, evidenceBefore);
  next = recordContractStreak(next, job, result.evidence);

  if (job.purpose === "work") {
    next = { ...next, lastWorkOperationId: operationId };
  }

  // §4.5(b)/§4.6/§4.7: a success can still be the mismatch these exist to
  // catch — a contract-invalid or merely unaccepted result recorded as
  // "ok". Checked only in normal mode: a recovery episode already has the
  // run's attention, and the supervisor's own repeat detection applies there.
  if (state.mode === "normal" && args.canRecover) {
    const { pendingDispatch, ...rest } = next;
    void pendingDispatch;
    const contractMessage = contractViolationStreakMessage(next, job);
    if (contractMessage !== undefined) return enterRecovery(rest, "contract_violation", contractMessage);
    // A job of a batch is judged for pacing only when the last one settles: before that, the model calls its
    // siblings have reserved so far depend on timing, and which receipts the run keeps must not.
    const pacingMessage = args.deferPacing === true ? undefined : stagePacingMessage(next, job);
    if (pacingMessage !== undefined) return enterRecovery(rest, "stalled", pacingMessage);
  }

  const { pendingDispatch: _done, ...cleared } = next;
  void _done;
  return cleared;
}

/**
 * §4, "A failure the graph handles": a job the graph dispatched with
 * `onFailure: "return"` whose executor reported a definite failure (failed or
 * conflict, no failure category, and its own declaration that the try changed
 * nothing). The runner never declares `effects` for a failure it produced
 * (a crash, a launch or confinement failure, an executor not served), and a
 * scope violation drops it, so those still recover; so does any failure of
 * a job dispatched in a recovery episode.
 */
function returnsFailure(state: DurableRunState, job: JobSpec, result: Awaited<ReturnType<Runner["runJob"]>>, supervisorWorkDispatch: boolean): boolean {
  return (
    job.onFailure === "return" &&
    state.mode === "normal" &&
    !supervisorWorkDispatch &&
    (result.status === "failed" || result.status === "conflict") &&
    result.failureKind === undefined &&
    result.effects === "none"
  );
}

/**
 * Hand a definite failure back to the graph: its failure record (already the
 * job's evidence) is marked `returned`, the operator sees the remedy, and the
 * graph's next decision reads it like any result. Budgets were charged as for
 * any settled job; the stage's own pacing still applies.
 */
function returnFailure(
  state: DurableRunState,
  job: JobSpec,
  result: Awaited<ReturnType<Runner["runJob"]>>,
  failureRef: string,
  exhausted: string | undefined,
  canRecover: boolean,
  deferPacing = false,
): DurableRunState {
  const executorId = job.executor?.id ?? job.kind;
  // Settled like a success: the next job of this stage, purpose and executor starts with its own retry allowance.
  const settled = clearRetryCount(state, job);
  let next: DurableRunState = {
    ...settled,
    evidence: settled.evidence.map((record) => {
      if (record.ref !== failureRef) return record;
      const payload = record.payload as { executorFailure: Record<string, unknown> };
      return { ...record, payload: { ...payload, executorFailure: { ...payload.executorFailure, returned: true } } };
    }),
  };
  next = recordRemedy(next, {
    condition: `executor ${executorId} ${result.status}${exhausted !== undefined ? ` (${exhausted})` : ""}, a definite failure: the executor declared it changed nothing`,
    remedy: "returned to the graph as the job's result (onFailure: return), no recovery episode",
    detail: boundText(result.summary),
  });
  if (canRecover) {
    const pacingMessage = deferPacing ? undefined : stagePacingMessage(next, job);
    if (pacingMessage !== undefined) return enterRecovery(next, "stalled", pacingMessage);
  }
  return next;
}

/** §4.6: per-stage dispatch count since its last receipt, kept whether the dispatch succeeded or failed. */
function recordDispatchSettlement(state: DurableRunState, job: JobSpec): DurableRunState {
  const prior = state.dispatchesSinceReceipt?.[job.stageId];
  return {
    ...state,
    dispatchesSinceReceipt: {
      ...state.dispatchesSinceReceipt,
      [job.stageId]: {
        agent: (prior?.agent ?? 0) + (job.kind === "agent" ? 1 : 0),
        total: (prior?.total ?? 0) + 1,
        since: prior?.since ?? new Date().toISOString(),
      },
    },
  };
}

/** §4.5(b): consecutive contract-invalid agent results for this stage and purpose. */
function recordContractStreak(
  state: DurableRunState,
  job: JobSpec,
  evidence: Awaited<ReturnType<Runner["runJob"]>>["evidence"],
): DurableRunState {
  const outcomes = (evidence ?? [])
    .map((item) => classifyAgentResult(state.definition, job, item))
    .filter((c): c is ContractOutcome => c !== undefined);
  if (outcomes.length === 0) return state;
  const key = `${job.stageId}:${job.purpose}`;
  if (outcomes.some((c) => c.contract.status === "invalid")) {
    const streak = (state.contractViolationStreak?.[key] ?? 0) + 1;
    return { ...state, contractViolationStreak: { ...state.contractViolationStreak, [key]: streak } };
  }
  if (state.contractViolationStreak?.[key] === undefined) return state;
  const { [key]: _cleared, ...rest } = state.contractViolationStreak;
  void _cleared;
  return { ...state, contractViolationStreak: rest };
}

const CONTRACT_VIOLATION_STREAK_LIMIT = 2;

function contractViolationStreakMessage(state: DurableRunState, job: JobSpec): string | undefined {
  const key = `${job.stageId}:${job.purpose}`;
  // Only a job held to a contract can be the one that just broke it; a command
  // or free-form job settling in the same stage and purpose proves nothing.
  if (job.resultSchema === undefined) return undefined;
  const streak = state.contractViolationStreak?.[key];
  if (streak === undefined || streak < CONTRACT_VIOLATION_STREAK_LIMIT) return undefined;
  return boundText(
    `stage ${job.stageId}: ${streak} consecutive contract-invalid results for purpose ${job.purpose} (contract ${job.resultSchema})`,
  );
}

const STAGE_BUDGET_SHARE = 0.5;

/** §4.7 pacing: a stage spending more than its share of the run's whole agent budget with nothing accepted, while budget remains to act on it. */
function stagePacingMessage(state: DurableRunState, job: JobSpec): string | undefined {
  // The run's agent budget as it stands — used plus left, so an operator's
  // raise counts — not the intake copy it started with.
  const total = budgetGranted(state, "agentInvocations") ?? state.intake.budgets.agentInvocations;
  const spent = state.agentInvocationsByStage?.[job.stageId] ?? 0;
  if (total <= 0 || spent <= total * STAGE_BUDGET_SHARE) return undefined;
  const receipts = state.receipts.filter((r) => r.stageId === job.stageId && r.valid).length;
  return boundText(
    `stage ${job.stageId} has spent ${spent} of the run's ${total} agent invocations (over ${Math.round(STAGE_BUDGET_SHARE * 100)}%) with ${receipts} receipts`,
  );
}

/** A route naming a step outside the pinned definition stops the run instead of adding it. */
/**
 * Reentry's openAttempt has done its job once the stage is actually
 * re-validated — accepted or rejected both count — not merely once its work
 * dispatch settles. Clearing it earlier, at dispatch settlement, leaves a gap
 * where a stale receipt (not yet invalidated — invalidation is lazy, inside
 * admitValidation) still reads as valid and openAttempt no longer forces the
 * stage open, so stage-selection skips straight past freshly rewritten work
 * to a later stage.
 */
function clearOpenAttempt(state: DurableRunState, stageId: string): DurableRunState {
  if (state.openAttempt?.[stageId] === undefined) return state;
  const { [stageId]: _cleared, ...rest } = state.openAttempt;
  void _cleared;
  return { ...state, openAttempt: rest };
}

/** The attempt of its node a job ran under: `current`'s when the run is on it (it always is after a dispatch), else the node's latest (§7.4). */
function producerAttempt(state: DurableRunState, stageId: string): number {
  return state.current.stageId === stageId ? state.current.attempt : latestAttempt(state, stageId);
}

function undeclaredStage(state: DurableRunState, stageId: string): Inadmissible | undefined {
  if (state.definition.stages.some((s) => s.id === stageId)) return undefined;
  return {
    precondition: "undeclared stage",
    detail: `stageId ${stageId} is not in the pinned graph definition; stages are ${state.definition.stages.map((s) => s.id).join(", ")}`,
  };
}

function stopForUndeclaredStage(state: DurableRunState, stageId: string): DurableRunState | undefined {
  const undeclared = undeclaredStage(state, stageId);
  return undeclared === undefined ? undefined : inadmissible(state, undeclared);
}

/**
 * §4.4: a job naming a contract its own plugin did not declare is refused
 * before it runs, and so is one dispatched for a stage whose requirement
 * consumes that contract when the job's purpose/readOnly flags are not ones
 * the controller may trust to self-report that contract's evidenceKind (the
 * same gate `selfReportedKind` applies after the fact, applied here first).
 * Every name compared here is one the plugin itself declared.
 */
function contractAdmissionRefusal(state: DurableRunState, job: JobSpec): string | undefined {
  if (job.resultSchema === undefined) return undefined;
  const contract = state.definition.resultContracts?.find((c) => c.name === job.resultSchema);
  if (contract === undefined) {
    return `job names ${job.resultSchema}, which the plugin did not declare`;
  }
  const stage = state.definition.stages.find((s) => s.id === job.stageId);
  const consuming = stage?.requirementIds
    .map((id) => state.definition.requirements.find((r) => r.id === id))
    .find((r) => r?.evidenceSchema === contract.name);
  if (consuming !== undefined && selfReportedKind(job, contract.evidenceKind) !== undefined) {
    return `stage ${job.stageId}'s requirement ${consuming.id} consumes ${contract.name} (kind ${JSON.stringify(contract.evidenceKind)}), which this job (purpose ${JSON.stringify(job.purpose)}, readOnly ${job.readOnly === true}) may not produce`;
  }
  return undefined;
}

/** What spent the stage's share of the run's agent budget, for a budget-exhaustion stop. */
function budgetExhaustionBlocker(state: DurableRunState, stageId: string, purpose?: string): string {
  const spent = state.agentInvocationsByStage?.[stageId] ?? 0;
  const total = budgetGranted(state, "agentInvocations") ?? state.intake.budgets.agentInvocations;
  const dispatches = state.dispatchesSinceReceipt?.[stageId]?.agent ?? 0;
  const receipts = state.receipts.filter((r) => r.stageId === stageId && r.valid).length;
  const kind = purpose !== undefined ? `${purpose} dispatches` : "agent dispatches";
  return `agentInvocations exhausted: stage ${stageId} spent ${spent} of ${total} across ${dispatches} ${kind}, ${receipts} receipts`;
}

const MAX_TRIGGER_CHARS = 500;

export function boundText(text: string): string {
  return text.length <= MAX_TRIGGER_CHARS ? text : `${text.slice(0, MAX_TRIGGER_CHARS - 1)}…`;
}

type EvidenceItem = NonNullable<Awaited<ReturnType<Runner["runJob"]>>["evidence"]>[number];

export interface ContractOutcome {
  kind: EvidenceRecord["kind"];
  payload: unknown;
  contract: NonNullable<EvidenceRecord["contract"]>;
}

/**
 * When `job.resultSchema` names a contract its own plugin declared in
 * `definition.resultContracts` and `item` carries a coding-agent result,
 * validates `codingAgent.output` against the contract's schema and (when the
 * contract lists reference paths and the job supplied `knownReferences`) its
 * ids, and returns the recordable kind, payload with any §4.3 repairs
 * applied, and the outcome to show on the record. Returns undefined for
 * every other evidence item, which records exactly as it always has: the
 * controller only ever compares strings the plugin itself handed it.
 *
 * Exported so L0's static check (§3.1) can classify a scenario's own scripted
 * replies exactly this way, not a second, hand-maintained copy that could
 * silently drift from what a real dispatch would actually record.
 */
export function classifyAgentResult(definition: GraphDefinition, job: JobSpec, item: EvidenceItem): ContractOutcome | undefined {
  if (job.resultSchema === undefined) return undefined;
  const contract = definition.resultContracts?.find((c) => c.name === job.resultSchema);
  if (contract === undefined) return undefined;
  const payload = item.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const codingAgent = (payload as Record<string, unknown>).codingAgent;
  if (codingAgent === null || typeof codingAgent !== "object" || Array.isArray(codingAgent)) return undefined;
  const agent = codingAgent as Record<string, unknown>;
  let value = agent.output;
  let problems = validateResultShape(value, contract.schema);
  let repairs: string[] = [];
  if (problems.length === 0 && contract.references !== undefined && job.knownReferences !== undefined) {
    const checked = checkReferences(value, contract.references, job.knownReferences);
    problems = checked.problems;
    repairs = checked.repairs;
    value = checked.value;
  }
  const status: "valid" | "invalid" | "repaired" = problems.length > 0 ? "invalid" : repairs.length > 0 ? "repaired" : "valid";
  // A valid/repaired "review" result flattens to the validated output itself
  // (the shape a review parser has always read a payload as, following the
  // one precedent this generalises); every other kind keeps the executor's
  // own wrapper intact (what agentRuns-style lookups have always read,
  // unrelated to this run's declared contracts) with any §4.3 repair applied
  // to its output. An invalid result always keeps the wrapper, so nothing is
  // lost even though it cannot satisfy anything.
  const flatten = status !== "invalid" && contract.evidenceKind === "review";
  return {
    kind: status === "invalid" ? "other" : contract.evidenceKind,
    payload: flatten ? value : { ...(payload as Record<string, unknown>), codingAgent: { ...agent, output: value } },
    contract: { name: contract.name, status, problems, ...(repairs.length > 0 ? { repairs } : {}) },
  };
}

/** Who dispatches a job admitted now (see `dispatchOrigin`), unless a retry carries the first dispatch's. */
function admissionOrigin(state: DurableRunState, retry: RetryFlags | undefined, recheck: RecheckDispatch | undefined): EvidenceOriginBy {
  return retry?.origin ?? recheck?.request.by ?? (state.mode === "recovery" ? "supervisor" : "graph");
}

/**
 * Who dispatched the settling job, and under which dispatch key, as fixed at
 * its admission (carried through retries and a resume): a recheck
 * is its requester's (the supervisor's `validate` with `rerun`, or the
 * operator's `resume --recheck`); anything else dispatched in recovery is the
 * supervisor's; the rest is the graph's own.
 */
function dispatchOrigin(state: DurableRunState, job: JobSpec): EvidenceOrigin {
  const pending = state.pendingDispatch;
  const by = pending?.origin ?? pending?.retry?.origin ?? pending?.recheck?.by ?? (state.mode === "recovery" ? "supervisor" : "graph");
  return { by, dispatchKey: dispatchKey(job) };
}

function recordJobEvidence(
  next: DurableRunState,
  job: JobSpec,
  producer: EvidenceProducer,
  evidence: Awaited<ReturnType<Runner["runJob"]>>["evidence"],
  candidateDigest?: string,
  origin?: EvidenceOrigin,
): DurableRunState {
  if (evidence) {
    const added: EvidenceRecord[] = [];
    for (const item of evidence) {
      const ref = newEvidenceRef(next);
      const classified = classifyAgentResult(next.definition, job, item);
      const claimed = classified === undefined ? selfReportedKind(job, item.kind) : undefined;
      const record: EvidenceRecord = {
        ref,
        kind: classified !== undefined ? classified.kind : claimed === undefined ? item.kind : "other",
        generation: next.generation,
        ...(candidateDigest !== undefined ? { candidateDigest } : {}),
        ...(origin !== undefined ? { origin } : {}),
        ...(job.resultSchema !== undefined ? { resultSchema: job.resultSchema } : {}),
        ...(classified !== undefined ? { contract: classified.contract } : {}),
      };
      record.payload = attachProducer(
        classified !== undefined
          ? classified.payload
          : claimed === undefined
            ? item.payload
            : { selfReported: claimed, claim: item.payload ?? null },
        producer,
      );
      if (item.fingerprint !== undefined) {
        record.fingerprint = item.fingerprint;
      }
      added.push(externalizeRecord(next.stateDir, record));
    }
    markExternalized(added);
    next = {
      ...next,
      evidence: [...next.evidence, ...added],
      evidenceSeq: next.evidenceSeq,
      stateRevision: next.stateRevision + 1,
    };
  }
  return next;
}

/**
 * Validation evidence an agent reports about its own work is only a claim.
 * Command results come from command executors (including an agent's tool
 * calls), file and workspace evidence from controller Observe, and review
 * verdicts from read-only review jobs. Returns the claimed kind to record
 * as `other`, or undefined when the job may produce that kind.
 */
function selfReportedKind(job: JobSpec, kind: EvidenceRecord["kind"]): EvidenceRecord["kind"] | undefined {
  if (job.kind !== "agent") return undefined;
  if (kind === "command" || kind === "file" || kind === "workspace") return kind;
  if (kind === "review" && !(job.purpose === "review" && job.readOnly === true)) return kind;
  return undefined;
}

function attachProducer(payload: unknown, producer: EvidenceProducer): unknown {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    return { ...(payload as Record<string, unknown>), producer };
  }
  return { value: payload, producer };
}

/**
 * `refresh_base` (docs/design-typescript-core.md §21): reads where the run's base source stands, here in the trusted
 * controller process, and with `rebase` moves the run onto it. The move is journaled in the state before the worktree
 * is touched (`pendingBaseMove`), so a crash between its git steps is finished on resume rather than guessed at. One
 * `run-base-refresh-v1` record says what happened, stamped with the candidate as it stands after. A graph action only.
 */
async function refreshRunBase(state: DurableRunState, spec: RefreshBaseSpec): Promise<DurableRunState> {
  if (state.mode === "recovery") return inadmissible(state, { precondition: "unsupported action", detail: "refresh_base is a graph action; the supervisor reenters the node whose graph refreshes the base" });
  const undeclared = stopForUndeclaredStage(state, spec.stageId);
  if (undeclared) return undeclared;
  const moved = moveTo(state, spec.stageId, state.current.attempt, "refresh_base");
  if ("refusal" in moved) return inadmissible(state, moved.refusal);
  state = moved.state;
  if (state.pendingBaseMove !== undefined) {
    return { ...state, status: "stopped", stopReason: "base move unfinished", blocker: `a move of the run's base onto ${state.pendingBaseMove.to} was not finished; resume to finish it` };
  }
  let outcome;
  try {
    outcome = await planRefresh(state, spec);
  } catch (err) {
    return { ...state, status: "stopped", stopReason: "base refresh failed", blocker: boundText(`refreshing the run's base failed: ${err instanceof Error ? err.message : String(err)}`) };
  }
  if (outcome.move === undefined) return recordBaseRefresh(state, outcome.record, newEvidenceRef(state));
  state = { ...state, pendingBaseMove: { ...outcome.move, record: outcome.record }, stateRevision: state.stateRevision + 1 };
  await saveRunState(state);
  return completeBaseMove(state);
}

/**
 * Applies the journaled base move to the worktree (idempotent), records it as done and keeps its refresh record. The
 * same step finishes a move a crash interrupted, on resume. A move that cannot be applied (something else moved the
 * run's branch) stops the run with the journal kept.
 */
export async function completeBaseMove(state: DurableRunState): Promise<DurableRunState> {
  const pending = state.pendingBaseMove;
  if (pending === undefined) return state;
  try {
    await applyBaseMove(state.worktreePath, state.worktreeBranch, pending);
  } catch (err) {
    return { ...state, status: "stopped", stopReason: "base move unfinished", blocker: boundText(`moving the run's base onto ${pending.to} failed: ${err instanceof Error ? err.message : String(err)}; reconcile the run's worktree and resume to finish it`) };
  }
  const ref = newEvidenceRef(state);
  return recordBaseRefresh(finishBaseMove(state, ref), pending.record, ref);
}

/** Keeps a refresh's record, stamped with the candidate as it stands after it, and notes what happened. */
async function recordBaseRefresh(state: DurableRunState, payload: BaseRefreshRecord, ref: string): Promise<DurableRunState> {
  const digest = await liveCandidateDigest(state);
  const next = withCandidateDigest(state, digest);
  const record = externalizeRecord(next.stateDir, {
    ref,
    kind: "other",
    generation: next.generation,
    payload,
    ...(digest !== undefined ? { candidateDigest: digest } : {}),
  });
  markExternalized([record]);
  const where = payload.remote !== undefined ? `${payload.remote}/${payload.branch}` : payload.source === "local" ? "the clone's HEAD" : "the task's base";
  const what = payload.error !== undefined
    ? `could not read ${where}: ${payload.error}`
    : payload.moved
      ? `moved the run's base from ${payload.previous.slice(0, 12)} to ${payload.base.slice(0, 12)} (${where}, ${payload.incomingTotal} incoming commit(s)${payload.conflictTotal > 0 ? `, ${payload.conflictTotal} conflicted file(s)` : ""})`
      : payload.behind ? `${where} is at ${payload.head.slice(0, 12)}, ${payload.incomingTotal} commit(s) past the run's base` : `${where} has not moved from the run's base ${payload.base.slice(0, 12)}`;
  return noteOutcome({ ...next, evidence: [...next.evidence, record], stateRevision: next.stateRevision + 1 }, `refresh_base: ${what}`);
}

/** Records a journaled base move as done: the run's base is its target, and the move joins the history. */
export function finishBaseMove(state: DurableRunState, evidenceRef: string): DurableRunState {
  const pending = state.pendingBaseMove;
  if (pending === undefined) return state;
  const { record } = pending;
  const move = {
    from: pending.from, to: pending.to, source: record.source,
    ...(record.remote !== undefined ? { remote: record.remote } : {}),
    ...(record.branch !== undefined ? { branch: record.branch } : {}),
    ...(record.fetchedAt !== undefined ? { fetchedAt: record.fetchedAt } : {}),
    movedAt: new Date().toISOString(), generation: state.generation, conflicts: record.conflictTotal, evidenceRef,
  };
  const { pendingBaseMove: _done, ...rest } = state;
  void _done;
  return { ...rest, runBase: { commit: pending.to, moves: [...(state.runBase?.moves ?? []), move] }, stateRevision: state.stateRevision + 1 };
}

async function observeWorkspace(
  state: DurableRunState,
  spec: ObserveSpec,
): Promise<DurableRunState> {
  const added: EvidenceRecord[] = [];
  const digest = await liveCandidateDigest(state);
  let next = withCandidateDigest(state, digest);
  const stamp = digest !== undefined ? { candidateDigest: digest } : {};
  let workspaceFp: string | undefined;

  for (const rel of spec.paths ?? []) {
    let bytes: string | undefined;
    try {
      bytes = await readWorktreeFile(state.worktreePath, rel);
    } catch (err) {
      return inadmissible(state, { precondition: "observe rejected", detail: err instanceof Error ? err.message : String(err) });
    }
    const ref = newEvidenceRef(next);
    added.push(
      externalizeRecord(next.stateDir, {
        ref,
        kind: "file",
        generation: next.generation,
        payload: { path: rel, bytes: bytes ?? "" },
        fingerprint: bytes === undefined ? "missing" : hash(bytes),
        ...stamp,
      }),
    );
  }

  if (spec.includeWorkspaceManifest) {
    const changedPaths = await workspaceChangeManifest(state.worktreePath);
    workspaceFp = hash(JSON.stringify(changedPaths));
    const ref = newEvidenceRef(next);
    added.push(
      externalizeRecord(next.stateDir, {
        ref,
        kind: "workspace",
        generation: next.generation,
        payload: { changedPaths },
        fingerprint: workspaceFp,
        ...stamp,
      }),
    );
  }
  markExternalized(added);

  const out: DurableRunState = {
    ...next,
    evidence: [...next.evidence, ...added],
    evidenceSeq: next.evidenceSeq,
    stateRevision: next.stateRevision + 1,
  };
  if (workspaceFp !== undefined) {
    out.workspaceRevision = workspaceFp;
  }
  return out;
}

function hash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function initialState(args: {
  runId: string;
  intake: IntakePin;
  definition: GraphDefinition;
  worktreePath: string;
  worktreeBranch: string;
  stateRoot: string;
  sourceDirtyBefore: string[];
}): DurableRunState {
  const runId = assertSafeRunId(args.runId);
  const stateDir = path.join(args.stateRoot, runId);
  const artifactDir = path.join(stateDir, "artifacts");
  if (args.definition.stages.length === 0) {
    throw new Error("graph definition has no stages");
  }
  // The run starts at the start node: the first stage of an implicit chain (§3.3).
  const start = startPath(args.definition, 1);
  const activeVersion = `${args.intake.bundle.graphId}@${args.intake.bundle.version}`;
  return {
    runId,
    status: "running",
    generation: 1,
    stateRevision: 0,
    activeVersion,
    mode: "normal",
    current: { stageId: start.visits[0]!.stageId, attempt: 1 },
    ...start,
    receipts: [],
    evidence: [],
    outstanding: [],
    definition: args.definition,
    validatorBindings: structuredClone(args.definition.defaultValidators),
    budgets: { ...args.intake.budgets },
    budgetUsage: freshBudgetUsage(args.intake.budgets),
    runCost: freshRunCost(),
    intake: args.intake,
    worktreePath: args.worktreePath,
    worktreeBranch: args.worktreeBranch,
    artifactDir,
    stateDir,
    sourceDirtyBefore: args.sourceDirtyBefore,
    evidenceSeq: 0,
    receiptSeq: 0,
    versionHistory: [
      {
        activeVersion,
        generation: 1,
        reason: "intake",
        at: new Date().toISOString(),
      },
    ],
  };
}

export async function ensureArtifactDir(state: DurableRunState): Promise<void> {
  await mkdir(state.artifactDir, { recursive: true });
  await mkdir(state.stateDir, { recursive: true });
}

/** Exported for restart tests: bump generation so prior evidence is stale. */
export { bumpGeneration } from "./generation.js";

export { freshEvidence };
export { candidateEvidence } from "./admit.js";
