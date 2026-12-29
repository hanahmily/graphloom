// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The apply record and the report, both pure functions of the observations, the plan, the profile and what the
 * write executors reported. They are recorded through the record executor, which carries at most 12,000 bytes,
 * so each stays under MAX_RECORD_BYTES: lists are cut (and the cut counted) before anything is left out silently.
 */
import { GIB, MAX_PURGE_BATCH, MAX_RECORD_BYTES } from "./constants.js";
import { retainedOf, type Observations } from "./observations.js";
import { bytesOf, notPreviewedText, purgePreviewOf, type Finding, type Plan } from "./plan.js";
import type { Profile } from "./profile.js";
import { outcomesOf, type Batch, type WriteResult } from "./writes.js";

export const REPORT_ONLY_NOTE = "report-only: nothing archived, purged or removed";

/** Said once in the report beside the blocked purges: the janitor never forces, an operator may, deliberately. */
export const PURGE_BLOCKED_NOTE = "the hub refuses these purges and the janitor never forces; an operator who has looked can run `graphloom hub purge <id> --force` deliberately";

/** No cut: what was acted on, and what has an unknown outcome, is never left out of the report while it fits. */
const WHOLE = Number.POSITIVE_INFINITY;

export interface PlannedCounts { archive: number; purge: number; dockerRemove: number }
const plannedOf = (plan: Plan): PlannedCounts => ({ archive: plan.archive.length, purge: plan.purge.length, dockerRemove: plan.dockerRemove.length });

/** What the apply stage records (label `apply`). */
export function applyRecord(plan: Plan, profile: Profile, batches: readonly Batch[], results: readonly WriteResult[]): Record<string, unknown> {
  if (!profile.apply) return { mode: "report-only", note: REPORT_ONLY_NOTE, wouldDo: plannedOf(plan) };
  // The problem's text is whole while the record fits: a run may have 22 batches, all with the same long one. The report carries it too.
  const build = (chars: number): Record<string, unknown> => ({
    mode: "applied",
    planned: plannedOf(plan),
    batches: results.map((result, i) => ({
      operation: result.operation,
      size: batches[i]?.ids.length ?? 0,
      counts: result.counts,
      acted: result.acted.length,
      unknown: result.unknown.length,
      ...(result.unreliable !== undefined ? { unreliable: result.unreliable.length > chars ? `${result.unreliable.slice(0, chars)}…` : result.unreliable } : {}),
    })),
  });
  return [WHOLE, 120, 40].map(build).find((record) => bytesOf(record) <= MAX_RECORD_BYTES) ?? build(0);
}

export interface QueueFigures { retained: number; highWater?: number; afterwards: number }

/** How many submissions the hub retains against the profile's high-water mark (when it sets one), and where this run leaves it. What the hub holds at most is the hub's own to say (`graphloom hub status`). */
export function queueOf(obs: Observations, profile: Profile, removed: number): QueueFigures | undefined {
  const retained = retainedOf(obs.hub);
  if (retained === undefined) return undefined;
  const highWater = profile.history.highWaterSubmissions;
  return { retained, ...(highWater !== undefined ? { highWater } : {}), afterwards: Math.max(0, retained - removed) };
}

const gib = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`;

/**
 * What the hub's run files take on the disk, and how many archived runs are not purged yet, whatever their age (of them, how many
 * the hub refused to purge the last time). Each measure stops at a time limit: `bytes` is what the `measured` directories take,
 * `aboutBytes` what all of them take at the same average. The sizes are from before this run
 * `archived` and `purged` any, the count from after.
 */
export function runFilesOf(obs: Observations, archived: number, purged: number): Record<string, unknown> | undefined {
  const files = obs.disk.runFiles;
  const unpurged = obs.inventories.purge?.unpurged;
  if (files === undefined && unpurged === undefined) return undefined;
  const about = (part: { bytes: number; measured: number }, all: number): number | undefined => (part.measured > 0 && part.measured < all ? Math.round(part.bytes / part.measured * all) : undefined);
  const texts: string[] = [];
  const figures: Record<string, unknown> = {};
  if (files?.ok === false) texts.push(`the run files could not be measured: ${files.problem}`);
  if (files?.ok === true) {
    const { bytes, runs, measured, complete, worktrees } = files;
    const all = complete ? undefined : about(files, runs);
    texts.push(complete ? `${gib(bytes)} in ${measured} run directories`
      : measured === 0 ? `the run files were not measured in time (${runs} run directories)`
      : `at least ${gib(bytes)} in the ${measured} of ${runs} run directories measured in time${all !== undefined ? `, about ${gib(all)} in all` : ""}`);
    Object.assign(figures, { bytes, runs, measured, complete, ...(all !== undefined ? { aboutBytes: all } : {}) });
    if (worktrees !== undefined && worktrees.count > 0) {
      const trees = about(worktrees, worktrees.count);
      texts.push(worktrees.measured === 0 ? `${worktrees.count} worktrees, not measured in time`
        : trees === undefined ? `${gib(worktrees.bytes)} in ${worktrees.count} worktrees`
        : `about ${gib(trees)} in ${worktrees.count} worktrees (${worktrees.measured} measured)`);
      figures["worktrees"] = { ...worktrees, ...(trees !== undefined ? { aboutBytes: trees } : {}) };
    }
    // They often take more than the run directories, so a figure without them says so.
    if (worktrees === undefined) texts.push("the runs' worktrees, which come on top, were not measured");
  }
  if (purged > 0 && texts.length > 0) texts.push("measured before this run's purges");
  if (unpurged !== undefined) {
    const left = Math.max(0, unpurged.total + archived - purged);
    texts.push(`${left} archived run(s) not purged${unpurged.refused > 0 ? `; the hub had refused to purge ${unpurged.refused} before this run${unpurged.reasons.length > 0 ? ` (${unpurged.reasons.map((r) => `${r.count}: ${r.reason}`).join("; ")})` : ""}` : ""}`);
    Object.assign(figures, { notPurged: left, refusedBefore: unpurged.refused, ...(unpurged.reasons.length > 0 ? { refusedReasons: unpurged.reasons } : {}) });
  }
  return { text: texts.join("; "), ...figures };
}

const LIST_LIMITS = [200, 50, 25, 10, 5, 0] as const;
/** How many archived ids, and purged ones of more than a batch, the report keeps when a large run's do not all fit. */
const ARCHIVED_LIMITS = [250, 200, 150, 100, 50, 25, 10, 0] as const;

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
  const runFiles = runFilesOf(obs, archivedCount, outcomes.acted["hub-purge"].length);
  const queue = queueOf(obs, profile, applied ? archivedCount : planned.archive);
  // The plan's last `archiveEarly` archives are the ones taken before their configured age.
  const earlyIds = new Set(plan.archive.slice(plan.archive.length - (plan.archiveEarly ?? 0)).map((i) => i.id));
  const early = applied ? outcomes.acted["hub-archive"].filter((id) => earlyIds.has(id)).length : earlyIds.size;
  const earlyText = early > 0 ? ` (${early} early)` : "";
  const nothingHappened = applied && results.every((r) => Object.values(r.counts).reduce((a, b) => a + b, 0) === (r.counts["notAttempted"] ?? 0));

  const previews = purgePreviewOf(obs, profile);
  const blocked = previews.blocked;
  const codes = [...new Set(plan.findings.map((f) => f.code))];
  const findingsText = codes.length === 0 ? "no findings" : `findings: ${codes.slice(0, 5).join(", ")}${codes.length > 5 ? `, +${codes.length - 5} more` : ""}`;
  const blockedText = blocked.length > 0 ? `; ${blocked.length} purge(s) blocked by the hub` : "";
  const headline = !applied
    ? `report-only: would archive ${planned.archive}${earlyText}, purge ${planned.purge} and remove ${planned.dockerRemove} container(s)${blockedText}; ${findingsText}`
    : results.length === 0
      ? `apply on, nothing planned${blockedText}; ${findingsText}`
      : `applied: archived ${archivedCount}${earlyText}, purged ${outcomes.acted["hub-purge"].length}, removed ${outcomes.acted["docker-remove"].length} container(s)${nothingHappened ? " (nothing happened: nothing was attempted)" : ""}; ${outcomes.unknown.length} unknown, ${outcomes.refused.length} refused, ${outcomes.failed.length} failed${blockedText}; ${findingsText}`;

  /**
   * `limit` cuts the informational lists (blocked purges, the ids a report-only run would act on, refusals and failures: their
   * counts stay); `archived` cuts the list of archived ids, `purged` that of the purged ones, and `acted` the lists of what was purged,
   * removed or has an unknown outcome: each is WHOLE until the ones before it are cut.
   */
  const build = (limit: number, keep: { findings: number; notes: number }, archived = WHOLE, acted = WHOLE, purged = WHOLE): Record<string, unknown> => {
    const cut: Record<string, number> = {};
    const base: Record<string, unknown> = {
      ...(plan.observedAt !== undefined ? { observedAt: plan.observedAt } : {}),
      mode: applied ? "applied" : "report-only",
      headline,
      hub: { reachable: obs.hub.reachable, ...(obs.hub.problem !== undefined ? { problem: obs.hub.problem } : {}) },
      findings: limited<Finding>(plan.findings, keep.findings, cut, "findings"),
      candidates: plan.candidates,
      planned: { ...planned, ...(earlyIds.size > 0 ? { archiveEarly: earlyIds.size } : {}) },
      ...(queue !== undefined ? { queue } : {}),
      ...(runFiles !== undefined ? { runFiles } : {}),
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
        archived: limited(outcomes.acted["hub-archive"], archived, cut, "result.archived"),
        purged: limited(outcomes.acted["hub-purge"], Math.min(acted, purged), cut, "result.purged"),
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
      base["actedCut"] = "the report could not hold every id that was acted on or whose outcome is unknown: the executors' acted and unknown lists in the run's evidence are whole";
    }
    if (Object.keys(cut).length > 0) base["cut"] = cut;
    return base;
  };

  const all = { findings: plan.findings.length, notes: plan.notes.length };
  const fits = (report: Record<string, unknown>): boolean => bytesOf(report) <= MAX_RECORD_BYTES;
  // 1. Cut the informational lists first (their counts stay), acted ids whole.
  for (const limit of LIST_LIMITS) {
    const report = build(limit, all);
    if (fits(report)) return report;
  }
  // 2. A large run's archived ids alone are over the record: keep what fits of them beside the findings and notes, and a few of the
  //    refusals. An archive keeps the run's files, and the plan's records and the executors' lists have every id.
  for (const limit of [10, 0]) {
    for (const archived of ARCHIVED_LIMITS) {
      const report = build(limit, all, archived);
      if (archived < archivedCount && fits(report)) return report;
    }
  }
  // So are more than a batch of purged ids: a few of each list then, never fewer purged ones than a batch.
  const purgedCount = outcomes.acted["hub-purge"].length;
  const purgedLimit = purgedCount > MAX_PURGE_BATCH ? MAX_PURGE_BATCH : WHOLE;
  if (purgedCount > MAX_PURGE_BATCH) {
    for (const limit of [10, 0]) {
      for (const kept of ARCHIVED_LIMITS.filter((n) => n < Math.max(archivedCount, purgedCount) && n >= MAX_PURGE_BATCH)) {
        const report = build(limit, all, kept, WHOLE, kept);
        if (fits(report)) return report;
      }
    }
  }
  // 3. Findings and notes alone are too long: keep their heads, still with every purged (of a large run a batch), removed and unknown id.
  for (const keep of [{ findings: 10, notes: 6 }, { findings: 5, notes: 3 }, { findings: 0, notes: 0 }]) {
    const report = build(0, keep, 0, WHOLE, purgedLimit);
    if (fits(report)) return report;
  }
  // 4. Only now cut those, and say so in the report (`actedCut`).
  for (const acted of LIST_LIMITS) {
    const report = build(0, { findings: 0, notes: 0 }, 0, acted);
    if (fits(report)) return report;
  }
  return build(0, { findings: 0, notes: 0 }, 0, 0);
}
