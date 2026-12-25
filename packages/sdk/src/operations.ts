// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { batchProblem } from "./validate.js";
import type {
  ActivateRepairSpec,
  EnterSpec,
  GraphAction,
  GraphDecision,
  JobSpec,
  ObserveSpec,
  QualifyRepairSpec,
  ReenterSpec,
  RefreshBaseSpec,
  ReturnSpec,
  StopSpec,
  SuperviseSpec,
  ValidateSpec,
} from "./types.js";

export function dispatch(job: JobSpec, reason: string, privateState?: string): GraphDecision {
  if (job.continueFrom !== undefined && job.kind !== "agent") {
    throw new Error(`only agent jobs carry sessions; a ${job.kind} job cannot continue ${job.continueFrom}`);
  }
  return decide({ type: "dispatch", job }, reason, privateState);
}

/**
 * One decision for several independent read-only diagnostic jobs of one stage
 * (see `GraphAction`): the controller settles them in the order given.
 */
export function dispatchBatch(jobs: JobSpec[], reason: string, options: { limit?: number; privateState?: string } = {}): GraphDecision {
  const problem = batchProblem(jobs, options.limit);
  if (problem !== undefined) throw new Error(problem);
  return decide(
    { type: "dispatch_batch", jobs, ...(options.limit !== undefined ? { limit: options.limit } : {}) },
    reason,
    options.privateState,
  );
}

export function observe(
  observeSpec: ObserveSpec,
  reason: string,
  privateState?: string,
): GraphDecision {
  return decide({ type: "observe", observe: observeSpec }, reason, privateState);
}

export function validate(
  validateSpec: ValidateSpec,
  reason: string,
  privateState?: string,
): GraphDecision {
  return decide({ type: "validate", validate: validateSpec }, reason, privateState);
}

export function reenter(
  reenterSpec: ReenterSpec,
  reason: string,
  privateState?: string,
): GraphDecision {
  return decide({ type: "reenter", reenter: reenterSpec }, reason, privateState);
}

/**
 * Refresh the run's base, and with `rebase` move the run onto it
 * (`RefreshBaseSpec`); the controller records a `run-base-refresh-v1` record.
 */
export function refreshBase(refreshBaseSpec: RefreshBaseSpec, reason: string, privateState?: string): GraphDecision {
  return decide({ type: "refresh_base", refreshBase: refreshBaseSpec }, reason, privateState);
}

/** Enter a supervisor-only node: a supervisor action only; the controller refuses it from a graph. */
export function enter(enterSpec: EnterSpec, reason: string, privateState?: string): GraphDecision {
  return decide({ type: "enter", enter: enterSpec }, reason, privateState);
}

export function supervise(
  superviseSpec: SuperviseSpec,
  reason: string,
  privateState?: string,
): GraphDecision {
  return decide({ type: "supervise", supervise: superviseSpec }, reason, privateState);
}

export function qualifyRepair(
  qualify: QualifyRepairSpec,
  reason: string,
  privateState?: string,
): GraphDecision {
  return decide({ type: "qualify_repair", qualify }, reason, privateState);
}

export function activateRepair(
  activate: ActivateRepairSpec,
  reason: string,
  privateState?: string,
): GraphDecision {
  return decide({ type: "activate_repair", activate }, reason, privateState);
}

export function returnToNormal(
  returnSpec: ReturnSpec,
  reason: string,
  privateState?: string,
): GraphDecision {
  return decide({ type: "return", return: returnSpec }, reason, privateState);
}

export function stop(stopSpec: StopSpec, reason: string, privateState?: string): GraphDecision {
  return decide({ type: "stop", stop: stopSpec }, reason, privateState);
}

function decide(action: GraphAction, reason: string, privateState?: string): GraphDecision {
  const decision: GraphDecision = { action, reason };
  if (privateState !== undefined) {
    decision.privateState = privateState;
  }
  return decision;
}
