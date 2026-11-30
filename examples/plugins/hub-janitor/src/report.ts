// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The apply record and the report, both pure functions of the observations, the plan, the profile and what the
 * write executors reported. They are recorded through the record executor, which carries at most 12,000 bytes,
 * so each stays under MAX_RECORD_BYTES: lists are cut (and the cut counted) before anything is left out silently.
 */
import { HUB_QUEUE_CAP, MAX_RECORD_BYTES } from "./constants.js";
import type { Observations } from "./observations.js";
import { bytesOf, notPreviewedText, purgePreviewOf, type Finding, type Plan } from "./plan.js";
import type { Profile } from "./profile.js";
import { outcomesOf, type Batch, type WriteResult } from "./writes.js";

export const REPORT_ONLY_NOTE = "report-only: nothing archived, purged or removed";

/** Said once in the report beside the blocked purges: the janitor never forces, an operator may, deliberately. */
export const PURGE_BLOCKED_NOTE = "the hub refuses these purges and the janitor never forces; an operator who has looked can run `graphloom hub purge <id> --force` deliberately";

export interface PlannedCounts { archive: number; purge: number; dockerRemove: number }
const plannedOf = (plan: Plan): PlannedCounts => ({ archive: plan.archive.length, purge: plan.purge.length, dockerRemove: plan.dockerRemove.length });

/** What the apply stage records (label `apply`). */
export function applyRecord(plan: Plan, profile: Profile, batches: readonly Batch[], results: readonly WriteResult[]): Record<string, unknown> {
  if (!profile.apply) return { mode: "report-only", note: REPORT_ONLY_NOTE, wouldDo: plannedOf(plan) };
  return {
    mode: "applied",
    planned: plannedOf(plan),
    batches: results.map((result, i) => ({
      operation: result.operation,
      size: batches[i]?.ids.length ?? 0,
      counts: result.counts,
      acted: result.acted.length,
      unknown: result.unknown.length,
      ...(result.unreliable !== undefined ? { unreliable: result.unreliable } : {}),
    })),
  };
}

export interface QueueFigures { retained: number; cap: number; headroom: number; afterwards: number }

/** How full the hub's queue is: retained submissions against the 10,000 the hub holds, and where this run leaves it. */
export function queueOf(obs: Observations, removed: number): QueueFigures | undefined {
  if (obs.hub.counts === undefined) return undefined;
  const retained = Object.values(obs.hub.counts).reduce((a, b) => a + b, 0);
  return { retained, cap: HUB_QUEUE_CAP, headroom: HUB_QUEUE_CAP - retained, afterwards: Math.max(0, retained - removed) };
}

const LIST_LIMITS = [200, 50, 25, 10, 5, 0] as const;

/** No cut: what was acted on, and what has an unknown outcome, is never left out of the report while it fits. */
const WHOLE = Number.POSITIVE_INFINITY;

function limited<T>(list: readonly T[], limit: number, cut: Record<string, number>, name: string): T[] {
  if (list.length > limit) cut[name] = list.length - limit;
  return list.slice(0, limit);
}

/** The report (label `report`). `results` are the parsed write results in batch order; empty in a report-only run. */
export function buildReport(obs: Observations, plan: Plan, profile: Profile, results: readonly WriteResult[]): Record<string, unknown> {
  const applied = profile.apply;
  const outcomes = outcomesOf(results);
  const planned = plannedOf(plan);
  const archivedCount = outcomes.acted["hub-archive"].length;
  const queue = queueOf(obs, applied ? archivedCount : planned.archive);
  const nothingHappened = applied && results.every((r) => Object.values(r.counts).reduce((a, b) => a + b, 0) === (r.counts["notAttempted"] ?? 0));

  const previews = purgePreviewOf(obs, profile);
  const blocked = previews.blocked;
  const codes = [...new Set(plan.findings.map((f) => f.code))];
  const findingsText = codes.length === 0 ? "no findings" : `findings: ${codes.slice(0, 5).join(", ")}${codes.length > 5 ? `, +${codes.length - 5} more` : ""}`;
  const blockedText = blocked.length > 0 ? `; ${blocked.length} purge(s) blocked by the hub` : "";
  const headline = !applied
    ? `report-only: would archive ${planned.archive}, purge ${planned.purge} and remove ${planned.dockerRemove} container(s)${blockedText}; ${findingsText}`
    : results.length === 0
      ? `apply on, nothing planned${blockedText}; ${findingsText}`
      : `applied: archived ${archivedCount}, purged ${outcomes.acted["hub-purge"].length}, removed ${outcomes.acted["docker-remove"].length} container(s)${nothingHappened ? " (nothing happened: nothing was attempted)" : ""}; ${outcomes.unknown.length} unknown, ${outcomes.refused.length} refused, ${outcomes.failed.length} failed${blockedText}; ${findingsText}`;

  /**
   * `limit` cuts the informational lists (blocked purges, the ids a report-only run would act on, refusals and failures: their
   * counts stay); `acted` cuts the lists of what was archived, purged, removed or has an unknown outcome, and is WHOLE until
   * nothing informational is left to cut.
   */
  const build = (limit: number, keep: { findings: number; notes: number }, acted = WHOLE): Record<string, unknown> => {
    const cut: Record<string, number> = {};
    const base: Record<string, unknown> = {
      ...(plan.observedAt !== undefined ? { observedAt: plan.observedAt } : {}),
      mode: applied ? "applied" : "report-only",
      headline,
      hub: { reachable: obs.hub.reachable, ...(obs.hub.problem !== undefined ? { problem: obs.hub.problem } : {}) },
      findings: limited<Finding>(plan.findings, keep.findings, cut, "findings"),
      candidates: plan.candidates,
      planned,
      ...(queue !== undefined ? { queue } : {}),
    };
    if (blocked.length > 0) {
      base["purgeBlocked"] = {
        total: blocked.length,
        note: PURGE_BLOCKED_NOTE,
        items: limited(blocked.map((b) => ({ id: b.id, reason: b.reason.length > 120 ? `${b.reason.slice(0, 119)}…` : b.reason })), limit, cut, "purgeBlocked.items"),
      };
    }
    if (previews.notPreviewed > 0) base["purgeNotPreviewed"] = { count: previews.notPreviewed, note: notPreviewedText(previews.notPreviewed) };
    if (!applied) {
      base["wouldDo"] = {
        archive: limited(plan.archive.map((i) => i.id), limit, cut, "wouldDo.archive"),
        purge: limited(plan.purge.map((i) => i.id), limit, cut, "wouldDo.purge"),
        dockerRemove: limited(plan.dockerRemove, limit, cut, "wouldDo.dockerRemove"),
      };
      base["result"] = { note: REPORT_ONLY_NOTE };
    } else {
      base["result"] = {
        archived: limited(outcomes.acted["hub-archive"], acted, cut, "result.archived"),
        purged: limited(outcomes.acted["hub-purge"], acted, cut, "result.purged"),
        removed: limited(outcomes.acted["docker-remove"], acted, cut, "result.removed"),
        unknown: limited(outcomes.unknown, acted, cut, "result.unknown"),
        refused: limited(outcomes.refused, limit, cut, "result.refused"),
        failed: limited(outcomes.failed, limit, cut, "result.failed"),
        already: outcomes.already,
        notAttempted: outcomes.notAttempted,
        bytesFreed: outcomes.bytesFreed,
        ...(outcomes.unreliable.length > 0 ? { unreliable: outcomes.unreliable.slice(0, 5) } : {}),
        ...(outcomes.rowsCut ? { evidenceCut: "an executor cut its per-item rows; the acted and unknown lists and the counts are whole, and no outcome is inferred from a missing row" } : {}),
      };
    }
    base["notes"] = limited(plan.notes, keep.notes, cut, "notes");
    if (Object.keys(cut).some((k) => k.startsWith("result.") && ["result.archived", "result.purged", "result.removed", "result.unknown"].includes(k))) {
      base["actedCut"] = "the report could not hold every id that was acted on or whose outcome is unknown, even with every other list emptied: the executors' acted and unknown lists in the run's evidence are whole";
    }
    if (Object.keys(cut).length > 0) base["cut"] = cut;
    return base;
  };

  // 1. Cut the informational lists first (their counts stay), acted ids whole.
  for (const limit of LIST_LIMITS) {
    const report = build(limit, { findings: plan.findings.length, notes: plan.notes.length });
    if (bytesOf(report) <= MAX_RECORD_BYTES) return report;
  }
  // 2. Findings and notes alone are too long: keep their heads, still with every acted id.
  for (const keep of [{ findings: 10, notes: 6 }, { findings: 5, notes: 3 }, { findings: 0, notes: 0 }]) {
    const report = build(0, keep);
    if (bytesOf(report) <= MAX_RECORD_BYTES) return report;
  }
  // 3. Only now cut the acted lists, and say so in the report (`actedCut`).
  for (const acted of LIST_LIMITS) {
    const report = build(0, { findings: 0, notes: 0 }, acted);
    if (bytesOf(report) <= MAX_RECORD_BYTES) return report;
  }
  return build(0, { findings: 0, notes: 0 }, 0);
}
