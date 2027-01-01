// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What one aspect's sweep is given of the earlier heads' findings (design §9.3): the open ones that can be judged on this head,
 * re-anchored to its patch; the ones settled without a model (the file is no longer in the change, or it lies outside this review's
 * scope); and the places where a new comment is suppressed, because an earlier finding, open, drafted or closed, already covers them.
 *
 * A drafted finding (an earlier run drafted it and did not post it) is given to its aspect's first pass like an open one, with what
 * its draft recorded, so that when it still holds it is drafted again under its id. One that cannot be judged on this head (its file
 * left the change or lies outside the scope, or it records no claim) is neither given nor settled: it was never raised, so nothing is
 * said of it, and it stays drafted in the ledger. One linked into another aspect's entry that was posted is covered by the posted one:
 * it only suppresses its place.
 *
 * One the last review of this same head (`head`) left open is marked so: nothing was pushed since, so it is never `fixed`, only kept open or refuted.
 */
import { isAspect, type Aspect } from "./kit/aspects.js";
import { LEAD_KINDS, type LeadKind } from "./kit/leads.js";
import { aspectOfItem, reanchor, type PriorItem, type PriorRegistry } from "./prior.js";
import type { DraftedPrior, PriorFinding, PriorOutcome } from "./review.js";
import type { PullFile } from "./kit/snapshot.js";

export interface AspectPrior {
  /** The findings the first pass judges. */
  given: PriorFinding[];
  /** The findings settled without the sweep: `fixed` (their file left the change) or `open` (carried, not re-checked). */
  settled: PriorOutcome[];
  /** Where a new comment is left out: closed findings and the judged ones, at their place on this head. */
  suppress: Array<{ path: string; side: "RIGHT" | "LEFT"; start: number; end: number }>;
}

const at = (i: PriorItem): { path: string; side: "RIGHT" | "LEFT"; line: number; endLine: number } => ({ path: i.path ?? "", side: i.side ?? "RIGHT", line: i.line ?? 1, endLine: i.endLine ?? i.line ?? 1 });

export function aspectPrior(registry: PriorRegistry, aspect: Aspect, files: readonly PullFile[], scope: ReadonlySet<string>, head?: string): AspectPrior {
  const out: AspectPrior = { given: [], settled: [], suppress: [] };
  for (const item of registry.items) {
    if (item.origin !== "round2" || item.path === undefined) continue;
    const where = reanchor(item, files);
    const drafted = item.status === "drafted";
    if (item.status !== "open" && !drafted) {
      // A closed finding is never raised again: a new comment over its place is dropped.
      if (where.state === "found") out.suppress.push({ path: item.path, side: item.side ?? "RIGHT", start: where.line, end: where.endLine });
      continue;
    }
    if (aspectOfItem(item) !== aspect) {
      if (where.state === "found") out.suppress.push({ path: item.path, side: item.side ?? "RIGHT", start: where.line, end: where.endLine });
      continue;
    }
    const base = at(item);
    // Linked into an entry that was posted: the posted one stands for it (re-checked, listed and counted as that one), so it is never posted on its own.
    const by = drafted && item.drafted?.linkedTo !== undefined ? registry.items.find((x) => x.id === item.drafted!.linkedTo) : undefined;
    if (by !== undefined && by.status !== "drafted") {
      if (where.state === "found") out.suppress.push({ path: item.path, side: base.side, start: where.line, end: where.endLine });
      continue;
    }
    if (drafted) {
      // Never raised: judged only where it can be, and otherwise left as it is.
      if (where.state === "gone" || (item.text ?? "").trim() === "" || !scope.has(item.path)) {
        if (where.state === "found") out.suppress.push({ path: item.path, side: base.side, start: where.line, end: where.endLine });
        continue;
      }
    } else if (where.state === "gone") {
      out.settled.push({ id: item.id, status: "fixed", how: "gone", reason: "its file is no longer changed by the pull request", ...base, outdated: false });
      continue;
    }
    // A finding with no recorded claim (a 0.21 ledger kept the text only for a compacted item) cannot be judged by a reviewer, and its `fixed` could close it unchecked: it stays open.
    if ((item.text ?? "").trim() === "") {
      out.settled.push({ id: item.id, status: "open", how: "carried", reason: "not re-checked: no recorded claim", ...base, outdated: false });
      continue;
    }
    if (!scope.has(item.path)) {
      out.settled.push({ id: item.id, status: "open", how: "carried", reason: "its file is outside this review's scope, so it was not re-checked", ...base, outdated: false });
      continue;
    }
    const line = where.state === "found" ? where.line : base.line;
    const endLine = where.state === "found" ? where.endLine : base.endLine;
    if (where.state === "found") out.suppress.push({ path: item.path, side: base.side, start: line, end: endLine });
    out.given.push({ id: item.id, path: item.path, side: base.side, startLine: line, endLine, outdated: where.state === "outdated", severity: (item.severity as PriorFinding["severity"] | undefined) ?? "P2", kind: (item.kind as PriorFinding["kind"] | undefined) ?? "behavioral", text: item.text ?? "", ...(!drafted && head !== undefined && item.history.at(-1)?.head === head ? { sameHead: true as const } : {}), ...(drafted ? { drafted: draftedPrior(item) } : {}) });
  }
  return out;
}

const isLeadKind = (v: unknown): v is LeadKind => typeof v === "string" && (LEAD_KINDS as readonly string[]).includes(v);

/** What a drafted finding's sweep needs of its draft: the head it was drafted on, its proof, the aspect it declared and its lead. */
function draftedPrior(item: PriorItem): DraftedPrior {
  const d = item.drafted ?? {};
  return {
    head: item.head,
    ...(d.proof !== undefined ? { proof: d.proof } : {}),
    ...(d.proofHead !== undefined ? { proofHead: d.proofHead } : {}),
    ...(d.repro !== undefined ? { repro: d.repro } : {}),
    ...(isAspect(d.declared) ? { aspect: d.declared } : {}),
    ...(d.lead !== undefined && isLeadKind(d.leadKind) ? { lead: d.lead, leadKind: d.leadKind } : {}),
  };
}
