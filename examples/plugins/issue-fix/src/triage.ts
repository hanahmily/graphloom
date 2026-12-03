// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Triage, the graph's first node (docs/design-issue-fix-graph.md, "The delivery
 * step"): four GitHub reads and one pure decision over them. An issue that is
 * closed, or that a pull request (open, merged or closed) already closes, is
 * skipped: the run ends succeeded with the outcome `skipped`, its result
 * "skipped (nothing delivered): ..." naming the pull request. Anything else,
 * an issue pull requests only mention included, goes on to Fix.
 *
 * A pull request closes the issue when its title or body names it with one of
 * GitHub's closing keywords (`Fixes #40`, `closes owner/repo#40`, any case),
 * when GitHub records it as closing the issue (a closing keyword or a link in
 * the issue's Development section), or when its head branch is the one the
 * graph delivers, `fix/<issue>`. A plain mention or cross-reference does not:
 * a pull request that delivered another issue and lists this one as a
 * follow-up is reported as context and the run goes on.
 *
 * Evidence, in the order the graph reads it: the issue (its state), the issue's
 * timeline (the pull requests that cross-reference it, each with the issues its
 * title and body close, `closes`, which the GitHub executor reads from the
 * whole text; under a private tracker `pullRequest.reference` the body may name
 * no issue, and then no cross-reference exists), GitHub's closing references
 * of the issue (`list-issue-closing-pulls`), and the task repository's pull
 * requests (`profile.project`, where the pull request is opened, not the
 * tracker) of every state, newest first and bounded to 300, for the branch the
 * graph delivers (`COMMAND.deliver` writes that local branch and the delivery
 * skill pushes it by that name).
 *
 * The request may override the decision for its one run, on lines of their own
 * (`triageOverride`): `ignorePullRequests: [37, 39]` leaves those pull requests
 * out of the decision, and `force: true` goes on to Fix whatever the reads
 * found, a closed issue included. The controller reads nothing in the request.
 *
 * Nothing here treats "could not read" as "no pull request": a missing read is
 * dispatched, and a read that did not reach its last page without finding a
 * pull request that closes the issue is unresolved, which the graph escalates
 * instead of proceeding. The decision is pure over the records and the
 * request, so the graph and the validator compute the same one from the same
 * evidence, and a receipt rechecked on resume still passes.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { GET_ISSUE, LIST_ISSUE_CLOSING_PULLS, LIST_ISSUE_TIMELINE, LIST_PULLS, TRIAGE_STAGE } from "./constants.js";
import { producer } from "./evidence.js";
import { issueRef, type Profile } from "./profile.js";

/** Timeline events per page and pages read: 500 events, then the read is incomplete. */
export const TIMELINE_PER_PAGE = 100;
export const TIMELINE_MAX_PAGES = 5;
/** GitHub's closing references per page and pages read: 100, then the read is incomplete. */
export const CLOSING_PER_PAGE = 50;
export const CLOSING_MAX_PAGES = 2;
/** Pull requests per page and pages read: the 300 newest of any state. */
export const PULLS_PER_PAGE = 100;
export const PULLS_MAX_PAGES = 3;
/** Failed reads of one executor since the last resume before the graph hands the run to the supervisor. */
export const MAX_FAILED_TRIAGE_READS = 2;
/** Pull requests a message names; the rest are counted. */
const NAMED_PULLS = 3;
/** The outcome a skipped run's stop records (`StopSpec.outcome`): the run succeeded and delivered nothing. */
export const SKIPPED_OUTCOME = "skipped";

/** How Triage found a pull request: the first three close the issue, a cross-reference alone only mentions it. */
export type TriageVia = "closing-keyword" | "closing-reference" | "head-branch" | "cross-reference";

export interface TriagePull {
  number: number;
  /** `owner/repo`, only when the pull request is not in the issue's repository. */
  repository?: string;
  state: "open" | "closed" | "merged";
  via: TriageVia[];
}

export interface TriageReads {
  issue: { record: EvidenceRecord; state: string };
  timeline: { record: EvidenceRecord; items: unknown[]; complete: boolean };
  closing: { record: EvidenceRecord; items: unknown[]; complete: boolean };
  pulls: { record: EvidenceRecord; items: unknown[]; complete: boolean };
}

/** The request's override of Triage for its one run. */
export interface TriageOverride {
  /** Pull requests (by number, in any repository) left out of the decision. */
  ignorePullRequests: number[];
  /** Go on to Fix whatever the reads found. */
  force: boolean;
}

export const NO_OVERRIDE: TriageOverride = { ignorePullRequests: [], force: false };

export type Triage =
  | {
      kind: "decided";
      outcome: "skip" | "proceed";
      /** The pull requests that close the issue, those the request ignores left out. */
      pulls: TriagePull[];
      /** Pull requests that only mention the issue: context, never a skip. */
      mentions: TriagePull[];
      /** Closing pull requests the request's `ignorePullRequests` left out. */
      ignored: TriagePull[];
      issueClosed: boolean;
      message: string;
      refs: string[];
    }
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
    closing: { owner, repo, number: issue, perPage: CLOSING_PER_PAGE, maxPages: CLOSING_MAX_PAGES },
    pulls: { ...pullsRepository(profile), state: "all", perPage: PULLS_PER_PAGE, maxPages: PULLS_MAX_PAGES },
  };
}

const OVERRIDE_LINE = /^\s*(ignorePullRequests|force)\s*:/;
const IGNORE_LINE = /^\s*ignorePullRequests\s*:\s*\[\s*((?:#?\d{1,10}\s*,\s*)*#?\d{1,10})?\s*\]\s*$/;
const FORCE_LINE = /^\s*force\s*:\s*(true|false)\s*$/;

/**
 * The request's override of Triage: lines of their own, `ignorePullRequests:
 * [37, 39]` (numbers, `#` optional) and `force: true` (or `false`). A line that
 * starts with either key and does not have that form is a problem, never
 * silently ignored. No such line: no override.
 */
export function triageOverride(request: string): { override: TriageOverride } | { problem: string } {
  const ignore = new Set<number>();
  let force: boolean | undefined;
  for (const line of request.split(/\r?\n/)) {
    if (!OVERRIDE_LINE.test(line)) continue;
    const ignored = IGNORE_LINE.exec(line);
    if (ignored !== null) {
      for (const n of (ignored[1] ?? "").split(",").map((x) => x.trim().replace(/^#/, "")).filter((x) => x !== "")) ignore.add(Number(n));
      continue;
    }
    const forced = FORCE_LINE.exec(line);
    if (forced !== null) {
      if (force !== undefined && force !== (forced[1] === "true")) return { problem: "the request sets force: twice, to different values" };
      force = forced[1] === "true";
      continue;
    }
    return { problem: `the request line ${JSON.stringify(line.trim().slice(0, 120))} is not a Triage override: write ignorePullRequests: [37, 39] or force: true on a line of its own` };
  }
  return { override: { ignorePullRequests: [...ignore].sort((a, b) => a - b), force: force === true } };
}

/** The request without its Triage override lines: what an agent is shown as the request. */
export function requestWithoutOverride(request: string): string {
  return request
    .split(/\r?\n/)
    .filter((line) => !OVERRIDE_LINE.test(line))
    .join("\n")
    .trim();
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

/** A read of the issues repository: the issue, its timeline, its closing references. */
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
  const ofIssue = (g: Record<string, unknown>): boolean => Array.isArray(g.items) && sameRepo(object(g.query), profile) && object(g.query)?.number === issue;
  const gotTimeline = latest(evidence, LIST_ISSUE_TIMELINE.id, ofIssue);
  if (gotTimeline === undefined) return { missing: LIST_ISSUE_TIMELINE.id };
  const gotClosing = latest(evidence, LIST_ISSUE_CLOSING_PULLS.id, ofIssue);
  if (gotClosing === undefined) return { missing: LIST_ISSUE_CLOSING_PULLS.id };
  const gotPulls = latest(evidence, LIST_PULLS.id, (g) => Array.isArray(g.items) && samePullsRepo(object(g.query), profile) && object(g.query)?.state === "all");
  if (gotPulls === undefined) return { missing: LIST_PULLS.id };
  const read = (got: { record: EvidenceRecord; github: Record<string, unknown> }) => ({ record: got.record, items: got.github.items as unknown[], complete: object(got.github.page)?.complete === true });
  return {
    reads: {
      issue: { record: gotIssue.record, state: String(object(gotIssue.github.item)!.state) },
      timeline: read(gotTimeline),
      closing: read(gotClosing),
      pulls: read(gotPulls),
    },
  };
}

const pullState = (state: unknown, merged: boolean): TriagePull["state"] => (merged ? "merged" : state === "closed" ? "closed" : "open");

/** `repository` when it is not the issue's own (compared without case). */
function foreign(repository: unknown, profile: Profile): string | undefined {
  return typeof repository === "string" && repository.toLowerCase() !== `${profile.issues.owner}/${profile.issues.repo}`.toLowerCase() ? repository : undefined;
}

/**
 * The pull requests the timeline's cross-references name, each a closing
 * keyword when its `closes` names the issue and a mention otherwise; a
 * cross-reference from a plain issue names none. `stale` counts the pull
 * requests whose read carries no `closes` (an executor older than that field):
 * whether they close the issue is unknown.
 */
function crossReferences(items: unknown[], profile: Profile, issue: number): { pulls: TriagePull[]; stale: number } {
  const target = issueRef(profile, issue).toLowerCase();
  const pulls: TriagePull[] = [];
  let stale = 0;
  for (const raw of items) {
    const item = object(raw);
    if (item?.event !== "cross-referenced") continue;
    const source = object(item.source);
    const pull = object(source?.pullRequest);
    if (source === undefined || pull === undefined || typeof source.number !== "number") continue;
    const closes = Array.isArray(pull.closes) ? (pull.closes as unknown[]) : undefined;
    if (closes === undefined) stale += 1;
    const closing = closes?.some((ref) => typeof ref === "string" && ref.toLowerCase() === target) === true;
    const repository = foreign(source.repository, profile);
    pulls.push({ number: source.number, ...(repository !== undefined ? { repository } : {}), state: pullState(source.state, pull.merged === true), via: [closing ? "closing-keyword" : "cross-reference"] });
  }
  return { pulls, stale };
}

/** The pull requests GitHub records as closing the issue. */
function closingReferences(items: unknown[], profile: Profile): TriagePull[] {
  const found: TriagePull[] = [];
  for (const raw of items) {
    const item = object(raw);
    if (item === undefined || typeof item.number !== "number") continue;
    const repository = foreign(item.repository, profile);
    const state = item.state === "merged" ? "merged" : item.state === "closed" ? "closed" : "open";
    found.push({ number: item.number, ...(repository !== undefined ? { repository } : {}), state, via: ["closing-reference"] });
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
const VIA: Record<TriageVia, string> = { "closing-keyword": "closing keyword", "closing-reference": "GitHub closing reference", "head-branch": "head branch", "cross-reference": "mention" };

function named(pulls: TriagePull[], via = true): string {
  const shown = pulls.slice(0, NAMED_PULLS).map((p) => `${label(p)} (${p.state}${via ? `, ${p.via.map((v) => VIA[v]).join(" and ")}` : ""})`);
  return `${shown.join(", ")}${pulls.length > shown.length ? ` and ${pulls.length - shown.length} more` : ""}`;
}

/** Pull requests merged by label, their ways of being found joined, sorted by repository then number. */
function mergedByLabel(pulls: TriagePull[]): TriagePull[] {
  const byLabel = new Map<string, TriagePull>();
  for (const p of pulls) {
    const key = label(p).toLowerCase();
    const seen = byLabel.get(key);
    if (seen === undefined) byLabel.set(key, p);
    else byLabel.set(key, { ...seen, via: [...new Set([...seen.via, ...p.via])] });
  }
  return [...byLabel.values()].sort((a, b) => (a.repository ?? "").localeCompare(b.repository ?? "") || a.number - b.number);
}

/**
 * Skip or proceed, pure over the reads and the request's override. A skip when
 * the issue is closed or any pull request, of any state and in any repository,
 * closes the issue (a closing keyword, GitHub's closing reference, or the
 * delivered head branch); pull requests that only mention it are context.
 * The override's `ignorePullRequests` leaves pull requests out first; its
 * `force` proceeds whatever was found. Unresolved when the issue's state is
 * neither open nor closed, when nothing closes it but a read stopped before its
 * last page (the unread part could hold the pull request), or when the timeline
 * read carries no closing keywords for a pull request that cross-references it.
 */
export function triageDecision(profile: Profile, issue: number, reads: TriageReads, override: TriageOverride = NO_OVERRIDE): Triage {
  const refs = [reads.issue.record.ref, reads.timeline.record.ref, reads.closing.record.ref, reads.pulls.record.ref];
  const ref = issueRef(profile, issue);
  const crossed = crossReferences(reads.timeline.items, profile, issue);
  const all = mergedByLabel([...crossed.pulls, ...closingReferences(reads.closing.items, profile), ...headBranches(reads.pulls.items, issue, profile)]);
  const closes = (p: TriagePull): boolean => p.via.some((v) => v !== "cross-reference");
  const isIgnored = (p: TriagePull): boolean => override.ignorePullRequests.includes(p.number);
  // A pull request found closing the issue in any way is not also a mention: its closing ways are the ones shown.
  const closing = all.filter(closes).map((p) => ({ ...p, via: p.via.filter((v) => v !== "cross-reference") }));
  const pulls = closing.filter((p) => !isIgnored(p));
  const ignored = closing.filter(isIgnored);
  const mentions = all.filter((p) => !closes(p));
  const issueClosed = reads.issue.state === "closed";
  const context = [...(mentions.length > 0 ? [`mentioned only by ${named(mentions, false)}`] : []), ...(ignored.length > 0 ? [`the request ignores ${named(ignored)}`] : [])];
  const tail = context.length > 0 ? `; ${context.join("; ")}` : "";
  const decided = (outcome: "skip" | "proceed", message: string): Triage => ({ kind: "decided", outcome, pulls, mentions, ignored, issueClosed, message, refs });
  if (override.force) {
    const found = [...(pulls.length > 0 ? [`${named(pulls)} close${pulls.length === 1 ? "s" : ""} it`] : []), ...(issueClosed ? ["the issue is closed"] : [])];
    return decided("proceed", `the request forces ${ref} on (force: true)${found.length > 0 ? `, though ${found.join(" and ")}` : ""}${tail}`);
  }
  if (pulls.length > 0) {
    const noun = pulls.length === 1 ? "pull request" : "pull requests";
    return decided("skip", `skipped (nothing delivered): ${noun} ${named(pulls)} already close${pulls.length === 1 ? "s" : ""} ${ref}${issueClosed ? "; the issue is closed" : ""}${tail}`);
  }
  if (issueClosed) return decided("skip", `skipped (nothing delivered): ${ref} is closed${tail}`);
  if (reads.issue.state !== "open") return { kind: "unresolved", problem: `${ref} has state "${reads.issue.state}", neither open nor closed`, refs };
  if (!reads.timeline.complete) {
    return { kind: "unresolved", problem: `the timeline of ${ref} was read for ${reads.timeline.items.length} cross-reference and closed event(s) and stopped before its last page (${TIMELINE_MAX_PAGES} pages of ${TIMELINE_PER_PAGE}), so a pull request among the unread events cannot be ruled out`, refs };
  }
  if (!reads.closing.complete) {
    return { kind: "unresolved", problem: `GitHub's closing references of ${ref} were read for ${reads.closing.items.length} pull request(s) and stopped before the last page, so a pull request that closes it cannot be ruled out`, refs };
  }
  if (crossed.stale > 0) {
    return { kind: "unresolved", problem: `the timeline read of ${ref} names ${crossed.stale} pull request(s) without the issues their text closes (an executor-github older than 0.3.0), so whether one closes the issue is unknown; resume with --update-executors`, refs };
  }
  const note = reads.pulls.complete ? "" : `; only the ${reads.pulls.items.length} newest pull requests were checked for the branch ${deliveredBranch(issue)}`;
  return decided("proceed", `no pull request closes ${ref} (by a closing keyword, a GitHub closing reference or the head branch ${deliveredBranch(issue)}) and the issue is open${note}${tail}`);
}

/** The decision for a run's evidence and the request's override, or the read still missing. */
export function triageOf(evidence: EvidenceRecord[], profile: Profile, issue: number, override: TriageOverride = NO_OVERRIDE): { triage: Triage } | { missing: string } {
  const got = triageReads(evidence, profile, issue);
  return "missing" in got ? got : { triage: triageDecision(profile, issue, got.reads, override) };
}

/** Failed reads of `executorId` since `since` (a record's position is irrelevant here): the controller's failure records for that executor. */
export function failedReads(evidence: EvidenceRecord[], executorId: string, isStale: (record: EvidenceRecord) => boolean): EvidenceRecord[] {
  return evidence.filter((record) => {
    if (isStale(record)) return false;
    const failure = object(object(record.payload)?.executorFailure);
    return failure !== undefined && failure.stageId === TRIAGE_STAGE && object(failure.executor)?.id === executorId;
  });
}
