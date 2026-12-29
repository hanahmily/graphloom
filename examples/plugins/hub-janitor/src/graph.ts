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
  GRAPH_ID,
  GRAPH_VERSION,
  HOUSEKEEPING_STAGE,
  PRIVATE_STATE_SCHEMA,
  EXECUTOR_PREFIX,
  READ_GRANT,
  READ_OPERATIONS,
  REQUIREMENT_APPLY,
  REQUIREMENT_OBSERVATIONS,
  REQUIREMENT_PLAN,
  REQUIREMENT_REPORT,
  WRITE_GRANT,
  WRITE_OPERATIONS,
  executorPin,
  type ReadOperation,
  type WriteOperation,
} from "./constants.js";
import { loopCandidates } from "./loop.js";
import { inspectState, maintenanceOf, observationPayloads, type Payload } from "./observations.js";
import { parseProfile, type Profile } from "./profile.js";
import { applyRecord, buildReport } from "./report.js";
import { planRecords } from "./plan.js";
import { asRecorded, hasRecord, loadApplied, loadInspected, loadProfile, recordedParts } from "./run-data.js";
import { outcomesOf } from "./writes.js";
import { applyMatchesPlanValidator, observationsCompleteValidator, planRecordedValidator, reportValidator } from "./validators.js";
import type { Batch } from "./writes.js";

const definition: GraphDefinition = {
  graphId: GRAPH_ID,
  version: GRAPH_VERSION,
  privateStateSchema: PRIVATE_STATE_SCHEMA,
  // One node, start and terminal, no edge (docs/design-hub-janitor.md section 3): its jobs run inspect, plan, apply, report in order.
  stages: [
    { id: HOUSEKEEPING_STAGE, name: "Housekeeping", requirementIds: [REQUIREMENT_OBSERVATIONS, REQUIREMENT_PLAN, REQUIREMENT_APPLY, REQUIREMENT_REPORT] },
  ],
  edges: [],
  start: HOUSEKEEPING_STAGE,
  terminal: [HOUSEKEEPING_STAGE],
  requirements: [
    {
      id: REQUIREMENT_OBSERVATIONS,
      statement: "Every read-only observation the profile calls for was taken: the hub's health and clock, Docker, free disk, the containers and one inventory per category. A host problem is an observation, not a failure.",
      evidenceSchema: "hub-observations-v1",
    },
    {
      id: REQUIREMENT_PLAN,
      statement: "The recorded plan is exactly the plan recomputed from the inspect evidence and the profile: archive and purge candidates only from the per-category inventories, containers only for terminal runs, every per-run cap applied, and a succeeded run archived before its configured age only over the high-water mark and never younger than a day.",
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
      statement: "The recorded report is the one recomputed from the evidence, within the record's size bound: findings, candidates by category, what was or would be archived, purged and removed, unknown outcomes, refusals and how many submissions the hub retains against the high-water mark.",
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
  // reserve is below the allowance). The jobs budget covers the longest run a profile allows, about 195 jobs: 131 inspect jobs (4 probes,
  // 6 inventories, up to 30 further pages of archive and 19 of purge candidates, about 70 purge previews at the largest `purgePreviewLimit`
  // (50 full batches and up to 20 partial ones, one per page), 2 run lookups), up to 15 parts of a plan of 1,000 archives and 500 purges, 46 write
  // batches (20 of archives, 25 of purges), the apply record and the report record; about 45 archive 500 due runs, and about 75 purge 500. The rest is room for retries.
  defaultBudgets: { agentInvocations: 2, recoveryReserve: 1, jobs: 240 },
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

/** Hold the requirement on the evidence so far, or the supervisor, never a silent loop; `undefined` when it holds. */
function hold(view: RunView, requirementId: string): GraphDecision | undefined {
  const result = check(view, requirementId);
  if (result.status === "passed") return undefined;
  return supervise({ reason: `${requirementId} ${result.status}: ${result.reason}`, evidenceRefs: refs(view) }, `escalate ${HOUSEKEEPING_STAGE}: ${requirementId} ${result.status}`);
}

export function advanceJanitor(view: RunView): GraphDecision {
  const profile = loadProfile(view.config);
  if (!profile.ok) {
    return stop({ needs: "environment", reason: "incompatible task", blocker: profile.reason, retryable: false }, "reject a task without a usable profile");
  }
  const stage = definition.stages.find((s) => !s.requirementIds.every((id) => view.receipts.some((r) => r.stageId === s.id && r.requirementId === id && r.valid)) || view.openAttempt?.[s.id] === true);
  if (stage === undefined) {
    // The controller keys a completion on the reason "complete", so the headline rides in the blocker, the one free-text
    // field a succeeded run keeps (`graphloom inspect` shows it, and the hub's activity panel as the run's last line).
    const headline = completionHeadline(view);
    return stop({ reason: "complete", blocker: headline }, headline);
  }

  // The first decision of a run, and every one after: the executors the profile needs must be served. A hub pins
  // runner.json at submission, so a missing grant cannot be mended by a resume: say so before any job.
  const unserved = unservedStop(view, profile.value);
  if (unserved !== undefined) return unserved;

  const failed = lastFailure(view, stage.id);
  if (failed !== undefined) return onFailure(view, stage.id, failed);

  // The node's jobs in order: the reads, the plan record, the writes and the apply record, the report record. Each
  // phase's requirement must hold before the next phase starts; the node is validated once, on all four.
  return advanceInspect(view, profile.value) ?? advancePlan(view) ?? advanceApply(view) ?? advanceReport(view);
}

// ---------------------------------------------------------------------------
// Phases of the node: each returns the next decision, or `undefined` when its requirement holds and the next phase follows.

function advanceInspect(view: RunView, profile: Profile): GraphDecision | undefined {
  const state = inspectState(profile, observationPayloads(view.evidence, HOUSEKEEPING_STAGE));
  if (state.kind === "problem") return supervise({ reason: `the inspect evidence does not fit the node: ${state.problem}`, evidenceRefs: refs(view) }, "escalate unexpected inspect evidence");
  if (state.kind === "next") return send(view, readJob(state.step.operation, state.step.instruction, state.step.input), `inspect: ${state.step.key}`);
  return hold(view, REQUIREMENT_OBSERVATIONS);
}

function advancePlan(view: RunView): GraphDecision | undefined {
  const inspected = loadInspected(view.evidence, view.config);
  if (!inspected.ok) return supervise({ reason: `cannot plan: ${inspected.reason}`, evidenceRefs: refs(view) }, "escalate a plan with no usable observations");
  const p = inspected.value.plan;
  // One record, or one per part of a plan with more archives than a record carries.
  const records = planRecords(p);
  const recorded = recordedParts(view.evidence, "plan").length;
  if (recorded < records.length) {
    const blocked = p.candidates.purge?.blocked ?? 0;
    const part = records.length > 1 ? ` (part ${recorded + 1} of ${records.length})` : "";
    const what = `${p.archive.length} archive${p.archiveEarly !== undefined ? ` (${p.archiveEarly} early)` : ""}, ${p.purge.length} purge${blocked > 0 ? ` (${blocked} more blocked by the hub)` : ""}, ${p.dockerRemove.length} container removal(s), ${p.findings.length} finding(s)`;
    return send(view, readJob("record", `Record the plan${part}: ${what}`, { label: "plan", data: asRecorded(records[recorded]) }), `record the plan${part}: ${what}`);
  }
  return hold(view, REQUIREMENT_PLAN);
}

function advanceApply(view: RunView): GraphDecision | undefined {
  const inspected = loadInspected(view.evidence, view.config);
  if (!inspected.ok) return supervise({ reason: `cannot apply: ${inspected.reason}`, evidenceRefs: refs(view) }, "escalate an apply with no usable plan");
  const { profile, plan } = inspected.value;
  const applied = loadApplied(view.evidence, plan);
  // One write job per planned batch, only with `apply: true`; report-only never dispatches a write id.
  if (profile.apply && applied.payloads.length < applied.batches.length) {
    const batch = applied.batches[applied.payloads.length]!;
    return send(view, writeJob(batch), `apply: ${batch.operation} ${batch.ids.length} planned item(s)`);
  }
  if (!hasRecord(view.evidence, "apply")) {
    const data = applyRecord(plan, profile, applied.batches, applied.results);
    const outcomes = outcomesOf(applied.results);
    const what = profile.apply
      ? `archived ${outcomes.acted["hub-archive"].length}, purged ${outcomes.acted["hub-purge"].length}, removed ${outcomes.acted["docker-remove"].length} container(s); ${outcomes.unknown.length} unknown, ${outcomes.refused.length} refused, ${outcomes.failed.length} failed`
      : `report-only: would archive ${plan.archive.length}, purge ${plan.purge.length}, remove ${plan.dockerRemove.length} container(s)`;
    return send(view, readJob("record", `Record the apply outcome: ${what}`, { label: "apply", data: asRecorded(data) }), `record the apply outcome: ${what}`);
  }
  return hold(view, REQUIREMENT_APPLY);
}

function advanceReport(view: RunView): GraphDecision {
  const inspected = loadInspected(view.evidence, view.config);
  if (!inspected.ok) return supervise({ reason: `cannot report: ${inspected.reason}`, evidenceRefs: refs(view) }, "escalate a report with no usable observations");
  const { profile, observations, plan } = inspected.value;
  if (!hasRecord(view.evidence, "report")) {
    const applied = loadApplied(view.evidence, plan);
    const data = buildReport(observations, plan, profile, applied.results);
    return send(view, readJob("record", `Record the report: ${String(data["headline"])}`, { label: "report", data: asRecorded(data) }), "record the report");
  }
  const held = hold(view, REQUIREMENT_REPORT);
  if (held !== undefined) return held;
  const requirementIds = definition.requirements.map((r) => r.id);
  return validate({ stageId: HOUSEKEEPING_STAGE, requirementIds }, `${requirementIds.join(", ")}: ${clip(check(view, REQUIREMENT_REPORT).reason, 200)}`);
}

// ---------------------------------------------------------------------------
// Jobs

function readJob(operation: ReadOperation, instruction: string, input: unknown): JobSpec {
  return { stageId: HOUSEKEEPING_STAGE, kind: "command", purpose: "diagnostic", readOnly: true, effect: "read", instruction, executor: executorPin(operation), input };
}

function writeJob(batch: Batch): JobSpec {
  const what = { "docker-remove": "Remove", "hub-archive": "Archive", "hub-purge": "Purge" }[batch.operation];
  return { stageId: HOUSEKEEPING_STAGE, kind: "command", purpose: "diagnostic", effect: "write", instruction: `${what} ${batch.ids.length} planned item(s) (${batch.operation})`, executor: executorPin(batch.operation), input: batch.input };
}

/** Dispatches a job, or says why it cannot be: no jobs left, an executor the runner withholds, or an input its declared shape refuses. */
function send(view: RunView, job: JobSpec, summary: string): GraphDecision {
  if (view.budgets.jobs <= 0) return stop({ reason: "budgets exhausted", blocker: "no jobs left", retryable: false }, `cannot ${summary}`);
  const known = view.executors?.find((e) => e.id === job.executor?.id);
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

/** An unserved executor stops the run naming the runner config key; any other failed job goes to the supervisor. */
function onFailure(view: RunView, stageId: string, failure: { record: EvidenceRecord; summary: string }): GraphDecision {
  if (/does not serve executor/.test(failure.summary)) {
    const named = /hubMaintenance\.(allowUnrestricted|allowWrites)/.exec(failure.summary)?.[0] ?? READ_GRANT;
    return grantStop(view.runId, [named], [], [failure.record.ref], clip(failure.summary, 200));
  }
  return supervise({ reason: `a ${stageId} job failed: ${clip(failure.summary)}`, evidenceRefs: [failure.record.ref] }, `escalate a failed ${stageId} job`);
}

// ---------------------------------------------------------------------------
// Grants

/**
 * The stop for executors the runner does not serve. The stop is FINAL (`retryable: false`): a hub pins runner.json
 * (its digest) when it accepts a submission and refuses `hub resume` once the file changed ("pinned runtime
 * configuration changed"), and no resume flag lifts that, so a retryable stop would promise a resume that cannot
 * succeed, and the submission stays `blocked` (non-terminal): fix runner.json, cancel the submission, then submit again under a different key.
 */
function grantStop(runId: string, keys: readonly string[], ids: readonly string[], evidenceRefs: string[] = [], detail = ""): GraphDecision {
  const keysText = keys.join(" and ");
  const blocker =
    `Set ${keysText} to true in the runner config (runner.json). A hub pins runner.json when it accepts a submission and refuses to resume one after the file changes ` +
    `("pinned runtime configuration changed"), so resuming this run cannot work, and the blocked submission stays non-terminal, so the janitor never archives it: ` +
    `cancel it with graphloom hub cancel ${runId} (the hub takes a run id as well as a submission id), then submit a NEW run with a different key suffix ` +
    `(for the daily housekeeping run loop:hub-housekeeping:day:<date>:1 instead of :0).${ids.length > 0 ? ` Not served: ${ids.map((id) => id.replace(EXECUTOR_PREFIX, "")).join(", ")}.` : ""}${detail !== "" ? ` ${detail}` : ""}`;
  return stop(
    { needs: "authority", reason: `the runner config does not serve the hub maintenance executors: ${keysText} not set in runner.json`, blocker, ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}), retryable: false },
    `stop before any job: ${keysText} not granted`,
  );
}

/** The executors the profile needs that the run's executor view does not serve (absent, or present with its effect withheld): the read ids always, the write ids with apply on. */
function unservedStop(view: RunView, profile: Profile): GraphDecision | undefined {
  // A runner that describes no executors says nothing about any: the controller's own refusal then applies.
  if (view.executors === undefined) return undefined;
  const served = (operation: ReadOperation | WriteOperation): boolean => {
    const found = view.executors!.find((e) => e.id === executorPin(operation).id);
    return found !== undefined && found.effectGranted !== false;
  };
  const missingReads = READ_OPERATIONS.filter((operation) => !served(operation));
  const missingWrites = profile.apply ? WRITE_OPERATIONS.filter((operation) => !served(operation)) : [];
  if (missingReads.length === 0 && missingWrites.length === 0) return undefined;
  // allowWrites needs allowUnrestricted: with the read ids unserved both keys are named for an applying profile.
  const keys = [...(missingReads.length > 0 ? [READ_GRANT] : []), ...(missingWrites.length > 0 ? [WRITE_GRANT] : [])];
  return grantStop(view.runId, keys, [...missingReads, ...missingWrites].map((operation) => executorPin(operation).id));
}

/** `janitor report: ` and the report's headline, for the run's last decision, or `complete` when the evidence cannot be read. */
function completionHeadline(view: RunView): string {
  const inspected = loadInspected(view.evidence, view.config);
  if (!inspected.ok) return "complete";
  const { profile, observations, plan } = inspected.value;
  return `janitor report: ${String(buildReport(observations, plan, profile, loadApplied(view.evidence, plan).results)["headline"])}`;
}

export type { Payload, WriteOperation };
