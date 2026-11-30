// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Triage, the graph's first node (docs/design-issue-fix-graph.md, "The delivery
 * step"): three GitHub reads and one pure decision over them. An issue that is
 * closed, or that already has a pull request (open, merged or closed), is
 * skipped: the run ends succeeded, naming the pull request. Anything else goes
 * on to Fix.
 *
 * Evidence, in the order the graph reads it: the issue (its state), the issue's
 * timeline (the pull requests that cross-reference it, through closing keywords
 * and plain mentions alike; under a private tracker `pullRequest.reference` the
 * body may name no issue, and then no cross-reference exists), and the task
 * repository's pull requests (`profile.project`, where the pull request is
 * opened, not the tracker) of every state, newest first and bounded to 300, for the
 * branch the graph delivers, `fix/<issue>` (`COMMAND.deliver` writes that local
 * branch and the delivery skill pushes it by that name). The pull request body
 * carries no marker today: the commit trailer is `Fixes <issue>` or, under a
 * private reference, a tracker line, and the listing does not return bodies, so
 * the head branch and the timeline are what Triage can read.
 *
 * Nothing here treats "could not read" as "no pull request": a missing read is
 * dispatched, and a timeline that did not reach its last page without finding a
 * pull request is unresolved, which the graph escalates instead of proceeding.
 * The decision is pure over the records, so the graph and the validator
 * compute the same one from the same evidence, and a receipt rechecked on
 * resume still passes.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { GET_ISSUE, LIST_ISSUE_TIMELINE, LIST_PULLS, TRIAGE_STAGE } from "./constants.js";
import { producer } from "./evidence.js";
import { issueRef, type Profile } from "./profile.js";

/** Timeline events per page and pages read: 500 events, then the read is incomplete. */
export const TIMELINE_PER_PAGE = 100;
export const TIMELINE_MAX_PAGES = 5;
/** Pull requests per page and pages read: the 300 newest of any state. */
export const PULLS_PER_PAGE = 100;
export const PULLS_MAX_PAGES = 3;
/** Failed reads of one executor since the last resume before the graph hands the run to the supervisor. */
export const MAX_FAILED_TRIAGE_READS = 2;
/** Pull requests the skip message names; the rest are counted. */
const NAMED_PULLS = 3;

export interface TriagePull {
  number: number;
  /** `owner/repo`, only when the pull request is not in the issue's repository. */
  repository?: string;
  state: "open" | "closed" | "merged";
  /** How Triage found it: the timeline's cross-reference, the delivered branch name, or both. */
  via: Array<"cross-reference" | "head-branch">;
}

export interface TriageReads {
  issue: { record: EvidenceRecord; state: string };
  timeline: { record: EvidenceRecord; items: unknown[]; complete: boolean };
  pulls: { record: EvidenceRecord; items: unknown[]; complete: boolean };
}

export type Triage =
  | { kind: "decided"; outcome: "skip" | "proceed"; pulls: TriagePull[]; issueClosed: boolean; message: string; refs: string[] }
  | { kind: "unresolved"; problem: string; refs: string[] };

const object = (value: unknown): Record<string, unknown> | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

/** The delivered branch's name for an issue: what `deliver` creates locally and the delivery skill pushes. */
export const deliveredBranch = (issue: number): string => `fix/${issue}`;

const SLUG = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/;

/**
 * The repository the delivered pull request is opened against: the task
 * repository, which the profile names as `project` ("owner/repo"). The issues
 * may live in another (private tracker) repository; a `project` that is not a
 * slug falls back to the issues repository.
 */
export function pullsRepository(profile: Profile): { owner: string; repo: string } {
  const m = SLUG.exec(profile.project);
  return m !== null ? { owner: m[1]!, repo: m[2]! } : { owner: profile.issues.owner, repo: profile.issues.repo };
}

/** What each read of Triage asks the executor, so the graph and the validator agree on the question. */
export function triageQueries(profile: Profile, issue: number) {
  const { owner, repo } = profile.issues;
  return {
    issue: { owner, repo, number: issue },
    timeline: { owner, repo, number: issue, perPage: TIMELINE_PER_PAGE, maxPages: TIMELINE_MAX_PAGES },
    pulls: { ...pullsRepository(profile), state: "all", perPage: PULLS_PER_PAGE, maxPages: PULLS_MAX_PAGES },
  };
}

/** The newest successful record of `executorId` whose `github` payload `accept`s, with that payload. */
function latest(evidence: EvidenceRecord[], executorId: string, accept: (github: Record<string, unknown>) => boolean): { record: EvidenceRecord; github: Record<string, unknown> } | undefined {
  for (const record of [...evidence].reverse()) {
    if (producer(record)?.executorId !== executorId) continue;
    const github = object(object(record.payload)?.github);
    if (github !== undefined && accept(github)) return { record, github };
  }
  return undefined;
}

/** A read of the issues repository: the issue, its timeline. */
const sameRepo = (query: Record<string, unknown> | undefined, profile: Profile): boolean => query?.owner === profile.issues.owner && query?.repo === profile.issues.repo;
/** A read of the repository the pull request is opened against. */
const samePullsRepo = (query: Record<string, unknown> | undefined, profile: Profile): boolean => {
  const { owner, repo } = pullsRepository(profile);
  return query?.owner === owner && query?.repo === repo;
};

/**
 * The records Triage decides from, or the executor ids still to read, in the
 * graph's order. A record answers only for this issue in this repository (and
 * `state: all` for the pull requests): a stale or foreign read is not evidence.
 */
export function triageReads(evidence: EvidenceRecord[], profile: Profile, issue: number): { reads: TriageReads } | { missing: string } {
  const gotIssue = latest(evidence, GET_ISSUE.id, (g) => sameRepo(object(g.query), profile) && object(g.item)?.number === issue && typeof object(g.item)?.state === "string");
  if (gotIssue === undefined) return { missing: GET_ISSUE.id };
  const gotTimeline = latest(evidence, LIST_ISSUE_TIMELINE.id, (g) => Array.isArray(g.items) && sameRepo(object(g.query), profile) && object(g.query)?.number === issue);
  if (gotTimeline === undefined) return { missing: LIST_ISSUE_TIMELINE.id };
  const gotPulls = latest(evidence, LIST_PULLS.id, (g) => Array.isArray(g.items) && samePullsRepo(object(g.query), profile) && object(g.query)?.state === "all");
  if (gotPulls === undefined) return { missing: LIST_PULLS.id };
  return {
    reads: {
      issue: { record: gotIssue.record, state: String(object(gotIssue.github.item)!.state) },
      timeline: { record: gotTimeline.record, items: gotTimeline.github.items as unknown[], complete: object(gotTimeline.github.page)?.complete === true },
      pulls: { record: gotPulls.record, items: gotPulls.github.items as unknown[], complete: object(gotPulls.github.page)?.complete === true },
    },
  };
}

const pullState = (state: unknown, merged: boolean): TriagePull["state"] => (merged ? "merged" : state === "closed" ? "closed" : "open");

/** Pull requests the timeline's cross-references name; a cross-reference from a plain issue names none. */
function crossReferences(items: unknown[], profile: Profile): TriagePull[] {
  const found: TriagePull[] = [];
  for (const raw of items) {
    const item = object(raw);
    if (item?.event !== "cross-referenced") continue;
    const source = object(item.source);
    const pull = object(source?.pullRequest);
    if (source === undefined || pull === undefined || typeof source.number !== "number") continue;
    const repository = typeof source.repository === "string" && source.repository !== `${profile.issues.owner}/${profile.issues.repo}` ? source.repository : undefined;
    found.push({ number: source.number, ...(repository !== undefined ? { repository } : {}), state: pullState(source.state, pull.merged === true), via: ["cross-reference"] });
  }
  return found;
}

/** Pull requests of the repository whose head branch is the one the graph delivers for the issue. */
function headBranches(items: unknown[], issue: number, profile: Profile): TriagePull[] {
  const found: TriagePull[] = [];
  const { owner } = pullsRepository(profile);
  for (const raw of items) {
    const item = object(raw);
    if (item === undefined || typeof item.number !== "number" || object(item.head)?.ref !== deliveredBranch(issue)) continue;
    // The listing's head carries `label` ("<head owner>:<branch>") and no repository name: a head from another
    // owner (a fork) is not the delivered branch. A label the executor did not return is not held against it.
    const label = object(item.head)?.label;
    if (typeof label === "string" && label.includes(":") && label.slice(0, label.indexOf(":")).toLowerCase() !== owner.toLowerCase()) continue;
    found.push({ number: item.number, state: pullState(item.state, item.merged === true), via: ["head-branch"] });
  }
  return found;
}

const label = (p: TriagePull): string => `${p.repository !== undefined ? `${p.repository}#` : "#"}${p.number}`;

function named(pulls: TriagePull[]): string {
  const shown = pulls.slice(0, NAMED_PULLS).map((p) => `${label(p)} (${p.state}, ${p.via.join(" and ")})`);
  return `${shown.join(", ")}${pulls.length > shown.length ? ` and ${pulls.length - shown.length} more` : ""}`;
}

/**
 * Skip or proceed, pure over the reads. A skip when the issue is closed or any
 * pull request, of any state and in any repository, references the issue or
 * sits on its delivered branch. Unresolved when the issue's state is neither
 * open nor closed, or when nothing was found and the timeline stopped before
 * its last page: the missing events could hold the pull request.
 */
export function triageDecision(profile: Profile, issue: number, reads: TriageReads): Triage {
  const refs = [reads.issue.record.ref, reads.timeline.record.ref, reads.pulls.record.ref];
  const ref = issueRef(profile, issue);
  const byNumber = new Map<string, TriagePull>();
  for (const p of [...crossReferences(reads.timeline.items, profile), ...headBranches(reads.pulls.items, issue, profile)]) {
    const key = label(p);
    const seen = byNumber.get(key);
    if (seen === undefined) byNumber.set(key, p);
    else byNumber.set(key, { ...seen, via: [...new Set([...seen.via, ...p.via])] });
  }
  const pulls = [...byNumber.values()].sort((a, b) => (a.repository ?? "").localeCompare(b.repository ?? "") || a.number - b.number);
  const issueClosed = reads.issue.state === "closed";
  if (pulls.length > 0) {
    const noun = pulls.length === 1 ? "pull request" : "pull requests";
    const closed = issueClosed ? `; the issue is closed` : "";
    return { kind: "decided", outcome: "skip", pulls, issueClosed, message: `skipped: ${noun} ${named(pulls)} already exist${pulls.length === 1 ? "s" : ""} for ${ref}${closed}`, refs };
  }
  if (issueClosed) return { kind: "decided", outcome: "skip", pulls, issueClosed, message: `skipped: ${ref} is closed`, refs };
  if (reads.issue.state !== "open") return { kind: "unresolved", problem: `${ref} has state "${reads.issue.state}", neither open nor closed`, refs };
  if (!reads.timeline.complete) {
    return { kind: "unresolved", problem: `the timeline of ${ref} was read for ${reads.timeline.items.length} cross-reference and closed event(s) and stopped before its last page (${TIMELINE_MAX_PAGES} pages of ${TIMELINE_PER_PAGE}), so a pull request among the unread events cannot be ruled out`, refs };
  }
  const note = reads.pulls.complete ? "" : `; only the ${reads.pulls.items.length} newest pull requests were checked for the branch ${deliveredBranch(issue)}`;
  return { kind: "decided", outcome: "proceed", pulls, issueClosed, message: `no pull request references ${ref}, none has the head branch ${deliveredBranch(issue)}, and the issue is open${note}`, refs };
}

/** The decision for a run's evidence, or the read still missing. */
export function triageOf(evidence: EvidenceRecord[], profile: Profile, issue: number): { triage: Triage } | { missing: string } {
  const got = triageReads(evidence, profile, issue);
  return "missing" in got ? got : { triage: triageDecision(profile, issue, got.reads) };
}

/** Failed reads of `executorId` since `since` (a record's position is irrelevant here): the controller's failure records for that executor. */
export function failedReads(evidence: EvidenceRecord[], executorId: string, isStale: (record: EvidenceRecord) => boolean): EvidenceRecord[] {
  return evidence.filter((record) => {
    if (isStale(record)) return false;
    const failure = object(object(record.payload)?.executorFailure);
    return failure !== undefined && failure.stageId === TRIAGE_STAGE && object(failure.executor)?.id === executorId;
  });
}
