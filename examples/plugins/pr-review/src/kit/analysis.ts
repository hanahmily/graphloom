// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { pinnedBase } from "./commands.js";
import type { CommandRun } from "./evidence.js";
import { detectFacts, type Fact } from "./detectors.js";
import { reportFlow, type ReportFlow } from "./flow.js";
import { largeContext, largeReportFlow } from "./large.js";
import { withRecordedClaimChecks } from "./claimrecord.js";
import { addressesAutomation, copyCheck } from "./overlap.js";
import { authorTexts } from "./replies.js";
import { detectStateCandidates } from "./statecandidates.js";
import { PUBLISH_STAGE } from "./constants.js";
import { producer } from "./evidence.js";
import { READS, readResult, snapshotState, type Snapshot } from "./snapshot.js";
import type { Profile } from "./profile.js";
import type { ReportContext } from "./report.js";
import { requestedPull, type PullRequest } from "./request.js";
import { reporterSections, type Section } from "./template.js";

/** Everything the report's checks share, derived from the evidence and the profile alone. */
export interface Analysis {
  snapshot: Snapshot;
  sections: Section[];
  facts: Fact[];
  ctx: ReportContext;
}

/**
 * The pull request the evidence itself holds: the recorded `get-pull`'s number
 * and head. A validator has no request to read; the graph only reads the
 * pull request its request names, and Fetch's own requirements tie the
 * checkout to this same head. The Publish stage's own reads of the pull request (the head-move check before the stage label
 * is consumed, kit/samechange.ts) are not the pull request the run reviewed: the head is the one Fetch pinned, or a head
 * that moved by a merge of the base would make every validator ask for the later head and fail the stage after the review
 * was posted (pr-review 1.5.7).
 */
export function evidencePull(evidence: readonly EvidenceRecord[], profile: Pick<Profile, "owner" | "repo" | "project">, request?: string): PullRequest | undefined {
  // The task's pinned request names the commit the run reviews: the pull request's head at Fetch is another one when it moved before Fetch read it.
  if (request !== undefined) {
    const named = [requestedPull(request, profile, "pr-review"), requestedPull(request, profile, "pr-intake-review")].find((r): r is PullRequest => !("problem" in r));
    if (named !== undefined) return named;
  }
  const spec = READS.find((r) => r.key === "pull")!;
  const item = readResult(evidence.filter((e) => producer(e)?.stageId !== PUBLISH_STAGE), spec)?.item;
  const head = item !== undefined && typeof item.head === "object" && item.head !== null ? (item.head as { sha?: unknown }).sha : undefined;
  if (item === undefined || typeof item.number !== "number" || typeof head !== "string") return undefined;
  return { mode: "report", owner: profile.owner, repo: profile.repo, number: item.number, head };
}

/**
 * What the report's checks know of the pull request's description (design §6.14): the comparison no text may fail, which leaves out the
 * title's and the linked issues' words and covers what the author replied to an earlier review, and whether the description gives orders
 * to automated reviewers.
 */
export function describedContext(s: Pick<Snapshot, "pull" | "issues" | "reviews" | "threads" | "conversation">): Pick<ReportContext, "copies" | "addressed"> {
  const body = s.pull.body;
  const replies = authorTexts(s);
  if (body.trim() === "" && replies.length === 0) return {};
  return { copies: copyCheck(body, [s.pull.title, ...s.issues.flatMap((i) => [i.title, i.body])], replies), ...(addressesAutomation(body) ? { addressed: true } : {}) };
}

export type AnalysisResult = { state: "ready"; analysis: Analysis } | { state: "pending"; reason: string } | { state: "incompatible"; problem: string; refs: string[] };

export function analyze(evidence: readonly EvidenceRecord[], profile: Profile, pr: PullRequest): AnalysisResult {
  const s = snapshotState(evidence, pr, profile.limits, profile.questions.excludeRoots);
  if (s.state === "reading" || s.state === "local") return { state: "pending", reason: s.why };
  if (s.state === "incompatible") return s;
  const sections = reporterSections(profile);
  const facts = detectFacts(s.snapshot.files, profile);
  const base = pinnedBase(evidence);
  const ctx: ReportContext = { sections, files: s.snapshot.files, facts, ...describedContext(s.snapshot), candidates: detectStateCandidates(s.snapshot.files), ...(s.snapshot.stack !== undefined ? { stacked: true } : {}), ...(base !== undefined ? { base } : {}), ...(profile.checkers.report ? {} : { unchecked: true }), ...(Object.keys(profile.glossary).length > 0 ? { glossary: profile.glossary } : {}) };
  const partition = s.snapshot.partition;
  return { state: "ready", analysis: { snapshot: s.snapshot, sections, facts, ctx: s.snapshot.mode.mode === "large" && partition !== undefined ? largeContext(ctx, partition) : ctx } };
}

/**
 * Where the report stands: the standard flow, which in large mode runs over the large context and ends with the account
 * of the areas (design §6.9). The graph and the validators both ask this, over the evidence they hold; only the graph's Report stage
 * asks a valid report back for its words (`askWording`).
 */
export function reportFlowOf(live: readonly EvidenceRecord[], analysis: Analysis, retryable?: (r: CommandRun) => boolean, askWording = false): ReportFlow {
  // A claim check a later review of the same candidate superseded is read from the graph's record of it (`claimrecord.ts`).
  const evidence = withRecordedClaimChecks(live);
  const partition = analysis.snapshot.partition;
  return analysis.snapshot.mode.mode === "large" && partition !== undefined ? largeReportFlow(evidence, analysis.ctx, partition, retryable, askWording) : reportFlow(evidence, analysis.ctx, retryable, askWording);
}
