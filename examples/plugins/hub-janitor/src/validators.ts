// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { isDeepStrictEqual } from "node:util";
import type { ValidationInput, ValidationResult, Validator } from "@graphloom/sdk";
import { MAX_RECORD_BYTES } from "./constants.js";
import { bytesOf, planRecords } from "./plan.js";
import { REPORT_ONLY_NOTE, applyRecord, buildReport } from "./report.js";
import { asRecorded, firstDifference, hasRecord, loadApplied, loadInspected, recordedData, recordedParts } from "./run-data.js";
import { batchProblem } from "./writes.js";

const refer = (input: ValidationInput): string[] => input.evidence.map((e) => e.ref);

/**
 * Every inspect job ran, in the order the profile and the payloads before it decide, and each payload is the
 * operation it should be. A host that is down (no hub, no Docker, a full disk) is an observation, not a failure.
 */
export const observationsCompleteValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const loaded = loadInspected(input.evidence, input.config);
    if (!loaded.ok) return { status: loaded.status, reason: loaded.reason };
    const { observations: obs } = loaded.value;
    return {
      status: "passed",
      reason: `observed at ${obs.observedAt}: hub ${obs.hub.reachable ? "reachable" : "unreachable"}, docker ${obs.docker.available ? "up" : "down"}, ${Object.keys(obs.inventories).length} inventories`,
      evidenceRefs: refer(input),
    };
  },
};

/** The recorded plan, all its parts in order, is the plan recomputed from the inspect evidence and the profile. */
export const planRecordedValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const loaded = loadInspected(input.evidence, input.config);
    if (!loaded.ok) return { status: loaded.status, reason: loaded.reason };
    const recorded = recordedParts(input.evidence, "plan");
    if (recorded.length === 0) return { status: "inconclusive", reason: "the plan has not been recorded" };
    const expected = planRecords(loaded.value.plan).map(asRecorded);
    for (const [i, data] of recorded.entries()) {
      if (i >= expected.length) return { status: "failed", reason: `the plan is recorded in ${recorded.length} parts, and the plan recomputed from the inspect evidence has ${expected.length}`, evidenceRefs: refer(input) };
      if (!isDeepStrictEqual(expected[i], data)) {
        return { status: "failed", reason: `the recorded plan${expected.length > 1 ? ` (part ${i + 1})` : ""} differs from the plan recomputed from the inspect evidence (first difference: ${firstDifference(expected[i], data)})`, evidenceRefs: refer(input) };
      }
    }
    if (recorded.length < expected.length) return { status: "inconclusive", reason: `${recorded.length} of the plan's ${expected.length} parts are recorded` };
    const p = loaded.value.plan;
    return { status: "passed", reason: `plan recorded: ${p.archive.length} archive, ${p.purge.length} purge, ${p.dockerRemove.length} container removal(s), ${p.findings.length} finding(s)`, evidenceRefs: refer(input) };
  },
};

/**
 * Report-only: no write executor ran and the apply record says so. Apply: one write job per planned batch, each
 * result matching its batch (every acted or unknown id is in it, every planned item has an outcome), and the
 * apply record is the one recomputed from those results. `notAttempted` and an unreachable hub are outcomes, never
 * success, and are reported.
 */
export const applyMatchesPlanValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const loaded = loadInspected(input.evidence, input.config);
    if (!loaded.ok) return { status: loaded.status, reason: loaded.reason };
    const { profile, plan } = loaded.value;
    const applied = loadApplied(input.evidence, plan);
    if (!profile.apply) {
      if (applied.payloads.length > 0) return { status: "failed", reason: `the profile is report-only, but ${applied.payloads.length} write job(s) ran`, evidenceRefs: refer(input) };
    } else {
      if (applied.problems.length > 0) return { status: "failed", reason: applied.problems[0]!, evidenceRefs: refer(input) };
      if (applied.results.length > applied.batches.length) return { status: "failed", reason: `${applied.results.length} write job(s) ran for ${applied.batches.length} planned batch(es): something outside the plan was done`, evidenceRefs: refer(input) };
      if (applied.results.length < applied.batches.length) return { status: "inconclusive", reason: `${applied.results.length} of ${applied.batches.length} planned batch(es) have a result` };
      for (const [i, batch] of applied.batches.entries()) {
        const problem = batchProblem(batch, applied.results[i]!);
        if (problem !== undefined) return { status: "failed", reason: problem, evidenceRefs: refer(input) };
      }
    }
    if (!hasRecord(input.evidence, "apply")) return { status: "inconclusive", reason: "the apply outcome has not been recorded its outcome" };
    const expected = asRecorded(applyRecord(plan, profile, applied.batches, applied.results));
    const recorded = recordedData(input.evidence, "apply");
    if (!isDeepStrictEqual(expected, recorded)) return { status: "failed", reason: `the recorded apply outcome differs from the one recomputed from the executors' results (first difference: ${firstDifference(expected, recorded)})`, evidenceRefs: refer(input) };
    return {
      status: "passed",
      reason: profile.apply ? `every planned item has an outcome (${applied.results.length} batch(es)), nothing outside the plan was touched` : REPORT_ONLY_NOTE,
      evidenceRefs: refer(input),
    };
  },
};

/** The report is the one recomputed from the evidence, and within the record's bound. */
export const reportValidator: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const loaded = loadInspected(input.evidence, input.config);
    if (!loaded.ok) return { status: loaded.status, reason: loaded.reason };
    const { profile, observations, plan } = loaded.value;
    const applied = loadApplied(input.evidence, plan);
    if (!hasRecord(input.evidence, "report")) return { status: "inconclusive", reason: "the report has not been recorded" };
    const recorded = recordedData(input.evidence, "report");
    if (recorded === null || typeof recorded !== "object" || Array.isArray(recorded)) return { status: "failed", reason: "the recorded report is not an object", evidenceRefs: refer(input) };
    const size = bytesOf(recorded);
    if (size > MAX_RECORD_BYTES) return { status: "failed", reason: `the report is ${size} bytes, over the ${MAX_RECORD_BYTES} a record carries`, evidenceRefs: refer(input) };
    for (const key of ["mode", "headline", "findings", "candidates", "planned", "result", "notes"]) {
      if (!(key in recorded)) return { status: "failed", reason: `the report has no ${key}`, evidenceRefs: refer(input) };
    }
    const expected = asRecorded(buildReport(observations, plan, profile, applied.results));
    if (!isDeepStrictEqual(expected, recorded)) return { status: "failed", reason: `the recorded report differs from the one recomputed from the evidence (first difference: ${firstDifference(expected, recorded)})`, evidenceRefs: refer(input) };
    return { status: "passed", reason: String((recorded as { headline?: unknown }).headline), evidenceRefs: refer(input) };
  },
};

export function validatorById(id: string): Validator | undefined {
  switch (id) {
    case "observations-complete":
      return observationsCompleteValidator;
    case "plan-recorded":
      return planRecordedValidator;
    case "apply-matches-plan":
      return applyMatchesPlanValidator;
    case "report":
      return reportValidator;
    default:
      return undefined;
  }
}
