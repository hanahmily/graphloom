// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The ledger's `review` section after the draft (design-pr-review-split §4.1 `ledger-recorded`, §5.1, §5.2): pr-review advances only
 * its own section, by compare-and-swap from the value Fetch read, with this head, its context source, the round-1 head it counts
 * and its lead counts, and (since 1.2.0) every finding the draft holds: a confirmed or disputed one `drafted`, a dismissed one
 * `withdrawn` (design §9.1). Publish's `ledger-published` adds the review's ids and makes each posted finding `open`. A v1 ledger is
 * migrated by this first write (§5.4): the design section the migration builds is carried in, with the v1 commit's report, Q&A and
 * necessity record.
 */
import type { EnvironmentCommand, EvidenceRecord } from "@graphloom/sdk";
import { commandRuns, isObject, reportText, succeeded } from "./kit/evidence.js";
import { COMMAND } from "./kit/constants.js";
import { parseLedger } from "./kit/commands.js";
import { ledgerRead, oldValue, priorState, readBaselines, reviewLedgerWriteCommands, reviewMigrationOf, type ReviewMigration } from "./kit/ledger.js";
import { REVIEW_SCHEMA, reviewMarkdown } from "./kit/ledgerv2.js";
import type { PullRequest } from "./kit/request.js";
import type { Draft } from "./draft.js";
import { clipKeep } from "./kit/escape.js";
import { neutralize } from "./kit/post.js";
import type { PullFile } from "./kit/snapshot.js";
import { draftLedgerMeta, MAX_ITEM_TEXT } from "./publish.js";
import type { FindingProof, Repro } from "./repro.js";

/** This head's entry in the review section, before its review is posted. */
export interface ReviewHead {
  sha: string;
  base?: string;
  context: Draft["context"];
  round1: { head: string; open: number } | null;
  leads: Draft["leads"];
}

/**
 * The review section's `ledger.json` with this head recorded: the prior section's other heads kept as they were, and its findings
 * with this draft's merged in (`draftedFindings`). A finding the section holds as posted (open, fixed) or withdrawn is never
 * rewritten here: Publish records what became of a posted one.
 */
export function reviewLedgerJson(prior: unknown, head: ReviewHead, drafted: readonly DraftedFinding[] = []): string {
  const p = isObject(prior) ? prior : {};
  const heads = (Array.isArray(p.heads) ? p.heads : []).filter((h) => !(isObject(h) && h.sha === head.sha));
  const findings: unknown[] = Array.isArray(p.findings) ? [...p.findings] : [];
  for (const d of drafted) {
    const at = findings.findIndex((f) => isObject(f) && f.id === d.id);
    const status = { head: head.sha, status: d.state };
    if (at < 0) {
      findings.push({ head: head.sha, ...d, history: [status] });
      continue;
    }
    const was = findings[at] as Record<string, unknown>;
    if (was.state !== "drafted") continue;
    const history = (Array.isArray(was.history) ? was.history : []).filter((h) => !(isObject(h) && h.head === head.sha));
    findings[at] = { head: typeof was.head === "string" ? was.head : head.sha, ...d, history: [...history, status] };
  }
  return JSON.stringify({ schema: REVIEW_SCHEMA, heads: [...heads, head], findings });
}

/**
 * A finding as the Draft stage records it (design §9.1): `drafted` (confirmed or disputed: a comment, or under "Needs your
 * judgment") or `withdrawn` (dismissed), with its stable key, its place and anchor, the aspect that raised it, its kind, its final
 * priority (none when withdrawn), its text (the claim, with the verifier's corrections), and for a drafted one where the draft put
 * it, its proof, the aspect it declared and its lead.
 */
export interface DraftedFinding {
  id: string;
  origin: "round2";
  state: "drafted" | "withdrawn";
  key: string;
  path: string;
  line: number;
  endLine: number;
  side: "RIGHT" | "LEFT";
  aspect?: string;
  severity?: string;
  kind?: string;
  anchorText?: string;
  patchId?: string;
  hunk?: [number, number, number];
  text: string;
  bucket?: "comment" | "judgment";
  proof?: FindingProof;
  proofHead?: string;
  /** A proven finding's test, so a run on the same head that drafts it again shows the test that proves it. */
  repro?: Repro;
  /** The draft entry this finding is linked into (another aspect's finding on overlapping lines): it is posted, or not, with that one. */
  linkedTo?: string;
  declared?: string;
  lead?: string;
  leadKind?: string;
}

/** Every finding of the draft as the ledger records it, in id order: confirmed and disputed ones drafted, dismissed ones withdrawn. */
export function draftedFindings(draft: Pick<Draft, "head" | "comments" | "judgment" | "review"> & { held?: Draft["held"] }, files: readonly PullFile[]): DraftedFinding[] {
  const { meta, closed } = draftLedgerMeta(draft, files);
  const entries = new Map([...draft.comments, ...(draft.held ?? []), ...draft.judgment].map((e) => [e.id, e] as const));
  const inComments = new Set(draft.comments.flatMap((e) => [e.id, ...(e.linked ?? [])]));
  const linkedTo = new Map([...draft.comments, ...(draft.held ?? []), ...draft.judgment].flatMap((e) => (e.linked ?? []).map((id) => [id, e.id] as const)));
  const out: DraftedFinding[] = [];
  for (const f of draft.review.findings) {
    if (f.state === "dismissed") {
      const c = closed.find((x) => x.id === f.id);
      if (c === undefined) continue;
      const { severity: _none, ...m } = c.meta;
      out.push({ id: c.id, origin: "round2", state: "withdrawn", path: c.path, line: c.line, endLine: c.endLine, side: c.side, ...m, key: c.meta.key, text: c.text });
      continue;
    }
    const m = meta.get(f.id);
    if (m === undefined) continue;
    const e = entries.get(f.id);
    const line = e !== undefined ? (e.startLine ?? e.line) : f.startLine;
    const endLine = e !== undefined ? e.line : f.endLine;
    out.push({
      id: f.id,
      origin: "round2",
      state: "drafted",
      path: e?.path ?? f.path,
      line,
      ...m,
      key: m.key,
      endLine,
      side: e?.side ?? f.side,
      text: clipKeep(neutralize(f.content), MAX_ITEM_TEXT),
      bucket: inComments.has(f.id) ? "comment" : "judgment",
      ...(f.kind === "behavioral" && f.proof !== undefined ? { proof: f.proof, proofHead: draft.head } : {}),
      ...(f.kind === "behavioral" && f.proof?.state === "proven" && f.repro !== undefined ? { repro: f.repro } : {}),
      ...(linkedTo.has(f.id) ? { linkedTo: linkedTo.get(f.id)! } : {}),
      declared: f.aspect,
      ...(f.lead !== undefined && f.leadKind !== undefined ? { lead: f.lead, leadKind: f.leadKind } : {}),
    });
  }
  return out;
}

export const reviewHeadOf = (draft: Pick<Draft, "head" | "base" | "context" | "round1" | "leads">): ReviewHead => ({
  sha: draft.head,
  ...(draft.base !== undefined ? { base: draft.base } : {}),
  context: draft.context,
  round1: draft.round1 === null ? null : { head: draft.round1.head, open: draft.round1.open.length },
  leads: draft.leads,
});

export type ReviewLedgerWrite =
  | { state: "ready"; old: string; baseline: string; migration: ReviewMigration; json: string; parts: EnvironmentCommand[]; write: EnvironmentCommand }
  | { state: "read"; commands: EnvironmentCommand[] }
  | { state: "problem"; reason: string; refs: string[] }
  /** Another PR review advanced the review section after this run's Fetch: this run's finding ids and earlier findings are stale. */
  | { state: "stale"; reason: string; refs: string[] };

/** The write of the review section with this head, recomputed from the ledger Fetch read and the draft. */
export function reviewLedgerWrite(evidence: readonly EvidenceRecord[], pr: PullRequest, draft: Draft, files: readonly PullFile[] = []): ReviewLedgerWrite {
  const read = ledgerRead(evidence);
  if (read === undefined) return { state: "problem", reason: "the ledger value Fetch read is not in the evidence", refs: [] };
  const old = oldValue(read.ledger);
  const prior = priorState(evidence, old);
  if (prior.state === "missing") return { state: "read", commands: prior.next };
  if (prior.state === "unreadable") return { state: "problem", reason: `the prior ledger cannot be read (${prior.reason}); it is never overwritten`, refs: [prior.run.record.ref] };
  const baselines = readBaselines(read.ledger, prior, pr);
  if (baselines === undefined) return { state: "problem", reason: "the prior ledger's sections have not been read", refs: [] };
  // The review section a re-read (after "ledger moved") finds must be the one Fetch read: the draft numbers its findings on from that
  // section and judges its earlier findings, so a section another PR review advanced since makes the draft stale. Only the design
  // section may have moved (it is carried over as the ref holds it).
  const first = commandRuns(evidence, COMMAND.ledger).filter((r) => succeeded(r.command))[0];
  const fetched = first === undefined ? undefined : parseLedger(reportText(first).text);
  if (first !== undefined && fetched !== undefined && first.record.ref !== read.run.record.ref) {
    const fetchedPrior = priorState(evidence, oldValue(fetched));
    if (fetchedPrior.state === "missing") return { state: "read", commands: fetchedPrior.next };
    const was = readBaselines(fetched, fetchedPrior, pr)?.review;
    if (was !== baselines.review) return { state: "stale", reason: `another PR review advanced the pull request's review section (${was ?? "unread"} to ${baselines.review}) after this run's Fetch, so this run's finding ids and earlier findings are stale: start a new pr-review task for this head`, refs: [first.record.ref, read.run.record.ref] };
  }
  const migration = reviewMigrationOf(prior, pr);
  const json = reviewLedgerJson(prior.state === "read" ? prior.value.review : undefined, reviewHeadOf(draft), draftedFindings(draft, files));
  const message = `pr-review ${pr.owner}/${pr.repo}#${pr.number} at ${pr.head.slice(0, 12)}: ${draft.context.source} context, ${draft.comments.length} finding comment(s) and ${draft.judgment.length} for judgment drafted`;
  const w = reviewLedgerWriteCommands(pr, old, baselines.review, json, reviewMarkdown(pr), migration, message);
  return { state: "ready", old, baseline: baselines.review, migration, json, parts: w.parts, write: w.write };
}
