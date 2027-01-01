// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Integrate (docs/design-issue-fix-graph.md, "Integrate"): after Review accepted the change, the run's base is
 * refreshed from where it came from (the controller's `refresh_base`, which fetches outside every confined job) and
 * the change is carried onto the new head. A conflict goes to a resolver that resolves it as the implementer would;
 * Fix's and Review's checks are then earned again on the integrated change, and Integrate is accepted when the change
 * sits on what the latest refresh found. This module holds the pure parts: reading the refresh records, the resolver's
 * contract and assignment, the validator, and the pull request's line.
 */

import { BASE_REFRESH_SCHEMA, type BaseRefreshRecord, type EvidenceRecord, type ValidationInput, type ValidationResult, type Validator } from "@graphloom/sdk";
import { FIX_STAGE, INTEGRATE_STAGE } from "./constants.js";
import type { DecisionRecord } from "./decision-record.js";
import { clip } from "./review-common.js";
import { hasConflictMarkers, incomingLines, resolutionAssignment, sourceName } from "./kit/integration.js";
import { CONTROLLER_RED, RUN_DISCIPLINE } from "./prompts.js";
import { changelogStep, type ChangelogStep } from "./kit/changelog.js";
import { commandRuns } from "./kit/evidence.js";
import { FIX_COMMAND } from "./kit/fixconstants.js";

// The resolver's contract, conflict markers and how a base's source is named are the review kit's
// (kit/integration.ts), which pr-maintain shares.
export { hasConflictMarkers, incomingLines, INTEGRATION_QUESTION, parseResolution, RESOLUTION_CONTRACT, RESOLUTION_SCHEMA, sourceName, type Resolution } from "./kit/integration.js";

/** Moves of the base in one run; after the last, Integrate delivers on the base it last integrated onto. */
export const MAX_BASE_MOVES = 3;
/** Resolver jobs for one conflicted move before the conflict goes back to Fix, or to the operator. */
export const MAX_RESOLUTIONS = 2;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** One `refresh_base` record of Integrate, where it sits in the evidence. */
export interface Refresh {
  record: EvidenceRecord;
  payload: BaseRefreshRecord;
  index: number;
}

/** Integrate's refresh records, oldest first. */
export function refreshes(evidence: readonly EvidenceRecord[]): Refresh[] {
  const out: Refresh[] = [];
  evidence.forEach((record, index) => {
    const payload = object(record.payload);
    if (payload?.schema === BASE_REFRESH_SCHEMA && payload.stageId === INTEGRATE_STAGE) out.push({ record, payload: payload as unknown as BaseRefreshRecord, index });
  });
  return out;
}

/**
 * The candidates GraphLoom made by carrying the change onto a moved base: a move's own, and one a resolver made from it
 * before any implementer ran again (its refresh after the resolution names it). The change on them was reviewed already.
 */
export function integratedCandidates(evidence: readonly EvidenceRecord[]): string[] {
  const out = new Set<string>();
  let lastMove: number | undefined;
  for (const r of refreshes(evidence)) {
    if (r.payload.moved) lastMove = r.index;
    if (lastMove === undefined || r.record.candidateDigest === undefined) continue;
    const since = evidence.slice(lastMove + 1, r.index);
    const implemented = since.some((e) => {
      const p = object(object(e.payload)?.producer);
      return p?.stageId === FIX_STAGE && p.purpose === "work";
    });
    if (!implemented) out.add(r.record.candidateDigest);
  }
  return [...out];
}

/**
 * The changelog after the latest move of the base (docs/design-issue-fix-graph.md, "The changelog after an integration"):
 * the review kit's step (kit/changelog.ts) on what the move left. The change's entries are the move's own diff of the
 * changelog when it conflicted (and that diff is whole), else Fix's last changelog diff before the move; the base's are
 * the move's diff when it conflicted. Undefined without a changelog or a move, or once Fix worked on the change after the
 * move: Fix's own changelog check then covers it. `resolved`: someone else settled the changelog's conflict, so a merge
 * that does not apply only checks the result.
 */
export function changelogAfterMove(evidence: readonly EvidenceRecord[], path: string | undefined, digest: string | undefined, resolved = false): { move: Refresh; conflicted: boolean; step: ChangelogStep } | undefined {
  if (path === undefined) return undefined;
  const move = refreshes(evidence).filter((r) => r.payload.moved).at(-1);
  if (move === undefined) return undefined;
  const since = evidence.slice(move.index + 1);
  const fixed = since.some((e) => {
    const p = object(object(e.payload)?.producer);
    return p?.stageId === FIX_STAGE && p.purpose === "work";
  });
  if (fixed) return undefined;
  const conflict = move.payload.conflicts.find((c) => c.path === path);
  const whole = conflict !== undefined && !/\n\.\.\. \(\d+ more characters\)\s*$/.test(conflict.ours);
  const before = commandRuns(evidence.slice(0, move.index), FIX_COMMAND.changesDiff).at(-1);
  const change = whole ? conflict.ours : before?.command.stdoutTail;
  // Fix's diff is the output's tail: whole only when it still starts where git's diff starts (or is empty).
  const changeComplete = whole || change === undefined || change === "" || change.startsWith("diff --git ");
  const step = changelogStep({ path, since, digest, change, changeComplete, conflicted: conflict !== undefined, resolved, ...(conflict !== undefined ? { base: conflict.theirs } : {}) });
  return { move, conflicted: conflict !== undefined, step };
}

/** The changelog's step after the latest move, a merge that does not apply taken as settled by whoever resolved it (only checked). */
export function changelogSettledStep(evidence: readonly EvidenceRecord[], path: string | undefined, digest: string | undefined): ChangelogStep | undefined {
  const first = changelogAfterMove(evidence, path, digest);
  return first?.step.kind === "not-applicable" ? changelogAfterMove(evidence, path, digest, true)?.step : first?.step;
}

/** How many times the run's base moved. */
export const baseMoves = (evidence: readonly EvidenceRecord[]): number => refreshes(evidence).filter((r) => r.payload.moved).length;

const short = (commit: string): string => commit.slice(0, 12);

/**
 * The resolver's assignment: the run's context (run-context.ts), what the implementer's record says of the change and the
 * commits the new base brought, then every conflicted file with both sides' diffs from the old base. It resolves the markers as the implementer would, keeping
 * both sides' intent, or says it cannot with the question a maintainer would have to answer.
 */
export function resolutionInstruction(args: {
  project: string;
  issue: string;
  issueTitle: string;
  record: DecisionRecord;
  refresh: BaseRefreshRecord;
  /** The run's context (run-context.ts `contextPart`). */
  context: readonly string[];
  /** Why the resolver runs again: files that still hold markers, or its last result that could not be read. */
  retry?: string[];
  /** Why the changelog's deterministic merge does not apply, when the resolver gets the changelog too. */
  changelog?: string;
}): string {
  const { refresh } = args;
  return resolutionAssignment({
    intro: `You work in ${args.project}. The change below fixes ${args.issue} (${args.issueTitle}). It was reviewed and checked on ${short(refresh.previous)}; since then ${sourceName(refresh)} moved to ${short(refresh.head)}, and the run carried the change onto it.`,
    refresh,
    about: [
      ...args.context,
      "",
      "What the implementer's decision record says of the change (its own words, unverified; the context above decides):",
      JSON.stringify({ title: args.record.title, change: args.record.change, decisions: args.record.decisions, test: args.record.test }, null, 2),
      "",
      RUN_DISCIPLINE,
      CONTROLLER_RED,
      ...(args.changelog !== undefined ? ["", `The changelog's conflict is yours too: ${args.changelog}. Keep every entry both sides added, once each, in the current (first) release section.`] : []),
    ],
    ...(args.retry !== undefined ? { retry: args.retry } : {}),
  });
}

const passed = (reason: string): ValidationResult => ({ status: "passed", reason });
const failed = (reason: string): ValidationResult => ({ status: "failed", reason });
const inconclusive = (reason: string): ValidationResult => ({ status: "inconclusive", reason });

/**
 * Integrate's requirement: the latest refresh on the current change read the base's source and the change sits on what
 * it found (unchanged, or carried over with no conflict left), or, after `MAX_BASE_MOVES` moves, on the base it last
 * moved to. When the last move conflicted, every file that conflicted was observed on the current change with no
 * conflict marker. Fix and Review being accepted on the integrated change is the controller's predecessor rule.
 */
export const integratedBase: Validator = {
  evaluate(input: ValidationInput): ValidationResult {
    const all = [...(input.history ?? []), ...input.evidence];
    const current = refreshes(input.evidence).filter((r) => r.record.candidateDigest === input.candidateDigest).at(-1);
    if (current === undefined) return inconclusive("the run's base has not been refreshed on the current change");
    const r = current.payload;
    if (r.error !== undefined) return failed(`the run's base could not be refreshed from ${sourceName(r)}: ${clip(r.error, 300)}`);
    if (r.conflictTotal > 0) return failed(`carrying the change onto ${sourceName(r)} at ${short(r.base)} left conflicts in ${r.conflicts.map((c) => c.path).join(", ")}`);
    const moves = baseMoves(all);
    if (r.behind && moves < MAX_BASE_MOVES) return failed(`${sourceName(r)} is at ${short(r.head)}, ${r.incomingTotal} commit(s) past the run's base ${short(r.base)}`);
    const lastMove = refreshes(all).filter((x) => x.payload.moved).at(-1);
    if (lastMove !== undefined && lastMove.payload.conflictTotal > 0) {
      for (const c of lastMove.payload.conflicts) {
        const seen = input.evidence.filter((e) => e.kind === "file" && object(e.payload)?.path === c.path && e.candidateDigest === input.candidateDigest).at(-1);
        if (seen === undefined) return inconclusive(`${c.path}, which the move onto ${short(lastMove.payload.base)} left conflicted, has not been observed on the current change`);
        if (hasConflictMarkers(String(object(seen.payload)?.bytes ?? ""))) return failed(`${c.path} still holds conflict markers`);
      }
    }
    const where = `${sourceName(r)} at ${short(r.base)}`;
    if (r.behind) return passed(`the change sits on ${where}, the base of the last of ${moves} integrations this run allows; ${sourceName(r)} has since moved ${r.incomingTotal} commit(s) on`);
    return passed(moves === 0 ? `the change sits on ${where}, which has not moved since the run started` : `the change sits on ${where}${r.fetchedAt !== undefined ? `, fetched ${r.fetchedAt}` : ""}, after ${moves} move(s) of the run's base`);
  },
};

/** The pull request's line on the base: where the change sits and what Integrate did to put it there. */
export function integrationLine(evidence: readonly EvidenceRecord[], candidateDigest: string | undefined): string | undefined {
  const current = refreshes(evidence).filter((r) => r.record.candidateDigest === candidateDigest).at(-1);
  if (current === undefined) return undefined;
  const r = current.payload;
  const moved = refreshes(evidence).filter((x) => x.payload.moved);
  const first = moved[0]?.payload.previous;
  const where = `${sourceName(r)} at ${short(r.base)}${r.fetchedAt !== undefined ? ` (fetched ${r.fetchedAt})` : ""}`;
  if (moved.length === 0) return `Integrated: the change sits on ${where}, which had not moved since the run started.`;
  const resolved = moved.filter((x) => x.payload.conflictTotal > 0).flatMap((x) => x.payload.conflicts.map((c) => c.path));
  const conflicts = resolved.length > 0 ? `; conflicts in ${[...new Set(resolved)].join(", ")} were resolved keeping both sides` : "";
  const behind = r.behind ? `; ${sourceName(r)} has since moved ${r.incomingTotal} commit(s) on` : "";
  return `Integrated: rebased from ${short(first ?? r.previous)} onto ${where}${conflicts}, and the checks above ran again on the integrated change${behind}.`;
}
