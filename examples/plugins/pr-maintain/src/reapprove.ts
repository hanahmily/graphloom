// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Re-approval (docs/design-pr-maintain.md §14.6): a pull request whose standing approval by the maintainer was dismissed
 * by a push (the repository dismisses stale approvals, and every merge into the base gives an approved pull request a changelog
 * conflict whose resolution is a push) is approved again, as the maintainer, when what it changes is what a person approved.
 * Nothing here judges code: every gate is a fact read from GitHub, in this order, each recorded; the first that fails ends
 * the node with `not-reapproved` and its reason, and nothing is written.
 *
 * 1. The pull request is read again: open, not a draft, at the head the run judges.
 * 2. The reviews, all of them: no reviewer's latest decision is a request for changes, and the maintainer's latest decision is
 *    a dismissal.
 * 3. The timeline's `review_dismissed` event for that review says it was an approval and a push dismissed it
 *    (`dismissal_commit_id`). A dismissal by hand carries a message and no commit, and is never undone.
 * 4. The anchor: the newest approval the maintainer gave themselves, one whose body carries no re-approval marker, however
 *    GitHub shows it now (a dismissed approval reads `DISMISSED`; the timeline says what it was). Never an earlier automatic one,
 *    so drift cannot add up along a chain of re-approvals.
 * 5. The change of the anchored commit and of the head against the base, as content ids (`compare-commits`): the files other
 *    than the changelog have the same patch ids, and the pull request's own changelog lines are the same set. A commit that
 *    cannot be read (GitHub no longer serves one a force-push removed) is no approval.
 * 6. `graphloom.github/approve-pull`, bound to that head, on the approve grant.
 *
 * A state machine over the run's evidence, as Merge is: no state of its own, so the graph and its validator replay it alike.
 */
import type { EvidenceRecord } from "@graphloom/sdk";
import { APPROVE_PULL, COMPARE_COMMITS, GET_PULL, LIST_PULL_REVIEWS, LIST_REVIEW_DISMISSALS, REAPPROVE_STAGE } from "./constants.js";
import type { NextJob, Stale } from "./contributor.js";
import { jobResults, short, type JobResult, type PullSnapshot } from "./evidence.js";
import type { Profile } from "./profile.js";

const never: Stale = () => false;
const lower = (s: string): string => s.toLowerCase();
const clipped = (text: string, max = 300): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * What every automatic re-approval's body carries (followed by the commit of the approval it re-states and ` -->`): the anchor
 * skips a review that has it, and the executor's idempotence finds one by it. The same string is `approve.ts`'s in executor-github.
 */
export const REAPPROVAL_MARKER_PREFIX = "<!-- graphloom:reapproval of ";

/** Review pages one run reads; a pull request with more reviews is never re-approved. */
const REVIEW_PAGES = 3;
const DISMISSAL_PAGES = 3;
/** Approve jobs whose outcome stayed unknown before the run stops for the operator (the executor reads the reviews first). */
export const MAX_REAPPROVE_ATTEMPTS = 2;

export type ReapproveOutcome = "reapproved" | "not-reapproved" | "superseded";

export type Reapproving =
  | { kind: "job"; job: NextJob }
  | { kind: "done"; outcome: ReapproveOutcome; reason: string; refs: string[] }
  /** Every gate held and the runner config grants no approval: the operator's to give (`needs: "authority"`). */
  | { kind: "not-enabled"; reason: string; refs: string[] }
  /** GitHub refused the approval, most likely a rule of the branch's protection: the operator's to settle (`needs: "authority"`). */
  | { kind: "refused"; reason: string; refs: string[] }
  | { kind: "failed"; reason: string; refs: string[] };

export interface Review {
  id: number;
  user: string;
  state: string;
  body: string;
  commit: string | null;
  url: string | null;
}

export interface Dismissal {
  reviewId: number;
  state: string | null;
  dismissalCommitId: string | null;
  message: string | null;
  actor: string | null;
}

/** The reviews as `list-pull-reviews` returns them, in the order GitHub lists them (oldest first). */
export function reviewsOf(items: readonly unknown[]): Review[] {
  return items.flatMap((r) => {
    if (r === null || typeof r !== "object") return [];
    const x = r as { id?: unknown; user?: unknown; state?: unknown; body?: unknown; commitId?: unknown; url?: unknown };
    if (typeof x.id !== "number" || typeof x.user !== "string" || typeof x.state !== "string") return [];
    return [{ id: x.id, user: x.user, state: lower(x.state), body: typeof x.body === "string" ? x.body : "", commit: typeof x.commitId === "string" ? x.commitId : null, url: typeof x.url === "string" ? x.url : null }];
  });
}

export function dismissalsOf(items: readonly unknown[]): Dismissal[] {
  return items.flatMap((r) => {
    if (r === null || typeof r !== "object") return [];
    const x = r as { reviewId?: unknown; state?: unknown; dismissalCommitId?: unknown; message?: unknown; actor?: unknown };
    if (typeof x.reviewId !== "number") return [];
    return [{ reviewId: x.reviewId, state: typeof x.state === "string" ? lower(x.state) : null, dismissalCommitId: typeof x.dismissalCommitId === "string" ? x.dismissalCommitId : null, message: typeof x.message === "string" ? x.message : null, actor: typeof x.actor === "string" ? x.actor : null }];
  });
}

/** `fromReviews`: the reviews alone settle it, so the timeline need not be read. */
export type Standing = { ok: true; dismissed: Review; anchor: Review } | { ok: false; reason: string; fromReviews: boolean };

/**
 * Whether the maintainer's standing approval was dismissed by a push and what the comparison is anchored on (steps 2 to 4).
 * `reviews` is the whole list, oldest first.
 */
export function standingApproval(reviews: readonly Review[], dismissals: readonly Dismissal[], maintainer: string): Standing {
  const decision = (r: Review): boolean => r.state === "approved" || r.state === "changes_requested" || r.state === "dismissed";
  const latest = new Map<string, Review>();
  for (const r of reviews) if (decision(r)) latest.set(lower(r.user), r);
  for (const [user, r] of latest) if (r.state === "changes_requested") return { ok: false, fromReviews: true, reason: `${user} has a request for changes in force (a reviewer's latest decision is CHANGES_REQUESTED)` };
  const mine = latest.get(lower(maintainer));
  if (mine === undefined) return { ok: false, fromReviews: true, reason: `${maintainer} has given no decision on the pull request` };
  if (mine.state !== "dismissed") return { ok: false, fromReviews: true, reason: `${maintainer}'s latest decision is ${mine.state.toUpperCase()}, not a dismissed approval` };
  const eventOf = (id: number): Dismissal | undefined => dismissals.filter((d) => d.reviewId === id).at(-1);
  const event = eventOf(mine.id);
  if (event === undefined) return { ok: false, fromReviews: false, reason: `${maintainer}'s review ${mine.id} reads DISMISSED, but the timeline holds no dismissal of it, so a push cannot be told from a dismissal by hand` };
  if (event.state !== "approved") return { ok: false, fromReviews: false, reason: `the dismissed review ${mine.id} was ${event.state ?? "of an unknown kind"}, not an approval` };
  if (event.dismissalCommitId === null) return { ok: false, fromReviews: false, reason: `${maintainer}'s approval was dismissed by hand${event.actor !== null ? ` by ${event.actor}` : ""}${event.message !== null ? ` ("${clipped(event.message, 120)}")` : ""}, not by a push: a manual dismissal is never undone` };
  // The anchor: the newest approval the maintainer gave themselves, whatever GitHub shows of it now.
  const wasApproval = (r: Review): boolean => r.state === "approved" || (r.state === "dismissed" && eventOf(r.id)?.state === "approved");
  const anchor = reviews.filter((r) => lower(r.user) === lower(maintainer) && wasApproval(r) && !r.body.includes(REAPPROVAL_MARKER_PREFIX)).at(-1);
  if (anchor === undefined) return { ok: false, fromReviews: false, reason: `${maintainer} has no approval of their own on the pull request (every approval carries the re-approval marker): nothing a person approved to compare with` };
  if (anchor.commit === null || !/^[0-9a-f]{40}$/.test(anchor.commit)) return { ok: false, fromReviews: false, reason: `${maintainer}'s approval ${anchor.id} names no commit` };
  return { ok: true, dismissed: mine, anchor };
}

/** One file of a compare, as `compare-commits` returns it. */
export interface ChangedFile {
  path: string;
  status: string | null;
  previousPath: string | null;
  blobSha: string | null;
  patchId: string | null;
  patchOmitted: boolean;
  added?: string[] | null;
  removed?: string[] | null;
}

export function filesOf(items: readonly unknown[]): ChangedFile[] {
  return items.flatMap((r) => {
    if (r === null || typeof r !== "object") return [];
    const x = r as Record<string, unknown>;
    if (typeof x.path !== "string") return [];
    const file: ChangedFile = {
      path: x.path,
      status: typeof x.status === "string" ? x.status : null,
      previousPath: typeof x.previousPath === "string" ? x.previousPath : null,
      blobSha: typeof x.blobSha === "string" ? x.blobSha : null,
      patchId: typeof x.patchId === "string" ? x.patchId : null,
      patchOmitted: x.patchOmitted === true,
    };
    for (const side of ["added", "removed"] as const) {
      const v = x[side];
      if (Array.isArray(v)) file[side] = v.filter((l): l is string => typeof l === "string");
      else if (v === null) file[side] = null;
    }
    return [file];
  });
}

export type Sameness = { same: true } | { same: false; reason: string };

/**
 * Whether two heads change the same thing against the base (step 5): outside the changelog files the same set of files with the
 * same status and patch id (a file GitHub gave no patch for, a binary or very large one, by its new blob), and inside them the
 * same set of added lines and of removed lines (compared as sets of trimmed, non-empty lines: the rest of the file differs by
 * the base's own movement). A file that cannot be told apart is a difference.
 */
export function sameChange(anchor: readonly ChangedFile[], head: readonly ChangedFile[], changelogPaths: readonly string[]): Sameness {
  // A changelog renamed away or into place is not the changelog's own lines: it is compared as any file (its previous path is part of its key).
  const isLog = (f: ChangedFile): boolean => changelogPaths.includes(f.path) && (f.previousPath === null || f.previousPath === f.path);
  const key = (f: ChangedFile): string | undefined => {
    const content = f.patchId !== null ? `patch:${f.patchId}` : f.blobSha !== null ? `blob:${f.blobSha}` : undefined;
    return content === undefined ? undefined : `${f.status ?? "?"}|${f.previousPath ?? ""}|${content}`;
  };
  const index = (files: readonly ChangedFile[]): Map<string, string | undefined> => new Map(files.filter((f) => !isLog(f)).map((f) => [f.path, key(f)]));
  const a = index(anchor);
  const h = index(head);
  const unreadable = [...a, ...h].filter(([, k]) => k === undefined).map(([p]) => p);
  if (unreadable.length > 0) return { same: false, reason: `the diff of ${unreadable.slice(0, 3).join(", ")} cannot be told apart (GitHub gave neither a patch nor a blob)` };
  const differing = [...new Set([...a.keys(), ...h.keys()])].filter((p) => a.get(p) !== h.get(p));
  if (differing.length > 0) return { same: false, reason: `code differs in ${differing.slice(0, 5).join(", ")}${differing.length > 5 ? ` and ${differing.length - 5} more` : ""}` };
  for (const path of changelogPaths) {
    const x = anchor.find((f) => f.path === path);
    const y = head.find((f) => f.path === path);
    if (x === undefined && y === undefined) continue;
    if (x === undefined || y === undefined) return { same: false, reason: `the changelog ${path} is changed at only one of the two` };
    const set = (lines: string[] | null | undefined): Set<string> | undefined => (lines === null || lines === undefined ? undefined : new Set(lines.map((l) => l.trim()).filter((l) => l !== "")));
    for (const side of ["added", "removed"] as const) {
      const p = set(x[side]);
      const q = set(y[side]);
      if (p === undefined || q === undefined) return { same: false, reason: `the lines the pull request ${side === "added" ? "adds to" : "removes from"} ${path} cannot be read (GitHub gave no patch, or it is too long)` };
      const missing = [...p].filter((l) => !q.has(l));
      const extra = [...q].filter((l) => !p.has(l));
      if (missing.length > 0 || extra.length > 0) return { same: false, reason: `changelog entry differs in ${path}: ${side} ${missing.length > 0 ? `"${clipped(missing[0]!, 80)}" is gone` : `"${clipped(extra[0]!, 80)}" is new`}` };
    }
  }
  return { same: true };
}

function latest(evidence: readonly EvidenceRecord[], executorId: string, stale: Stale): JobResult | undefined {
  const last = jobResults(evidence, executorId, REAPPROVE_STAGE).at(-1);
  return last !== undefined && last.failure !== undefined && stale(last.record) ? undefined : last;
}

const items = (r: JobResult): unknown[] | undefined => (r.failure === undefined && Array.isArray(r.github?.items) ? (r.github.items as unknown[]) : undefined);
const complete = (r: JobResult): boolean => (r.github?.page as { complete?: unknown } | undefined)?.complete === true;

/**
 * The re-approval node's next step. `granted`: the runner config grants `approve-pull` (`github.approveTokenEnv`); it is only
 * asked once every other gate held, so a missing grant stops a run that would otherwise have approved.
 */
export function reapproving(evidence: readonly EvidenceRecord[], p: PullSnapshot, profile: Pick<Profile, "owner" | "repo" | "maintain" | "fix">, stale: Stale = never, granted = false): Reapproving {
  const { owner, repo } = profile;
  const maintainer = profile.maintain.loop?.author;
  const head12 = short(p.headSha);
  const refs: string[] = [];
  const read = (executorId: string, input: Record<string, unknown>, summary: string): Reapproving => ({ kind: "job", job: { stageId: REAPPROVE_STAGE, executorId, effect: "read", input: { owner, repo, ...input }, summary, onFailure: "return" } });
  const no = (reason: string): Reapproving => ({ kind: "done", outcome: "not-reapproved", reason: `not re-approved: ${reason}`, refs });
  if (profile.maintain.merge?.reapproveAfterUpdate !== true || maintainer === undefined) return no("the profile's merge.reapproveAfterUpdate is not set");

  // (1) The pull request, read again.
  const pullRead = latest(evidence, GET_PULL.id, stale);
  if (pullRead === undefined) return read(GET_PULL.id, { number: p.number }, `read pull request #${p.number} again: is it still open at ${head12}?`);
  refs.push(pullRead.record.ref);
  const now = pullRead.failure === undefined ? (pullRead.github?.item as { state?: unknown; draft?: unknown; merged?: unknown; head?: { sha?: unknown } } | undefined) : undefined;
  if (now === undefined) return no(`pull request #${p.number} could not be read again (${clipped(pullRead.failure ?? "no item")})`);
  if (now.merged === true || now.state !== "open" || now.head?.sha !== p.headSha) return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} is ${now.merged === true ? "merged" : now.state !== "open" ? String(now.state ?? "not open") : `at ${short(String(now.head?.sha ?? ""))}`} now, not open at ${head12}: nothing was approved` };
  if (now.draft === true) return no(`pull request #${p.number} is a draft`);

  // (2) The reviews, all of them.
  const reviewsRead = latest(evidence, LIST_PULL_REVIEWS.id, stale);
  if (reviewsRead === undefined) return read(LIST_PULL_REVIEWS.id, { number: p.number, perPage: 100, maxPages: REVIEW_PAGES }, `read the reviews of pull request #${p.number}: was ${maintainer}'s approval dismissed?`);
  refs.push(reviewsRead.record.ref);
  const reviewItems = items(reviewsRead);
  if (reviewItems === undefined) return no(`the reviews could not be read (${clipped(reviewsRead.failure ?? "no items")})`);
  if (!complete(reviewsRead)) return no(`the reviews were not all read (more than ${REVIEW_PAGES * 100}), so a request for changes may be missed`);
  const reviews = reviewsOf(reviewItems);
  // A pull request whose maintainer decision is not a dismissal needs no timeline read at all.
  const early = standingApproval(reviews, [], maintainer);
  if (!early.ok && early.fromReviews) return no(early.reason);

  // (3) Why it was dismissed.
  const dismissalsRead = latest(evidence, LIST_REVIEW_DISMISSALS.id, stale);
  if (dismissalsRead === undefined) return read(LIST_REVIEW_DISMISSALS.id, { number: p.number, perPage: 100, maxPages: DISMISSAL_PAGES }, `read the review dismissals of pull request #${p.number}: did a push dismiss ${maintainer}'s approval?`);
  refs.push(dismissalsRead.record.ref);
  const dismissalItems = items(dismissalsRead);
  if (dismissalItems === undefined) return no(`the review dismissals could not be read (${clipped(dismissalsRead.failure ?? "no items")})`);
  const standing = standingApproval(reviews, dismissalsOf(dismissalItems), maintainer);
  if (!standing.ok) return no(!complete(dismissalsRead) && /holds no dismissal/.test(standing.reason) ? `${standing.reason} (and the timeline was not all read)` : standing.reason);
  const anchor = standing.anchor;
  const anchorSha = anchor.commit!;
  if (anchorSha === p.headSha) return no(`${maintainer}'s approval ${anchor.id} was given on this very head: nothing changed since`);

  // (5) The change at the anchored commit and at the head, against the base.
  const changelog = profile.fix.changelog?.path;
  const paths = changelog === undefined ? [] : [changelog];
  const compare = (sha: string, why: string): Reapproving => read(COMPARE_COMMITS.id, { base: p.baseRef, head: sha, ...(paths.length > 0 ? { linesOf: paths } : {}), perPage: 100, maxPages: 4 }, why);
  const compares = jobResults(evidence, COMPARE_COMMITS.id, REAPPROVE_STAGE).filter((r) => !(r.failure !== undefined && stale(r.record)));
  // The anchored commit first (a force-push may have removed it), the head second: the results are in the order they were asked.
  const anchored = compares[0];
  if (anchored === undefined) return compare(anchorSha, `compare ${short(anchorSha)} (${maintainer}'s approval ${anchor.id}) with ${p.baseRef}: what did the person approve?`);
  refs.push(anchored.record.ref);
  const anchoredItems = items(anchored);
  if (anchoredItems === undefined) return no(`the approved commit ${short(anchorSha)} cannot be read (${clipped(anchored.failure ?? "no files")}): GitHub may no longer serve it after a force-push`);
  if (!complete(anchored)) return no(`the change of the approved commit ${short(anchorSha)} is too large to read whole`);
  const current = compares[1];
  if (current === undefined) return compare(p.headSha, `compare ${head12} with ${p.baseRef}: what does the head change now?`);
  refs.push(current.record.ref);
  const currentItems = items(current);
  if (currentItems === undefined) return no(`the change of ${head12} cannot be read (${clipped(current.failure ?? "no files")})`);
  if (!complete(current)) return no(`the change of ${head12} is too large to read whole`);
  const same = sameChange(filesOf(anchoredItems), filesOf(currentItems), paths);
  if (!same.same) return no(`${same.reason}, from the approved ${short(anchorSha)}`);
  const compared = `code (every file but ${paths.length > 0 ? paths.join(", ") : "none excluded"}) patch-id equal and changelog entry equal against ${p.baseRef}`;

  // (6) The approval itself, bound to the head compared.
  const approves = jobResults(evidence, APPROVE_PULL.id, REAPPROVE_STAGE).filter((r) => !(r.failure !== undefined && stale(r.record)));
  const last = approves.at(-1);
  const body = [
    `Automatic re-approval by GraphLoom (merge.reapproveAfterUpdate): ${maintainer}'s approval of ${short(anchorSha)}${anchor.url !== null ? ` (${anchor.url})` : ""} was dismissed by a push, and ${head12} changes the same thing: ${compared}.`,
    "Only this case is re-approved; a change to the code or to the changelog entry is not, and a manual dismissal never is.",
  ].join("\n\n");
  const approve = (again: boolean): Reapproving => ({ kind: "job", job: { stageId: REAPPROVE_STAGE, executorId: APPROVE_PULL.id, effect: "write", input: { owner, repo, number: p.number, expectedHead: p.headSha, anchor: anchorSha, body, idempotencyKey: `reapprove-${head12}` }, summary: `re-approve pull request #${p.number} at ${head12}${again ? " again (the last attempt's outcome was unknown)" : ""}: ${maintainer}'s approval of ${short(anchorSha)} was dismissed by a push and the change is the same` } });
  if (last === undefined) {
    if (!granted) return { kind: "not-enabled", refs, reason: `${maintainer}'s approval of ${short(anchorSha)} was dismissed by a push and ${head12} changes the same thing (${compared}), but re-approving is not enabled here: the runner config sets no github.approveTokenEnv, so graphloom.github/approve-pull may not write` };
    return approve(false);
  }
  refs.push(last.record.ref);
  const github = last.github as { outcome?: unknown; error?: unknown; status?: unknown } | undefined;
  // A failure with no outcome, or one that stayed unknown: the executor reads the reviews first, so another attempt cannot approve twice.
  const unknown = (): Reapproving => (stale(last.record) || approves.length < MAX_REAPPROVE_ATTEMPTS ? approve(true) : { kind: "failed", refs, reason: `the approval's outcome is ${String(github?.outcome ?? "unknown")} after ${approves.length} attempts (${clipped(last.failure ?? String(github?.error ?? "no detail"))})` });
  if (github === undefined) return unknown();
  switch (github.outcome) {
    case "approved":
    case "reconciled":
      return { kind: "done", outcome: "reapproved", refs, reason: `re-approved pull request #${p.number} at ${head12}${github.outcome === "reconciled" ? " (found already approved)" : ""}: ${maintainer}'s approval of ${short(anchorSha)} was dismissed by a push, and ${compared}` };
    case "stale":
      return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} moved after its change was compared at ${head12}: nothing was approved` };
    case "refused":
      if (typeof github.status === "number") {
        return { kind: "refused", refs, reason: `GitHub refused the approval of ${head12} (${clipped(String(github.error ?? "no reason given"), 300)}). If the branch's protection requires approval of the most recent reviewable push by someone other than the pusher, the account behind github.approveTokenEnv cannot approve a push it made itself (pr-maintain pushes its changelog merge with github.pushTokenEnv's account): the rule, or the accounts, are the operator's to settle` };
      }
      return { kind: "done", outcome: "superseded", refs, reason: `pull request #${p.number} is no longer open: nothing was approved` };
    default:
      return unknown();
  }
}
