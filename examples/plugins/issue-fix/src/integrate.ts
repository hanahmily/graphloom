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
import type { ContextDocument } from "./context.js";
import type { DecisionRecord } from "./decision-record.js";
import { clip } from "./review-common.js";

/** The resolver's result contract. */
export const RESOLUTION_CONTRACT = "integration-resolution-v1";
/** The question an integration the graph cannot settle asks the operator (`StopSpec.question`). */
export const INTEGRATION_QUESTION = "integration-conflict";
/** Moves of the base in one run; after the last, Integrate delivers on the base it last integrated onto. */
export const MAX_BASE_MOVES = 3;
/** Resolver jobs for one conflicted move before the conflict goes back to Fix, or to the operator. */
export const MAX_RESOLUTIONS = 2;

const str = { type: "string" };
const strict = (properties: Record<string, unknown>, optional: string[] = []) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties).filter((k) => !optional.includes(k)),
  properties,
});

export const RESOLUTION_SCHEMA = JSON.stringify(
  strict(
    {
      status: { type: "string", enum: ["resolved", "unresolvable"] },
      summary: str,
      files: { type: "array", items: strict({ path: str, resolution: str }) },
      question: str,
    },
    ["question"],
  ),
);

export interface Resolution {
  status: "resolved" | "unresolvable";
  summary: string;
  files: Array<{ path: string; resolution: string }>;
  question?: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The resolver's answer, or why it cannot be read. */
export function parseResolution(output: unknown): Resolution | { problem: string } {
  const o = object(output);
  if (o === undefined) return { problem: "the resolver returned no result" };
  if (o.status !== "resolved" && o.status !== "unresolvable") return { problem: "the resolver's status is neither resolved nor unresolvable" };
  const files = (Array.isArray(o.files) ? o.files : []).flatMap((f) => {
    const x = object(f);
    return x !== undefined && typeof x.path === "string" ? [{ path: x.path, resolution: typeof x.resolution === "string" ? x.resolution : "" }] : [];
  });
  return {
    status: o.status,
    summary: typeof o.summary === "string" ? o.summary : "",
    files,
    ...(typeof o.question === "string" && o.question.trim() !== "" ? { question: o.question.trim() } : {}),
  };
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

/** How many times the run's base moved. */
export const baseMoves = (evidence: readonly EvidenceRecord[]): number => refreshes(evidence).filter((r) => r.payload.moved).length;

/** A conflict marker git leaves: a line opening or closing a conflict (`<<<<<<< ours`, `>>>>>>> theirs`). */
const MARKER = /^(?:<{7}|>{7})(?: |$)/m;
export const hasConflictMarkers = (text: string): boolean => MARKER.test(text);

/** Where a refresh read its base from, for messages: `origin/main`, the clone's HEAD, or the task's base. */
export function sourceName(r: Pick<BaseRefreshRecord, "remote" | "branch" | "source">): string {
  return r.remote !== undefined && r.branch !== undefined ? `${r.remote}/${r.branch}` : r.source === "local" ? "the clone's checked-out HEAD" : "the task's base";
}

const short = (commit: string): string => commit.slice(0, 12);

/** The incoming commits a refresh found, one line each, bounded. */
export function incomingLines(r: BaseRefreshRecord, max = 20): string[] {
  const shown = r.incoming.slice(0, max).map((c) => `${short(c.commit)} ${c.subject}`);
  return r.incomingTotal > shown.length ? [...shown, `(and ${r.incomingTotal - shown.length} more)`] : shown;
}

/**
 * The resolver's assignment: the issue, the run's decision record and the commits the new base brought, then every
 * conflicted file with both sides' diffs from the old base. It resolves the markers as the implementer would, keeping
 * both sides' intent, or says it cannot with the question a maintainer would have to answer.
 */
export function resolutionInstruction(args: {
  project: string;
  issue: string;
  issueTitle: string;
  record: DecisionRecord;
  refresh: BaseRefreshRecord;
  context?: ContextDocument[];
  /** Why the resolver runs again: files that still hold markers, or its last result that could not be read. */
  retry?: string[];
}): string {
  const { refresh } = args;
  const conflicted = refresh.conflicts.map((c) => c.path);
  const more = refresh.conflictTotal > refresh.conflicts.length ? ` (and ${refresh.conflictTotal - refresh.conflicts.length} more files git lists with conflict markers)` : "";
  return [
    ...(args.retry !== undefined && args.retry.length > 0 ? ["Your last resolution did not settle the integration:", ...args.retry.map((r) => `- ${r}`), ""] : []),
    `You work in ${args.project}. The change below fixes ${args.issue} (${args.issueTitle}). It was reviewed and checked on ${short(refresh.previous)}; since then ${sourceName(refresh)} moved to ${short(refresh.head)}, and the run carried the change onto it.`,
    `Git could not carry ${conflicted.length === 1 ? "one file" : `${conflicted.length} files`} over: ${conflicted.join(", ")}${more}. Each holds both sides between conflict markers in the working tree.`,
    "",
    "Resolve every conflict as the change's implementer would: keep the intent of both sides, the change's fix and what the new base changed. Do not drop the other side's work to make the change apply, and do not rewrite more than the conflicts need. Leave no conflict marker. Do not commit, push or create branches; edit only the conflicted files.",
    "If a conflict cannot be resolved with confidence (both sides change the same behaviour in incompatible ways, or keeping both needs a design decision), change nothing more and return status unresolvable with the question a maintainer must answer.",
    "",
    `The commits ${sourceName(refresh)} brought (newest first):`,
    ...incomingLines(refresh).map((l) => `- ${l}`),
    "",
    "The change's decision record:",
    JSON.stringify({ title: args.record.title, change: args.record.change, summary: args.record.summary, decisions: args.record.decisions, test: args.record.test }, null, 2),
    ...(args.context !== undefined && args.context.length > 0 ? ["", `The documents the issue defers to: ${args.context.map((d) => d.name).join(", ")} (read them when a conflict touches what they decide).`] : []),
    "",
    "Both sides of each conflict, as diffs from the base the change was written on:",
    ...refresh.conflicts.flatMap((c) => ["", `### ${c.path}`, "The change:", "```diff", c.ours || "(the change deleted the file)", "```", `What ${sourceName(refresh)} changed:`, "```diff", c.theirs, "```"]),
    "",
    `Return the ${RESOLUTION_CONTRACT} result: status (resolved or unresolvable), summary (what you kept from each side), files (each conflicted file with how you resolved it) and, when unresolvable, question.`,
  ].join("\n");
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
