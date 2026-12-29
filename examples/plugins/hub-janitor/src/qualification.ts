// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord, ValidationStatus, Validator } from "@graphloom/sdk";
import { WRITE_OPERATIONS } from "./constants.js";
import { createGraph } from "./graph.js";
import { maintenanceOf } from "./observations.js";
import { parseProfile } from "./profile.js";
import {
  ARCHIVE_BACKLOG_WORLD, BACKLOG_WORLD, DEGRADED_WORLD, HAPPY_WORLD, HUB_DOWN_WORLD, PURGE_BACKLOG_WORLD, fullEvidence, inspectEvidence, inspectPayloads, recordEvidence, runOf,
  type ItemOutcome, type Run,
} from "./samples.js";

/** One expected outcome, derived from a requirement statement rather than from any validator's code. */
export interface QualificationCase {
  validatorId: string;
  name: string;
  evidence: EvidenceRecord[];
  /** The task's config (the profile); the validators read it. */
  config?: unknown;
  expected: ValidationStatus;
}

export interface QualificationReport {
  ok: boolean;
  summary: string;
  /** Cases the candidate got wrong, as "validatorId: name (expected X, got Y)". */
  candidateMismatches: string[];
  /** Cases the old version got wrong: the reproduced defect. */
  baselineMismatches: string[];
}

type ValidatorLookup = (validatorId: string) => Validator | undefined;

const REPORT_ONLY = { name: "hub-janitor", apply: false };
const APPLYING = { name: "hub-janitor", apply: true };
const reportOnly = runOf(HAPPY_WORLD, parseProfile(REPORT_ONLY));
const applying = runOf(HAPPY_WORLD, parseProfile(APPLYING));

/** A copy of `evidence` with the record `label` rewritten. */
function rewrite(evidence: EvidenceRecord[], label: string, change: (data: Record<string, unknown>) => Record<string, unknown>): EvidenceRecord[] {
  return evidence.map((e) => {
    const found = maintenanceOf(e);
    if (found === undefined || found.payload["operation"] !== "record" || found.payload["label"] !== label) return e;
    return recordEvidence(label, change(found.payload["data"] as Record<string, unknown>));
  });
}

const without = (evidence: EvidenceRecord[], label: string): EvidenceRecord[] =>
  evidence.filter((e) => {
    const found = maintenanceOf(e);
    return !(found !== undefined && found.payload["operation"] === "record" && found.payload["label"] === label);
  });

const WRITES = new Set<string>(WRITE_OPERATIONS);
const operationOf = (e: EvidenceRecord): string => String(maintenanceOf(e)?.payload["operation"]);
const isRead = (e: EvidenceRecord): boolean => operationOf(e) !== "record" && !WRITES.has(operationOf(e));
const isPlanRecord = (e: EvidenceRecord): boolean => operationOf(e) === "record" && maintenanceOf(e)?.payload["label"] === "plan";

const full = (run: Run) => fullEvidence(run);
const apply = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus, config: unknown = APPLYING): QualificationCase => ({ validatorId: "apply-matches-plan", name, evidence, config, expected });
const observed = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus, config: unknown = REPORT_ONLY): QualificationCase => ({ validatorId: "observations-complete", name, evidence, config, expected });
const planned = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus, config: unknown = REPORT_ONLY): QualificationCase => ({ validatorId: "plan-recorded", name, evidence, config, expected });
const reported = (name: string, evidence: EvidenceRecord[], expected: ValidationStatus, config: unknown = REPORT_ONLY): QualificationCase => ({ validatorId: "report", name, evidence, config, expected });

/** Rewrites one write payload of an applying run: `change` edits the payload of write `index`. */
function withWrite(run: Run, index: number, change: (payload: Record<string, unknown>) => Record<string, unknown>): EvidenceRecord[] {
  const writes = run.writes.map((w, i) => (i === index ? change(structuredClone(w)) : w));
  return fullEvidence({ ...run, writes });
}

function mixed(run: Run): Run {
  const outcomes: Record<number, ItemOutcome[]> = {};
  for (const [i, batch] of run.batches.entries()) {
    outcomes[i] = batch.ids.map((id, j) => (j === 0 ? { id, outcome: batch.operation === "hub-purge" ? "timedOut" : "refused", reason: "changed since the plan" } : { id, outcome: { "hub-archive": "archived", "hub-purge": "purged", "docker-remove": "removed" }[batch.operation] }));
  }
  return runOf(HAPPY_WORLD, parseProfile(APPLYING), outcomes);
}

const BACKLOG = { name: "hub-janitor", apply: false, history: { maxPurgesPerRun: 1 } };
const backlog = runOf(BACKLOG_WORLD, parseProfile(BACKLOG));
const backlogPayloads = inspectPayloads(BACKLOG_WORLD, parseProfile(BACKLOG));
const firstPreview = backlogPayloads.findIndex((p) => p["operation"] === "hub-purge-preview");
const LARGE = { ...APPLYING, history: { maxArchivesPerRun: 500, highWaterSubmissions: 500 } };
const archiveBacklog = runOf(ARCHIVE_BACKLOG_WORLD, parseProfile(LARGE));
const archivePages = archiveBacklog.payloads.filter((p) => p["operation"] === "run-inventory" && p["notBefore"] !== undefined).length;
const firstArchivePage = archiveBacklog.payloads.findIndex((p) => p["operation"] === "run-inventory" && p["notBefore"] !== undefined);
const LARGE_PURGE = { ...APPLYING, history: { maxPurgesPerRun: 500 } };
const purgeBacklog = runOf(PURGE_BACKLOG_WORLD, parseProfile(LARGE_PURGE));
const lastPurgePage = purgeBacklog.payloads.map((p) => p["operation"]).lastIndexOf("run-inventory");
const planParts = full(archiveBacklog).filter(isPlanRecord).length;
/** The evidence with the `index`-th plan record left out. */
const withoutPlanPart = (evidence: EvidenceRecord[], index: number): EvidenceRecord[] => {
  let seen = -1;
  return evidence.filter((e) => !isPlanRecord(e) || (seen += 1) !== index);
};
const hubDownApplying = runOf(HUB_DOWN_WORLD, parseProfile(APPLYING));
const planOf = (run: Run) => run.plan as unknown as Record<string, unknown>;
const swapped = (() => {
  const payloads = inspectPayloads(HAPPY_WORLD);
  return [payloads[0]!, payloads[2]!, payloads[1]!, ...payloads.slice(3)];
})();
// The preview of the purge candidates must come after the inventories, so a swapped pair of observations is a wrong sequence.
const previewBeforeInventory = (() => {
  const payloads = inspectPayloads(HAPPY_WORLD);
  return [...payloads.slice(0, 9), payloads[10]!, payloads[9]!, ...payloads.slice(11)];
})();
const unreachableHealth = (() => {
  const payloads = inspectPayloads(HAPPY_WORLD).map((p) => ({ ...p }));
  delete payloads[0]!["observedAt"];
  return payloads;
})();

/** Positive and negative cases for every shipped validator. */
export const QUALIFICATION_CASES: readonly QualificationCase[] = [
  observed("a healthy hub: every probe and inventory", inspectEvidence(inspectPayloads(HAPPY_WORLD)), "passed"),
  observed("a degraded host is an observation, not a failure", inspectEvidence(inspectPayloads(DEGRADED_WORLD)), "passed"),
  observed("an unreachable hub needs only the four probes", inspectEvidence(inspectPayloads(HUB_DOWN_WORLD)), "passed"),
  observed("nothing observed yet", [], "inconclusive"),
  observed("inventories still to run", inspectEvidence(inspectPayloads(HAPPY_WORLD).slice(0, 6)), "inconclusive"),
  observed("probes out of order", inspectEvidence(swapped), "failed"),
  observed("the purge preview and the run lookup still to run", inspectEvidence(inspectPayloads(HAPPY_WORLD).slice(0, 10)), "inconclusive"),
  observed("the preview taken before the inventory it previews", inspectEvidence(previewBeforeInventory), "failed"),
  observed("a backlog of refused purges is paged through: previews and further inventory pages as the evidence decides", inspectEvidence(backlogPayloads), "passed", BACKLOG),
  observed("paging still owed: every preview so far was refused and the hub listed more", inspectEvidence(backlogPayloads.slice(0, firstPreview + 1)), "inconclusive", BACKLOG),
  observed("a preview where the next page of candidates is due", inspectEvidence([...backlogPayloads.slice(0, firstPreview + 2), backlogPayloads[firstPreview]!]), "failed", BACKLOG),
  observed(`a backlog of runs to archive is paged through: ${archivePages} further inventory pages before the lookups`, inspectEvidence(archiveBacklog.payloads), "passed", LARGE),
  observed("an archive backlog of which only the first page was read", inspectEvidence(archiveBacklog.payloads.slice(0, firstArchivePage)), "inconclusive", LARGE),
  observed("a preview where the next page of runs to archive is due", inspectEvidence([...archiveBacklog.payloads.slice(0, firstArchivePage), backlogPayloads[firstPreview]!]), "failed", LARGE),
  observed("a backlog of runs to purge is paged through, the ones the hub refused before last", inspectEvidence(purgeBacklog.payloads), "passed", LARGE_PURGE),
  observed("a purge backlog of which the runs the hub refused before are still to be listed", inspectEvidence(purgeBacklog.payloads.slice(0, lastPurgePage)), "inconclusive", LARGE_PURGE),
  observed("a hub that refuses every purge and cannot answer the lookups is an observation", inspectEvidence(inspectPayloads({ ...HAPPY_WORLD, previewHubProblem: "hub answered 503", lookupHubProblem: "hub answered 503" })), "passed"),
  observed("hub-health without a clock", inspectEvidence(unreachableHealth), "failed"),
  observed("a profile the plugin refuses", inspectEvidence(inspectPayloads(HAPPY_WORLD)), "failed", { name: "x", docker: { minAgeHour: 1 } }),
  { validatorId: "observations-complete", name: "no profile", evidence: inspectEvidence(inspectPayloads(HAPPY_WORLD)), expected: "inconclusive" },

  planned("the plan recomputed from the evidence", full(reportOnly), "passed"),
  planned("a degraded world's plan", full(runOf(DEGRADED_WORLD, parseProfile(REPORT_ONLY))), "passed"),
  planned("an empty plan for an unreachable hub", full(runOf(HUB_DOWN_WORLD, parseProfile(REPORT_ONLY))), "passed"),
  planned("a run archived that no inventory listed", rewrite(full(reportOnly), "plan", (d) => ({ ...d, archive: [...(d["archive"] as unknown[]), { id: "s-not-listed", expectState: "succeeded", expectUpdatedAt: "2026-11-01T00:00:00.000Z" }] })), "failed"),
  planned("a planned archive missing", rewrite(full(reportOnly), "plan", (d) => ({ ...d, archive: (d["archive"] as unknown[]).slice(1) })), "failed"),
  planned("a container no run owns", rewrite(full(reportOnly), "plan", (d) => ({ ...d, dockerRemove: [...(d["dockerRemove"] as unknown[]), "c0ffee02"] })), "failed"),
  planned("a purge the hub's own dry run refuses, taking a slot", rewrite(full(reportOnly), "plan", (d) => ({ ...d, purge: [...(d["purge"] as unknown[]), { id: "s-old-3" }] })), "failed"),
  planned("a refused purge skipped and the next candidate taken is the plan", full(runOf({ ...HAPPY_WORLD, previews: { "s-old-1": { refused: "cannot delete run run-old-1: its worktree has uncommitted changes (a); the janitor never forces" } } }, parseProfile(REPORT_ONLY))), "passed"),
  planned("a backlog plan recomputed through the paging", full(backlog), "passed", BACKLOG),
  planned("a backlog plan that gave up on the refused heads and purges nothing", rewrite(full(backlog), "plan", (d) => ({ ...d, purge: [], purgeBefore: undefined })), "failed", BACKLOG),
  planned("a purge backlog of several batches", full(purgeBacklog), "passed", LARGE_PURGE),
  planned("a purge backlog cut to one batch although the profile allows more", rewrite(full(purgeBacklog), "plan", (d) => ({ ...d, purge: (d["purge"] as unknown[]).slice(0, 20) })), "failed", LARGE_PURGE),
  planned("a purge dropped although the hub would do it", rewrite(full(reportOnly), "plan", (d) => ({ ...d, purge: (d["purge"] as unknown[]).slice(1) })), "failed"),
  planned("a container whose run the lookup says is still live", rewrite(full(reportOnly), "plan", (d) => ({ ...d, dockerRemove: [...(d["dockerRemove"] as unknown[]), "c0ffee02"] })), "failed"),
  planned("a container of an archived run the lookup found (it is in no inventory)", full(runOf({ ...HAPPY_WORLD, runStates: { ...HAPPY_WORLD.runStates, "run-succ-1": "purged" } }, parseProfile(REPORT_ONLY))), "passed"),
  planned("a purge cutoff moved, which would let the executor purge younger runs", rewrite(full(reportOnly), "plan", (d) => ({ ...d, purgeBefore: "2099-01-01T00:00:00.000Z" })), "failed"),
  planned("a plan over the cap", rewrite(full(reportOnly), "plan", (d) => ({ ...d, purge: [...(d["purge"] as unknown[]), ...(d["purge"] as unknown[])] })), "failed"),
  planned(`a long plan recorded in ${planParts} parts`, full(archiveBacklog), "passed", LARGE),
  planned("a long plan whose last part is not recorded yet", withoutPlanPart(full(archiveBacklog), planParts - 1), "inconclusive", LARGE),
  planned("a long plan with a part missing in the middle", withoutPlanPart(full(archiveBacklog), 0), "failed", LARGE),
  planned("a long plan with a part recorded twice", [...full(archiveBacklog), full(archiveBacklog).filter(isPlanRecord).at(-1)!], "failed", LARGE),
  planned("runs planned before their age by a profile that sets no mark", full(archiveBacklog), "failed", { ...LARGE, history: { maxArchivesPerRun: 500 } }),
  planned("the plan not recorded", without(full(reportOnly), "plan"), "inconclusive"),
  planned("no observations to recompute it from", [recordEvidence("plan", planOf(reportOnly))], "inconclusive"),

  apply("report-only records that nothing was written", full(reportOnly), "passed", REPORT_ONLY),
  apply("report-only, but a write ran", [...full(reportOnly), ...full(applying).filter((e) => operationOf(e) === "hub-archive")], "failed", REPORT_ONLY),
  apply("report-only record that counts wrong", rewrite(full(reportOnly), "apply", (d) => ({ ...d, wouldDo: { archive: 0, purge: 0, dockerRemove: 0 } })), "failed", REPORT_ONLY),
  apply("report-only with no apply record", without(full(reportOnly), "apply"), "inconclusive", REPORT_ONLY),
  apply("every planned item acted on", full(applying), "passed"),
  apply("refused and timed-out items are outcomes", full(mixed(applying)), "passed"),
  apply("an unreachable hub is nothing done, reported, not a failure", full(hubDownApplying), "passed"),
  apply("an item acted on that is not in the plan", withWrite(applying, 1, (p) => ({ ...p, acted: [...(p["acted"] as string[]), "s-not-in-plan"] })), "failed"),
  apply("an item row for a run not in the plan", withWrite(applying, 1, (p) => ({ ...p, items: [...(p["items"] as unknown[]), { id: "s-not-in-plan", outcome: "archived" }] })), "failed"),
  apply("a planned item with no outcome", withWrite(applying, 1, (p) => ({ ...p, counts: { ...(p["counts"] as Record<string, number>), archived: 0 } })), "failed"),
  apply("acted ids that the counts do not match", withWrite(applying, 1, (p) => ({ ...p, acted: [] })), "failed"),
  apply("an outcome the executor does not have", withWrite(applying, 1, (p) => ({ ...p, items: (p["items"] as Record<string, unknown>[]).map((i, n) => (n === 0 ? { ...i, outcome: "deleted" } : i)) })), "failed"),
  apply("a write job beyond the plan", [...full(applying), ...full(applying).filter((e) => operationOf(e) === "hub-purge")], "failed"),
  apply("a planned batch with no result", full(applying).filter((e) => (isRead(e) || isPlanRecord(e) || WRITES.has(operationOf(e))) && operationOf(e) !== "hub-purge"), "inconclusive"),
  apply("a backlog archived in several batches", full(archiveBacklog), "passed", LARGE),
  apply("a batch of a backlog that never ran", full(archiveBacklog).filter((e) => isRead(e) || isPlanRecord(e) || operationOf(e) === "hub-archive").slice(0, -1), "inconclusive", LARGE),
  apply("an apply record that hides a refusal", rewrite(full(mixed(applying)), "apply", (d) => ({ ...d, batches: [] })), "failed"),

  reported("the report recomputed from the evidence", full(reportOnly), "passed", REPORT_ONLY),
  reported("an applied run's report", full(mixed(applying)), "passed", APPLYING),
  reported("a degraded world's report", full(runOf(DEGRADED_WORLD, parseProfile(REPORT_ONLY))), "passed"),
  reported("a report that hides the purge the hub refused", rewrite(full(reportOnly), "report", (d) => { const { purgeBlocked: _p, ...rest } = d; void _p; return rest; }), "failed", REPORT_ONLY),
  reported("a report whose headline says nothing was blocked", rewrite(full(reportOnly), "report", (d) => ({ ...d, headline: "report-only: would archive 7, purge 2 and remove 2 container(s); no findings" })), "failed", REPORT_ONLY),
  reported("a backlog report that hides how many purges the hub refused", rewrite(full(backlog), "report", (d) => ({ ...d, purgeBlocked: { ...(d["purgeBlocked"] as Record<string, unknown>), total: 1 } })), "failed", BACKLOG),
  reported("a report of runs archived early", full(archiveBacklog), "passed", LARGE),
  reported("a report that hides that the hub was over the high-water mark", rewrite(full(archiveBacklog), "report", (d) => ({ ...d, findings: [] })), "failed", LARGE),
  reported("the report not recorded", without(full(reportOnly), "report"), "inconclusive"),
  reported("a report that says nothing was archived when the executor did", rewrite(full(mixed(applying)), "report", (d) => ({ ...d, result: { ...(d["result"] as Record<string, unknown>), archived: [] } })), "failed", APPLYING),
  reported("a report missing its findings", rewrite(full(reportOnly), "report", (d) => { const { findings: _f, ...rest } = d; void _f; return rest; }), "failed", REPORT_ONLY),
  reported("a report over the record's bound", rewrite(full(reportOnly), "report", (d) => ({ ...d, padding: "x".repeat(12_000) })), "failed", REPORT_ONLY),
];

/**
 * Qualify a candidate's validators against the cases. With a baseline, the
 * old version must get at least one case wrong: a repair has to reproduce the
 * defect it fixes.
 */
export function qualifyValidators(candidate: ValidatorLookup, baseline?: ValidatorLookup): QualificationReport {
  const candidateMismatches = mismatches(candidate);
  const baselineMismatches = baseline ? mismatches(baseline) : [];
  const total = QUALIFICATION_CASES.length;
  let summary: string;
  if (candidateMismatches.length > 0) {
    summary = `candidate fails ${candidateMismatches.length} of ${total} qualification cases: ${candidateMismatches.join("; ")}`;
  } else if (baseline && baselineMismatches.length === 0) {
    summary = `the old version passes all ${total} qualification cases, so no defect is reproduced`;
  } else {
    summary = `candidate passes all ${total} qualification cases` + (baseline ? `; the old version fails ${baselineMismatches.join("; ")}` : "");
  }
  return {
    ok: candidateMismatches.length === 0 && (!baseline || baselineMismatches.length > 0),
    summary,
    candidateMismatches,
    baselineMismatches,
  };
}

function mismatches(lookup: ValidatorLookup): string[] {
  return QUALIFICATION_CASES.flatMap((c) => {
    const got = outcome(lookup, c);
    return got === c.expected ? [] : [`${c.validatorId}: ${c.name} (expected ${c.expected}, got ${got})`];
  });
}

function outcome(lookup: ValidatorLookup, c: QualificationCase): string {
  const validator = lookup(c.validatorId);
  if (validator === undefined) return "no validator";
  // The definition does not depend on the profile; a case may carry a profile that is refused, to see its validator refuse it.
  const definition = createGraph().describe(REPORT_ONLY);
  const requirementId = definition.defaultValidators.find((b) => b.validatorId === c.validatorId)!.requirementId;
  const statement = definition.requirements.find((r) => r.id === requirementId)!.statement;
  try {
    const result = validator.evaluate({ requirementId, statement, evidence: c.evidence, ...(c.config !== undefined ? { config: c.config } : {}) });
    return (result as { status: string }).status;
  } catch (err) {
    return `a throw (${err instanceof Error ? err.message : String(err)})`;
  }
}

