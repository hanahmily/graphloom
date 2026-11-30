// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import {
  dispatch,
  executorFailureOf,
  isStaleFailure,
  jsonSchemaProblem,
  stop,
  supervise,
  validate,
  type EvidenceRecord,
  type GraphDecision,
  type GraphDefinition,
  type GraphPlugin,
  type JobSpec,
  type RunView,
  type ValidationResult,
} from "@graphloom/sdk";
import {
  APPLY_STAGE,
  GRAPH_ID,
  GRAPH_VERSION,
  INSPECT_STAGE,
  PLAN_STAGE,
  PRIVATE_STATE_SCHEMA,
  READ_GRANT,
  REPORT_STAGE,
  REQUIREMENT_APPLY,
  REQUIREMENT_OBSERVATIONS,
  REQUIREMENT_PLAN,
  REQUIREMENT_REPORT,
  WRITE_GRANT,
  executorPin,
  type ReadOperation,
  type WriteOperation,
} from "./constants.js";
import { loopCandidates } from "./loop.js";
import { inspectState, maintenanceOf, type Payload } from "./observations.js";
import { parseProfile, type Profile } from "./profile.js";
import { applyRecord, buildReport } from "./report.js";
import { asRecorded, hasRecord, loadApplied, loadInspected, loadProfile } from "./run-data.js";
import { stagePayloads } from "./observations.js";
import { applyMatchesPlanValidator, observationsCompleteValidator, planRecordedValidator, reportValidator } from "./validators.js";
import type { Batch } from "./writes.js";

const definition: GraphDefinition = {
  graphId: GRAPH_ID,
  version: GRAPH_VERSION,
  privateStateSchema: PRIVATE_STATE_SCHEMA,
  // Linear, four nodes, Report terminal; no edge back (docs/design-hub-janitor.md section 3).
  stages: [
    { id: INSPECT_STAGE, name: "Inspect", requirementIds: [REQUIREMENT_OBSERVATIONS] },
    { id: PLAN_STAGE, name: "Plan", requirementIds: [REQUIREMENT_PLAN] },
    { id: APPLY_STAGE, name: "Apply", requirementIds: [REQUIREMENT_APPLY] },
    { id: REPORT_STAGE, name: "Report", requirementIds: [REQUIREMENT_REPORT] },
  ],
  edges: [
    { from: INSPECT_STAGE, to: PLAN_STAGE },
    { from: PLAN_STAGE, to: APPLY_STAGE },
    { from: APPLY_STAGE, to: REPORT_STAGE },
  ],
  start: INSPECT_STAGE,
  terminal: [REPORT_STAGE],
  requirements: [
    {
      id: REQUIREMENT_OBSERVATIONS,
      statement: "Every read-only observation the profile calls for was taken: the hub's health and clock, Docker, free disk, the containers and one inventory per category. A host problem is an observation, not a failure.",
      evidenceSchema: "hub-observations-v1",
    },
    {
      id: REQUIREMENT_PLAN,
      statement: "The recorded plan is exactly the plan recomputed from the inspect evidence and the profile: archive and purge candidates only from the per-category inventories, containers only for terminal runs, every per-run cap applied.",
      evidenceSchema: "hub-plan-v1",
      prerequisiteRequirementIds: [REQUIREMENT_OBSERVATIONS],
    },
    {
      id: REQUIREMENT_APPLY,
      statement: "Report-only: no write was made and the record says so. Apply: every item the write executors acted on or could not settle is in the plan, nothing outside the plan was touched, and every planned item has an outcome. An unreachable hub or an item not attempted is never success.",
      evidenceSchema: "hub-apply-v1",
      prerequisiteRequirementIds: [REQUIREMENT_PLAN],
    },
    {
      id: REQUIREMENT_REPORT,
      statement: "The recorded report is the one recomputed from the evidence, within the record's size bound: findings, candidates by category, what was or would be archived, purged and removed, unknown outcomes, refusals and queue headroom.",
      evidenceSchema: "hub-report-v1",
      prerequisiteRequirementIds: [REQUIREMENT_APPLY],
    },
  ],
  defaultValidators: [
    { requirementId: REQUIREMENT_OBSERVATIONS, validatorId: "observations-complete", version: "1" },
    { requirementId: REQUIREMENT_PLAN, validatorId: "plan-recorded", version: "1" },
    { requirementId: REQUIREMENT_APPLY, validatorId: "apply-matches-plan", version: "1" },
    { requirementId: REQUIREMENT_REPORT, validatorId: "report", version: "1" },
  ],
  // No agent job exists, so the allowance is the smallest legal declaration (every budget is positive and the
  // reserve is below the allowance). The jobs budget covers the longest run: 12 inspect jobs, the plan record, up
  // to three write batches, the apply record and the report record, with room for retries after a resume.
  defaultBudgets: { agentInvocations: 2, recoveryReserve: 1, jobs: 64 },
};

export function createGraph(): GraphPlugin {
  return {
    // The definition does not depend on the profile, but a profile that is not valid is refused here, at intake, with its message.
    describe: (config?: unknown) => {
      parseProfile(config);
      return structuredClone(definition);
    },
    advance: advanceJanitor,
    loopCandidates,
  };
}

function check(view: RunView, requirementId: string): ValidationResult {
  const requirement = definition.requirements.find((r) => r.id === requirementId)!;
  const input = { requirementId, statement: requirement.statement, evidence: view.evidence, config: view.config };
  switch (requirementId) {
    case REQUIREMENT_OBSERVATIONS:
      return observationsCompleteValidator.evaluate(input) as ValidationResult;
    case REQUIREMENT_PLAN:
      return planRecordedValidator.evaluate(input) as ValidationResult;
    case REQUIREMENT_APPLY:
      return applyMatchesPlanValidator.evaluate(input) as ValidationResult;
    default:
      return reportValidator.evaluate(input) as ValidationResult;
  }
}

const refs = (view: RunView): string[] => view.evidence.slice(-5).map((e) => e.ref);
const clip = (s: string, max = 300): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Validate the stage when its requirement holds on the evidence; otherwise the supervisor, never a silent loop. */
function settle(view: RunView, stageId: string, requirementId: string): GraphDecision {
  const result = check(view, requirementId);
  if (result.status === "passed") return validate({ stageId, requirementIds: [requirementId] }, `${requirementId}: ${clip(result.reason, 200)}`);
  return supervise({ reason: `${requirementId} ${result.status}: ${result.reason}`, evidenceRefs: refs(view) }, `escalate ${stageId}: ${requirementId} ${result.status}`);
}

export function advanceJanitor(view: RunView): GraphDecision {
  const profile = loadProfile(view.config);
  if (!profile.ok) {
    return stop({ reason: "incompatible task", blocker: profile.reason, retryable: false }, "reject a task without a usable profile");
  }
  const stage = definition.stages.find((s) => !s.requirementIds.every((id) => view.receipts.some((r) => r.stageId === s.id && r.requirementId === id && r.valid)) || view.openAttempt?.[s.id] === true);
  if (stage === undefined) return stop({ reason: "complete", blocker: "none" }, "every stage holds valid receipts");

  const failed = lastFailure(view, stage.id);
  if (failed !== undefined) return onFailure(view, stage.id, failed);

  switch (stage.id) {
    case INSPECT_STAGE:
      return advanceInspect(view, profile.value);
    case PLAN_STAGE:
      return advancePlan(view);
    case APPLY_STAGE:
      return advanceApply(view);
    default:
      return advanceReport(view);
  }
}

// ---------------------------------------------------------------------------
// Stages

function advanceInspect(view: RunView, profile: Profile): GraphDecision {
  const state = inspectState(profile, stagePayloads(view.evidence, INSPECT_STAGE));
  if (state.kind === "problem") return supervise({ reason: `the inspect evidence does not fit the stage: ${state.problem}`, evidenceRefs: refs(view) }, "escalate unexpected inspect evidence");
  if (state.kind === "next") return send(view, readJob(INSPECT_STAGE, state.step.operation, state.step.instruction, state.step.input), `inspect: ${state.step.key}`);
  return settle(view, INSPECT_STAGE, REQUIREMENT_OBSERVATIONS);
}

function advancePlan(view: RunView): GraphDecision {
  const inspected = loadInspected(view.evidence, view.config);
  if (!inspected.ok) return supervise({ reason: `cannot plan: ${inspected.reason}`, evidenceRefs: refs(view) }, "escalate a plan with no usable observations");
  if (!hasRecord(view.evidence, PLAN_STAGE, "plan")) {
    const p = inspected.value.plan;
    return send(view, readJob(PLAN_STAGE, "record", `Record the plan: ${p.archive.length} archive, ${p.purge.length} purge, ${p.dockerRemove.length} container removal(s)`, { label: "plan", data: asRecorded(p) }), "record the plan");
  }
  return settle(view, PLAN_STAGE, REQUIREMENT_PLAN);
}

function advanceApply(view: RunView): GraphDecision {
  const inspected = loadInspected(view.evidence, view.config);
  if (!inspected.ok) return supervise({ reason: `cannot apply: ${inspected.reason}`, evidenceRefs: refs(view) }, "escalate an apply with no usable plan");
  const { profile, plan } = inspected.value;
  const applied = loadApplied(view.evidence, plan);
  // One write job per planned batch, only with `apply: true`; report-only never dispatches a write id.
  if (profile.apply && applied.payloads.length < applied.batches.length) {
    const batch = applied.batches[applied.payloads.length]!;
    return send(view, writeJob(batch), `apply: ${batch.operation} ${batch.ids.length} planned item(s)`);
  }
  if (!hasRecord(view.evidence, APPLY_STAGE, "apply")) {
    const data = applyRecord(plan, profile, applied.batches, applied.results);
    return send(view, readJob(APPLY_STAGE, "record", profile.apply ? "Record what the write executors reported" : "Record that this run is report-only", { label: "apply", data: asRecorded(data) }), "record the apply outcome");
  }
  return settle(view, APPLY_STAGE, REQUIREMENT_APPLY);
}

function advanceReport(view: RunView): GraphDecision {
  const inspected = loadInspected(view.evidence, view.config);
  if (!inspected.ok) return supervise({ reason: `cannot report: ${inspected.reason}`, evidenceRefs: refs(view) }, "escalate a report with no usable observations");
  const { profile, observations, plan } = inspected.value;
  if (!hasRecord(view.evidence, REPORT_STAGE, "report")) {
    const applied = loadApplied(view.evidence, plan);
    const data = buildReport(observations, plan, profile, applied.results);
    return send(view, readJob(REPORT_STAGE, "record", "Record the report", { label: "report", data: asRecorded(data) }), "record the report");
  }
  return settle(view, REPORT_STAGE, REQUIREMENT_REPORT);
}

// ---------------------------------------------------------------------------
// Jobs

function readJob(stageId: string, operation: ReadOperation, instruction: string, input: unknown): JobSpec {
  return { stageId, kind: "command", purpose: "diagnostic", readOnly: true, effect: "read", instruction, executor: executorPin(operation), input };
}

function writeJob(batch: Batch): JobSpec {
  const what = { "docker-remove": "Remove", "hub-archive": "Archive", "hub-purge": "Purge" }[batch.operation];
  return { stageId: APPLY_STAGE, kind: "command", purpose: "diagnostic", effect: "write", instruction: `${what} ${batch.ids.length} planned item(s) (${batch.operation})`, executor: executorPin(batch.operation), input: batch.input };
}

/** Dispatches a job, or says why it cannot be: no jobs left, an executor the runner withholds, or an input its declared shape refuses. */
function send(view: RunView, job: JobSpec, summary: string): GraphDecision {
  if (view.budgets.jobs <= 0) return stop({ reason: "budgets exhausted", blocker: "no jobs left", retryable: false }, `cannot ${summary}`);
  const known = view.executors?.find((e) => e.id === job.executor?.id);
  if (known !== undefined && known.effectGranted === false) {
    const grant = job.effect === "write" ? WRITE_GRANT : READ_GRANT;
    return stop({ reason: `the runner config does not grant ${job.executor!.id}: ${grant} is not set`, blocker: `set ${grant} to true in the runner config, then resume the run`, retryable: true }, `stop: ${grant} is not granted`);
  }
  const problem = known?.inputShape !== undefined ? jsonSchemaProblem(known.inputShape.schema, job.input) : undefined;
  if (problem !== undefined) {
    return supervise({ reason: `the input to ${summary} does not fit what ${job.executor!.id} declares: ${problem}`, evidenceRefs: refs(view) }, `escalate: the input to ${summary} does not fit`);
  }
  return dispatch(job, summary);
}

// ---------------------------------------------------------------------------
// Failures

/**
 * The stage's newest recorded result, when it is a job failure the operator's latest resume does not predate.
 * A failure after which a job of the stage succeeded is history; one before the latest resume is retried.
 */
function lastFailure(view: RunView, stageId: string): { record: EvidenceRecord; summary: string } | undefined {
  for (let i = view.evidence.length - 1; i >= 0; i -= 1) {
    const record = view.evidence[i]!;
    const failure = executorFailureOf(record);
    if (failure !== undefined && failure.stageId === stageId) return isStaleFailure(record, view) ? undefined : { record, summary: failure.summary };
    const found = maintenanceOf(record);
    if (found !== undefined && found.stageId === stageId) return undefined;
  }
  return undefined;
}

/** An unserved executor stops the run naming the runner config key (a resume asks again); any other failed job goes to the supervisor. */
function onFailure(view: RunView, stageId: string, failure: { record: EvidenceRecord; summary: string }): GraphDecision {
  const grant = /hubMaintenance\.(allowUnrestricted|allowWrites)/.exec(failure.summary)?.[0];
  if (/does not serve executor/.test(failure.summary)) {
    const key = grant ?? READ_GRANT;
    return stop(
      { reason: `the runner does not serve the hub maintenance executors: ${key} is not set`, blocker: `set ${key} to true in the runner config, then resume the run. ${clip(failure.summary, 240)}`, evidenceRefs: [failure.record.ref], retryable: true },
      `stop: ${key} is not granted`,
    );
  }
  return supervise({ reason: `a ${stageId} job failed: ${clip(failure.summary)}`, evidenceRefs: [failure.record.ref] }, `escalate a failed ${stageId} job`);
}

export type { Payload, WriteOperation };
