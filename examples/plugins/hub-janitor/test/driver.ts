// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A small stand-in for the controller, enough to run the janitor's `advance` to its end: it answers each
 * dispatched job from a table of canned payloads (by executor id, in call order, like the rehearsal stand-in),
 * mints a receipt when a `validate` decision names a stage whose requirement the validator passes, and stops at a stop.
 */
import type { EvidenceRecord, GraphDecision, JobSpec, Receipt, RunView } from "@graphloom/sdk";
import { advanceJanitor, createGraph } from "../src/index.js";
import { evidenceOf } from "../src/samples.js";

export type Reads = Record<string, unknown[]>;

export interface Driven {
  decisions: GraphDecision[];
  jobs: JobSpec[];
  evidence: EvidenceRecord[];
  receipts: Receipt[];
  last: GraphDecision;
}

export interface DriveOptions {
  config: unknown;
  reads: Reads;
  /** A job's result instead of the canned read: called with the job and its index. */
  override?: (job: JobSpec, index: number) => { status: "ok" | "failed"; summary?: string; payload?: Record<string, unknown> } | undefined;
  /** Evidence already there, and receipts, to start from. */
  evidence?: EvidenceRecord[];
  receipts?: Receipt[];
  executors?: RunView["executors"];
  budgets?: Partial<RunView["budgets"]>;
  maxSteps?: number;
  /** Collects every view the graph decided on, for the supervisor-evidence harness. */
  capture?: RunView[];
}

export function viewOf(over: Partial<RunView>): RunView {
  return {
    runId: "run-janitor",
    task: { request: "Housekeeping" },
    current: { stageId: "housekeeping", attempt: 1 },
    receipts: [],
    evidence: [],
    outstanding: [],
    budgets: { agentInvocations: 2, jobs: 64, decisions: 512, corrections: 8 },
    validatorBindings: createGraph().describe({ name: "x" }).defaultValidators,
    generation: 1,
    stateRevision: 1,
    activeVersion: "hub-janitor@0.1.0",
    ...over,
  };
}

export function drive(options: DriveOptions): Driven {
  const cursors: Record<string, number> = {};
  const evidence = [...(options.evidence ?? [])];
  const receipts = [...(options.receipts ?? [])];
  const jobs: JobSpec[] = [];
  const decisions: GraphDecision[] = [];
  const graph = createGraph();
  let last: GraphDecision | undefined;
  let jobsLeft = options.budgets?.jobs ?? 64;
  for (let step = 0; step < (options.maxSteps ?? 80); step += 1) {
    const view = viewOf({ config: options.config, evidence, receipts, budgets: { agentInvocations: 2, jobs: jobsLeft, decisions: 512, corrections: 8, ...(options.budgets ?? {}) }, ...(options.executors !== undefined ? { executors: options.executors } : {}) });
    options.capture?.push(structuredClone(view));
    const decision = advanceJanitor(view);
    decisions.push(decision);
    last = decision;
    const action = decision.action;
    if (action.type === "dispatch") {
      const job = action.job;
      jobs.push(job);
      jobsLeft -= 1;
      const id = job.executor!.id;
      const overridden = options.override?.(job, jobs.length - 1);
      if (overridden !== undefined) {
        if (overridden.status === "failed") {
          evidence.push({ ref: `fail-${jobs.length}`, kind: "other", generation: 1, payload: { executorFailure: { operationId: `op-${jobs.length}`, stageId: job.stageId, attempt: 1, status: "failed", summary: overridden.summary ?? "failed" }, producer: { stageId: job.stageId, purpose: job.purpose, executorId: id } } });
          continue;
        }
        evidence.push(evidenceOf(job.stageId, id.split("/")[1]!, overridden.payload ?? {}));
        continue;
      }
      const list = options.reads[id];
      const read = list?.[Math.min(cursors[id] ?? 0, (list?.length ?? 1) - 1)];
      cursors[id] = (cursors[id] ?? 0) + 1;
      if (read === undefined) throw new Error(`no canned read for ${id}`);
      evidence.push(evidenceOf(job.stageId, id.split("/")[1]!, read as Record<string, unknown>));
      continue;
    }
    if (action.type === "validate") {
      const stage = createGraph().describe(options.config).stages.find((s) => s.id === action.validate.stageId)!;
      for (const requirementId of stage.requirementIds) {
        receipts.push({ id: `r-${receipts.length}`, stageId: stage.id, requirementId, validatorBinding: { requirementId, validatorId: requirementId, version: "1" }, candidateFingerprint: "fp", evidenceRefs: evidence.map((e) => e.ref), valid: true });
      }
      continue;
    }
    break;
  }
  return { decisions, jobs, evidence, receipts, last: last! };
}
