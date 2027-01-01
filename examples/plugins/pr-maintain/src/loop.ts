// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Which open pull requests a loop keeps current (docs/design-pr-maintain.md §8), as the hook protocol's pure, multi-round
 * `loopCandidates` (design-loop.md §14). The profile's `graphs["pr-maintain"].loop` names the author the issue-fix runs'
 * pull requests are opened as (and optionally a base branch, labels and a head-branch prefix); one read lists the open
 * pull requests of the issue-fix profile's `project` with GitHub's merge state, and a pull request is a candidate when
 * that state says it needs its head brought up: `behind` (or `blocked`, which GitHub reports for one waiting on a review
 * or a check whether or not it is also behind; Inspect ends such a run cheaply when it is not) or conflicting. With
 * `when: "conflicting"` (a merge queue) only a conflicting one is.
 *
 * The subject is the pull request at its head commit, `github:<owner>/<repo>#<N>@<12-hex>`: the loop starts at most one
 * run per key, so a pull request is maintained once per head. A push gives it a new head, and the next time the base
 * moves it is a new subject; a run that stopped for the operator holds only its own head's subject. A `blocked` one's
 * subject also names its base's head (`@<head>-<base>`), since its run may end up to date without a new head.
 */
import type { LoopCandidate, LoopCandidatesInput, LoopCandidatesReply, LoopNotice, LoopReadResult, LoopSkipped } from "@graphloom/sdk";
import { LIST_PULL_ACTIVITY, LIST_PULL_COMMITS, LIST_PULL_REVIEWS, LIST_PULL_STATES, LIST_QUEUE_HISTORY } from "./constants.js";
import { approvalInForce, headApproved, maintainerApprovalInForce } from "./contributor.js";
import { globToRegExp } from "./kit/metrics/generated.js";
import { REVIEW_PASSED_LABEL, STAGE_AWAITING_AUTHOR, STAGE_LABELS } from "./constants.js";
import { approvesCiOnApproval, ignoresCi, KEPT_REASON, keptFromPipeline, kindLabels, parseMaintainProfile, pendingReviewLabel, ProfileError, type Profile } from "./profile.js";
import { checksFailed, entryText, fullText, queuedBy, queueEntryOf, queueItemOf, queueMode, QUEUE_HISTORY_PAGES, removalStamp, removedText, standing, type QueueEntry, type QueueItem } from "./queue.js";
import { authorResponse, graphloomReviews, listedReplies, NECESSITY_ITEM, pullCommits, repliedText, reviewerOf, type AuthorReply } from "./rereview.js";
import { awaitsApproval, countedSuites, passes, type Suite } from "./suites.js";
import { leftover, type BaseWorkflow } from "./versions.js";
import { REAPPROVAL_SUFFIX, REMINDER_SUFFIX, REREVIEW_SUFFIX } from "./request.js";
import { byBot, DAY_MS, excludedByLabel, listedActivity, olderThan, plusDays, turnOf, uncovered } from "./waiting.js";

const PER_PAGE = 100;
/** Pages one read lists; more open pull requests than this are refused, never cut (the oldest would be dropped). */
const MAX_PAGES = 3;
const MAX_CANDIDATES = 500;
const REASON_CHARS = 512;
/** The protocol's limit on notices (MAX_LOOP_NOTICES), not imported: an older GraphLoom's SDK has none. */
const MAX_NOTICES = 20;

interface PullState {
  number: number;
  author: string | null;
  draft: boolean;
  labels: string[];
  headRef: string;
  headSha: string;
  headRepository: string | null;
  crossRepository: boolean;
  baseRef: string;
  baseSha: string | null;
  mergeable: string;
  mergeState: string;
  milestone: string | null;
  /** The first 100 changed files' paths, and how many there are (null when the listing did not say). */
  files: string[];
  fileTotal: number | null;
  /** Renames among the listed files, whose old paths the listing does not name. */
  fileRenames: number;
  /** Whether a check suite of the head awaits a maintainer's approval (`action_required`), other than a leftover one's (§22.3). */
  awaitingApproval: boolean;
  /** The suites of leftover waiting runs, which count for neither this nor `suitesPassed`. */
  leftovers: number;
  /** The object at `.github` on the base as the listing read it; null when it does not say. */
  baseGithub: string | null;
  maintainerCanModify: boolean;
  /** Whether the head has check suites that count (suites.ts) and every one of them completed passing (success, neutral or skipped). */
  suitesPassed: boolean;
  /** When the head's check suites last changed (the newest `updatedAt` among them), in whole seconds (base 36): a rerun of a job, a suite that finishes, changes it. Null when the listing did not say. */
  suiteStamp: string | null;
  /** GitHub's rollup of the head's checks and commit statuses: success, failure, error, pending or expected; null when it has none. */
  ciState: string | null;
  /** Each reviewer's latest review of any kind: who, its state (lower-case) and the commit it was given on. A comment takes the place of an earlier approval. */
  reviews: Review[];
  /**
   * What says whether the pull request is approved: each reviewer's latest decision, whatever they commented since (GraphLoom's own reviews
   * are comments, often from the maintainer's account). The listing's `opinionatedReviews` leaves out a reviewer whose latest decision was
   * dismissed, so the dismissed ones of `reviews` go last and win. `reviews` itself when an older executor does not say.
   */
  decisions: Review[];
  /** Whether the base branch has a merge queue, and the pull request's entry in it (§19). */
  mergeQueueEnabled: boolean;
  queueEntry: QueueEntry | null;
  /** When it was opened; null when the listing did not say. */
  createdAt: string | null;
  /** When the pull request's author last commented, in the conversation or in a review (§16.6); null when the listing did not say. */
  authorCommentedAt: number | null;
}

interface Review {
  user: string;
  state: string | null;
  commit: string | null;
  association: string | null;
  /** With `route.reReview.onReply`: when it was submitted, and how its body opens. */
  submittedAt: string | null;
  opening: string | null;
}

/** The reviews of a listing field, those without a reviewer left out. */
function reviewsOf(raw: unknown): Review[] {
  if (!Array.isArray(raw)) return [];
  const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return (raw as unknown[]).flatMap((r) => {
    if (r === null || typeof r !== "object") return [];
    const x = r as Record<string, unknown>;
    return typeof x.user === "string" ? [{ user: x.user, state: text(x.state), commit: text(x.commit), association: text(x.association), submittedAt: text(x.submittedAt), opening: text(x.opening) }] : [];
  });
}

/** The listing's read id in round 0, and in round 1's re-read: the evaluator forbids a read id repeated within a tick. */
const LISTING_ID = "pulls";
const LISTING_AGAIN_ID = "pulls-again";
/** The merge queue's history of the pull requests that are queued or could be (§19.4), read beside the listing's re-read. */
const QUEUE_HISTORY_ID = "queue-history";
/** The comments of the pull requests' authors (§16.6), read with `route.reReview.onReply` beside the listing's re-read. */
const REPLIES_ID = "rr-replies";
/** Who did what on the pull requests that could wait for their author (§23), read with `reminder.enabled` beside the listing's re-read. */
const REMINDERS_ID = "reminder-activity";
/** Pull requests one such read takes (the executor's own limit); of more, each tick reads others. */
const MAX_REMINDER_PULLS = 20;
/** Pull requests one history read takes (the executor's own limit); of more, each tick reads others. */
const MAX_QUEUE_HISTORY = 50;

/** The exclusivity group of real merges: at most one starts per tick. */
const MERGE_GROUP = "merge-live";
/** The exclusivity group of reminders: at most one starts per tick, the longest waiting first. */
const REMINDER_GROUP = "author-reminder";
/** The exclusivity group of pull requests to add to the merge queue: at most one starts per tick. */
const QUEUE_GROUP = "merge-queue";
const clean = (text: string): string => text.replace(/[\r\n\0]+/g, " ").slice(0, 300);

export function loopCandidates(input: LoopCandidatesInput): LoopCandidatesReply {
  let profile: Profile;
  try {
    profile = parseMaintainProfile(input.profile);
  } catch (err) {
    if (err instanceof ProfileError) return { refused: clean(err.message) };
    throw err;
  }
  const loop = profile.maintain.loop;
  if (loop === undefined) return { refused: `profile ${clean(profile.fix.name)} has no graphs["pr-maintain"].loop: name the author the pull requests are opened as, { "author": "<login>" }` };
  // `onReply` (§16.6): the listing also says when each author last commented.
  const onReply = profile.maintain.holds === "label" && profile.maintain.route?.reReview?.enabled === true && profile.maintain.route.reReview.onReply === true;
  // What the waiting runs are of, and those workflow files and `.github` on the base (§22.3), for the contributor loop alone.
  const waitingToo = profile.maintain.holds === "label" ? { waitingWorkflows: true, ...(onReply ? { authorActivity: true } : {}) } : {};
  if (input.round === 0) {
    return { reads: [{ id: LISTING_ID, executor: LIST_PULL_STATES, input: { owner: profile.owner, repo: profile.repo, perPage: PER_PAGE, maxPages: MAX_PAGES, ...(loop.base !== undefined ? { base: loop.base } : {}), ...waitingToo } }] };
  }
  const listed = listing(input.results);
  if (!listed.complete) return { refused: `more than ${PER_PAGE * MAX_PAGES} open pull requests in ${profile.owner}/${profile.repo}; graphs["pr-maintain"].loop.base narrows the listing` };
  const contributors = profile.maintain.holds === "label";
  const reviewing = contributors && (profile.maintain.route?.reReview?.enabled === true || profile.maintain.route?.advance?.enabled === true);
  const queueing = contributors && queueMode(profile.maintain);
  const reminding = contributors && profile.maintain.reminder?.enabled === true;
  if (!reviewing && !queueing && !reminding) return select(profile, listed.items);
  // Re-review (docs/design-pr-maintain.md §16): a round sees only the previous round's results, so the round that reads the
  // reviews and commits of the plausible pull requests reads the listing again beside them, and the next round decides. The merge
  // queue's history (§19.4) is read in that same round.
  const again = input.results.some((r) => r.id === LISTING_AGAIN_ID);
  const reads = reReviewReads(input.results) ?? (again ? new Map() : undefined);
  const mayWait = reminding ? remindable(profile, listed.items, input.now) : [];
  const first = selectContributors(profile, listed.items, reviewing ? { now: input.now, reads, replies: authorComments(input.results) } : undefined, queueing ? queueHistory(input.results) : undefined);
  if (reads === undefined && (first.plausible.length > 0 || first.queue.length > 0 || mayWait.length > 0)) {
    const withReplies = onReply && first.plausible.length > 0;
    const chosen = rotate(first.plausible, input.now, Math.min(MAX_REREVIEW_PULLS, Math.floor((MAX_READS - 1 - (first.queue.length > 0 ? 1 : 0) - (withReplies ? 1 : 0) - (mayWait.length > 0 ? 1 : 0)) / 2)));
    return {
      reads: [
        { id: LISTING_AGAIN_ID, executor: LIST_PULL_STATES, input: { owner: profile.owner, repo: profile.repo, perPage: PER_PAGE, maxPages: MAX_PAGES, ...(loop.base !== undefined ? { base: loop.base } : {}), ...waitingToo } },
        ...(first.queue.length > 0 ? [{ id: QUEUE_HISTORY_ID, executor: LIST_QUEUE_HISTORY.id, input: { owner: profile.owner, repo: profile.repo, numbers: rotate(first.queue, input.now, MAX_QUEUE_HISTORY), maxPages: QUEUE_HISTORY_PAGES } }] : []),
        ...(withReplies ? [{ id: REPLIES_ID, executor: LIST_PULL_ACTIVITY.id, input: { owner: profile.owner, repo: profile.repo, numbers: chosen, authorComments: true } }] : []),
        ...(mayWait.length > 0 ? [{ id: REMINDERS_ID, executor: LIST_PULL_ACTIVITY.id, input: { owner: profile.owner, repo: profile.repo, numbers: rotate(mayWait.map((p) => p.number), input.now, MAX_REMINDER_PULLS), events: true } }] : []),
        ...chosen.flatMap((n) => [
          { id: `rr-reviews-${n}`, executor: LIST_PULL_REVIEWS.id, input: { owner: profile.owner, repo: profile.repo, number: n, perPage: 100, maxPages: 3 } },
          { id: `rr-commits-${n}`, executor: LIST_PULL_COMMITS.id, input: { owner: profile.owner, repo: profile.repo, number: n, perPage: 100, maxPages: 3 } },
        ]),
      ],
    };
  }
  return reminding ? withReminders(profile, first.reply, mayWait, input.results.find((r) => r.id === REMINDERS_ID), input.now, input.notices === true) : first.reply;
}

/**
 * The pull requests that could wait for their author (§23), from the listing alone: a contributor's, old enough, no draft, not in the
 * merge queue, on no hold and with no review pending, in the loop's own label selection.
 */
function remindable(profile: Profile, items: PullState[], now: string): PullState[] {
  const m = profile.maintain;
  const any = (m.loop?.labels?.any ?? []).map((l) => l.toLowerCase());
  const none = (m.loop?.labels?.none ?? []).map((l) => l.toLowerCase());
  return items.filter((p, i) => {
    const labels = p.labels.map((l) => l.toLowerCase());
    return items.findIndex((x) => x.number === p.number) === i && !p.draft && p.queueEntry === null && p.author !== null && p.author.toLowerCase() !== m.loop!.author.toLowerCase() &&
      (any.length === 0 || labels.some((l) => any.includes(l))) && !labels.some((l) => none.includes(l)) && excludedByLabel(p.labels, m) === undefined &&
      p.createdAt !== null && olderThan({ at: p.createdAt }, m.reminder!.remindDays, now);
  });
}

/**
 * The reply with what waits for its author (§23): a subject for each pull request whose reminder is due, the longest waiting first and one
 * per tick, and for the others a reason not to start one: when the reminder is due, or that the wait is the maintainer's to decide. The
 * subject names the newest message not answered and the one that is due, so each pair is looked at once, and no head: our merge of the base
 * leaves the wait as it is. A wait that is the maintainer's to decide is a notice too, where GraphLoom takes them (an older one refuses
 * the reply). Whether a message asks for anything is the run's to say, which reads its words.
 */
function withReminders(profile: Profile, reply: LoopCandidatesReply, pulls: PullState[], result: LoopReadResult | undefined, now: string, takesNotices: boolean): LoopCandidatesReply {
  if (pulls.length === 0 || !("candidates" in reply)) return reply;
  const m = profile.maintain;
  const config = m.reminder!;
  const repo = `github:${profile.owner}/${profile.repo}`;
  const candidates = [...(reply.candidates ?? [])];
  const skipped = [...(reply.skipped ?? [])];
  const skip = (key: string, reason: string): void => { if (skipped.length < MAX_CANDIDATES) skipped.push({ key, reason: reason.slice(0, REASON_CHARS) }); };
  const read = readItems(result);
  if ("problem" in read) {
    skip(`${repo}@author-reminders`, `author reminders: what happened on the pull requests could not be read (${clean(read.problem)}); looked at again next tick`);
    return { ...reply, candidates, skipped };
  }
  const due: Array<{ at: string; number: number; candidate: LoopCandidate }> = [];
  const notices: LoopNotice[] = [];
  for (const raw of read.items) {
    const p = pulls.find((x) => x.number === (raw as { number?: unknown } | null)?.number);
    const activity = listedActivity(raw);
    if (p === undefined || activity === undefined) continue;
    if (byBot(raw)) { skip(`${repo}#${p.number}@waiting`, "no reminder: its author is a bot"); continue; }
    const turn = turnOf(activity, { author: p.author!, maintainer: m.loop!.author, reviewer: reviewerOf(m) ?? m.loop!.author, head: p.headSha, conflicts: p.mergeable === "conflicting" || p.mergeState === "dirty", ciRed: p.ciState === "failure" || p.ciState === "error" });
    const subject = `${repo}#${p.number}@waiting`;
    if (turn.kind === "ours") { skip(subject, `no reminder: ${turn.reason}`); continue; }
    if (turn.kind === "none") continue;
    const open = uncovered(turn.asks, turn.reminders);
    const old = open.find((x) => olderThan(x, config.remindDays, now));
    if (old !== undefined) {
      due.push({ at: old.at, number: p.number, candidate: { key: `${subject}-${open[0]!.id}-${old.id}-remind${config.dryRun ? "" : "-live"}`, taskArgs: [`${profile.owner}/${profile.repo}#${p.number} ${REMINDER_SUFFIX}`], exclusive: REMINDER_GROUP } });
      continue;
    }
    if (open.length > 0) { skip(`${subject}-${open[0]!.id}`, `${open[0]!.label} of ${open[0]!.at} has no answer yet; a reminder is due from ${plusDays(open[0]!.at, config.remindDays)}`); continue; }
    // Reminded in this waiting period. The steps after it come no sooner than they would after a reminder on time.
    const last = turn.reminders.at(-1)!;
    const start = turn.asks.find((x) => x.id === last.of) ?? turn.asks[0]!;
    const settled = olderThan(last, config.reportDays - config.remindDays, now);
    const step = settled && olderThan(start, config.readyToCloseDays, now) ? "close" : settled && olderThan(start, config.reportDays, now) ? "decide" : undefined;
    const wait = `its author has not answered ${start.label} of ${start.at}, and was reminded on ${last.at}`;
    skip(`${subject}-${start.id}`, step === "close" ? `ready to close, the maintainer's to decide: ${wait}` : step === "decide" ? `the maintainer's to decide, finish the change or announce that it will be closed: ${wait}` : wait);
    if (step === undefined || !takesNotices || notices.length >= MAX_NOTICES) continue;
    const days = Math.floor((Date.parse(now) - Date.parse(start.at)) / DAY_MS);
    notices.push({ id: `${subject}-${start.id}-${step}`, text: `${profile.owner}/${profile.repo}#${p.number} ${step === "close" ? "is ready to close" : "is yours to decide"}: its author has not answered for ${days} days (since ${start.at}, reminded on ${last.at}). ${step === "close" ? "Close it, or finish the change on the same pull request" : "Finish the change on the same pull request, or announce that it will be closed"}: https://github.com/${profile.owner}/${profile.repo}/pull/${p.number}` });
  }
  due.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.number - b.number);
  for (const d of due) if (candidates.length < MAX_CANDIDATES) candidates.push(d.candidate);
  return { ...reply, candidates, ...(skipped.length > 0 ? { skipped } : {}), ...(notices.length > 0 ? { notices } : {}) };
}

/** Reads one round makes at most (docs/design-loop.md §14.1). */
const MAX_READS = 8;
/** Pull requests whose reviews and commits one tick reads for re-review: two reads each, beside the listing and what else the round reads. */
const MAX_REREVIEW_PULLS = 3;

/** `count` of `numbers` (all, in their order, when there are no more), starting at a place `now` picks, so none is starved by the ones before it. */
function rotate(numbers: readonly number[], now: string, count: number): number[] {
  if (numbers.length <= count) return [...numbers];
  let h = 0;
  for (const ch of now) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const start = h % numbers.length;
  return Array.from({ length: count }, (_, i) => numbers[(start + i) % numbers.length]!);
}

type ReReviewReads = Map<number, { reviews?: LoopReadResult; commits?: LoopReadResult }>;

/** The re-review reads of the previous round, by pull request; undefined when there were none (the first decision round). */
function reReviewReads(results: readonly LoopReadResult[]): ReReviewReads | undefined {
  const out: ReReviewReads = new Map();
  for (const r of results) {
    const m = /^rr-(reviews|commits)-(\d+)$/.exec(r.id);
    if (m === null) continue;
    const n = Number(m[2]);
    out.set(n, { ...out.get(n), [m[1]!]: r });
  }
  return out.size > 0 ? out : undefined;
}

/** The author's comments `list-pull-activity` listed, by pull request; or why they could not be read. */
type AuthorComments = { items: Map<number, unknown[]> } | { problem: string };

function authorComments(results: readonly LoopReadResult[]): AuthorComments {
  const list = readItems(results.find((r) => r.id === REPLIES_ID));
  if ("problem" in list) return list;
  const items = new Map<number, unknown[]>();
  for (const raw of list.items) {
    const x = raw as { number?: unknown; authorComments?: unknown } | null;
    if (x !== null && typeof x === "object" && typeof x.number === "number" && Array.isArray(x.authorComments)) items.set(x.number, x.authorComments);
  }
  return { items };
}

/** The queue history of the previous round, by pull request (`read` false: none was asked for), or why it could not be read. */
type QueueHistory = { read: false } | { read: true; items: Map<number, QueueItem>; problem?: string };

function queueHistory(results: readonly LoopReadResult[]): QueueHistory {
  const r = results.find((x) => x.id === QUEUE_HISTORY_ID);
  if (r === undefined && !results.some((x) => x.id === LISTING_AGAIN_ID)) return { read: false };
  const items = new Map<number, QueueItem>();
  if (r === undefined) return { read: true, items };
  const list = readItems(r);
  if ("problem" in list) return { read: true, items, problem: list.problem };
  for (const raw of list.items) {
    const item = queueItemOf(raw);
    if (item !== undefined) items.set(item.number, item);
  }
  return { read: true, items };
}

/** A read's GitHub output, its items and whether they are all of them; undefined when the read failed. */
function readItems(r: LoopReadResult | undefined): { items: unknown[]; complete: boolean } | { problem: string } {
  if (r === undefined) return { problem: "not read" };
  if (!r.ok) return { problem: (r.error ?? "the read failed").slice(0, 200) };
  const payload = r.output as { github?: unknown } | undefined;
  const out = (payload !== undefined && payload !== null && typeof payload === "object" && "github" in payload ? payload.github : payload) as { items?: unknown; page?: { complete?: unknown } } | undefined;
  if (out === undefined || out === null || typeof out !== "object" || !Array.isArray(out.items)) return { problem: "no items" };
  return { items: out.items, complete: out.page?.complete === true };
}

/** Whether at least one of the head's check suites counts, and every one that does passed. */
function suitesPass(suites: readonly unknown[] | undefined): boolean {
  if (suites === undefined || suites.some((c) => c === null || typeof c !== "object")) return false;
  const { counted } = countedSuites(suites as Suite[]);
  return counted.length > 0 && counted.every(passes);
}

/** A base branch as the listing read it beside the pull requests (`waitingWorkflows`): its `.github`, and the waiting runs' workflow files. */
interface ListedBase {
  github: string | null;
  workflow: (path: string) => BaseWorkflow;
}

function basesOf(raw: unknown): Map<string, ListedBase> {
  const out = new Map<string, ListedBase>();
  for (const b of Array.isArray(raw) ? (raw as Array<Record<string, unknown> | null>) : []) {
    if (b === null || typeof b !== "object" || typeof b.ref !== "string" || b.problem !== undefined) continue;
    const files = Array.isArray(b.workflows) ? (b.workflows as Array<{ path?: unknown; found?: unknown; text?: unknown }>) : [];
    out.set(b.ref, {
      github: typeof b.github === "string" ? b.github : null,
      workflow: (path) => {
        const f = files.find((x) => x?.path === path);
        return f === undefined || typeof f.found !== "boolean" ? undefined : { found: f.found, text: typeof f.text === "string" ? f.text : null };
      },
    });
  }
  return out;
}

/** The head's check suites without those of leftover waiting runs; undefined when the listing has none. */
function suitesThatMatter(suites: unknown, base: ListedBase | undefined): { suites: unknown[] | undefined; leftovers: number } {
  if (!Array.isArray(suites)) return { suites: undefined, leftovers: 0 };
  const kept = base === undefined ? suites : suites.filter((c) => !(c !== null && typeof c === "object" && awaitsApproval(c as Suite) && leftover((c as { workflow?: { event?: unknown; path?: unknown } | null }).workflow, base.workflow)));
  return { suites: kept, leftovers: suites.length - kept.length };
}

/** The newest `updatedAt` among the head's check suites, as base-36 seconds; null when none says. */
function suiteStampOf(suites: unknown): string | null {
  if (!Array.isArray(suites)) return null;
  const times = suites.flatMap((c) => {
    const t = c !== null && typeof c === "object" && typeof (c as { updatedAt?: unknown }).updatedAt === "string" ? Date.parse((c as { updatedAt: string }).updatedAt) : Number.NaN;
    return Number.isNaN(t) ? [] : [t];
  });
  return times.length === 0 ? null : Math.floor(Math.max(...times) / 1000).toString(36);
}

function listing(results: LoopReadResult[]): { items: PullState[]; complete: boolean } {
  // The listing of the newest round: the re-read of round 1 when there is one, else round 0's.
  const result = results.find((r) => r.id === LISTING_AGAIN_ID) ?? results.find((r) => r.id === LISTING_ID);
  const others = results.filter((r) => r.id !== LISTING_ID && r.id !== LISTING_AGAIN_ID && r.id !== QUEUE_HISTORY_ID && r.id !== REPLIES_ID && r.id !== REMINDERS_ID && !/^rr-(reviews|commits)-\d+$/.test(r.id));
  if (result === undefined || others.length > 0) throw new Error(`expected the one pull request listing, got ${results.length} result(s)`);
  if (!result.ok) throw new Error(`listing pull requests failed: ${(result.error ?? "no reason given").slice(0, 300)}`);
  const payload = result.output as { github?: unknown } | undefined;
  const output = (payload !== undefined && payload !== null && typeof payload === "object" && "github" in payload ? payload.github : payload) as { items?: unknown; bases?: unknown; page?: { complete?: unknown } } | undefined;
  if (output === undefined || output === null || typeof output !== "object" || !Array.isArray(output.items) || typeof output.page?.complete !== "boolean") throw new Error("listing pull requests returned no items and page");
  const items: PullState[] = [];
  const bases = basesOf(output.bases);
  for (const raw of output.items as Record<string, unknown>[]) {
    if (raw === null || typeof raw !== "object" || !Number.isSafeInteger(raw.number) || typeof raw.headSha !== "string" || !/^[0-9a-f]{40,64}$/.test(raw.headSha)) continue;
    const reviews = reviewsOf(raw.reviews);
    const base = typeof raw.baseRef === "string" ? bases.get(raw.baseRef) : undefined;
    const { suites, leftovers } = suitesThatMatter(raw.checkSuites, base);
    items.push({
      number: raw.number as number,
      author: typeof raw.author === "string" ? raw.author : null,
      draft: raw.draft === true,
      labels: Array.isArray(raw.labels) ? raw.labels.filter((l): l is string => typeof l === "string") : [],
      headRef: typeof raw.headRef === "string" ? raw.headRef : "",
      headSha: raw.headSha,
      headRepository: typeof raw.headRepository === "string" ? raw.headRepository : null,
      crossRepository: raw.crossRepository === true,
      baseRef: typeof raw.baseRef === "string" ? raw.baseRef : "",
      baseSha: typeof raw.baseSha === "string" && /^[0-9a-f]{40,64}$/.test(raw.baseSha) ? raw.baseSha : null,
      mergeable: typeof raw.mergeable === "string" ? raw.mergeable : "unknown",
      mergeState: typeof raw.mergeState === "string" ? raw.mergeState : "unknown",
      milestone: raw.milestone !== null && typeof raw.milestone === "object" && typeof (raw.milestone as { title?: unknown }).title === "string" ? (raw.milestone as { title: string }).title : null,
      files: Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === "string") : [],
      fileTotal: typeof raw.fileTotal === "number" ? raw.fileTotal : null,
      // Unknown counts as a rename: the listing cannot then call the pull request documents-only.
      fileRenames: typeof raw.fileRenames === "number" ? raw.fileRenames : 1,
      reviews,
      decisions: Array.isArray(raw.opinionatedReviews) ? [...reviewsOf(raw.opinionatedReviews), ...reviews.filter((r) => r.state === "dismissed")] : reviews,
      ciState: typeof raw.ciState === "string" ? raw.ciState.toLowerCase() : null,
      suitesPassed: suitesPass(suites),
      suiteStamp: suiteStampOf(raw.checkSuites),
      mergeQueueEnabled: raw.mergeQueueEnabled === true,
      queueEntry: queueEntryOf(raw.queueEntry),
      createdAt: typeof raw.createdAt === "string" && !Number.isNaN(Date.parse(raw.createdAt)) ? raw.createdAt : null,
      authorCommentedAt: typeof raw.authorCommentedAt === "string" && !Number.isNaN(Date.parse(raw.authorCommentedAt)) ? Date.parse(raw.authorCommentedAt) : null,
      leftovers,
      baseGithub: base?.github ?? null,
      maintainerCanModify: raw.maintainerCanModify === true,
      awaitingApproval: suites !== undefined && suites.some((c) => c !== null && typeof c === "object" && typeof (c as { conclusion?: unknown }).conclusion === "string" && (c as { conclusion: string }).conclusion.toLowerCase() === "action_required"),
    });
  }
  return { items, complete: output.page.complete };
}

/** The candidates in the listing's order (oldest first), and the pull requests of the author the loop looked at and does not start, with why. */
function select(profile: Profile, items: PullState[]): LoopCandidatesReply {
  if (profile.maintain.holds === "label") return selectContributors(profile, items).reply;
  const loop = profile.maintain.loop!;
  const any = (loop.labels?.any ?? []).map((l) => l.toLowerCase());
  const none = new Set((loop.labels?.none ?? []).map((l) => l.toLowerCase()));
  const candidates: LoopCandidate[] = [];
  const skipped: LoopSkipped[] = [];
  const seen = new Set<number>();
  for (const p of items) {
    if (seen.has(p.number)) continue;
    seen.add(p.number);
    // Only the author's pull requests are the loop's to look at; the others are not mentioned.
    if (p.author === null || p.author.toLowerCase() !== loop.author.toLowerCase()) continue;
    const labels = p.labels.map((l) => l.toLowerCase());
    if (any.length > 0 && !labels.some((l) => any.includes(l))) continue;
    if (labels.some((l) => none.has(l))) continue;
    if (loop.headPrefix !== undefined && !p.headRef.startsWith(loop.headPrefix)) continue;
    const ref = `${profile.owner}/${profile.repo}#${p.number}`;
    // A `blocked` one may well be up to date, and its run then ends without a push, keeping its head: its subject also
    // names the base's head, so the same head is looked at again once the base moves.
    const blockedOnly = p.mergeState === "blocked" && p.mergeable !== "conflicting";
    const key = `github:${ref}@${p.headSha.slice(0, 12)}${blockedOnly && p.baseSha !== null ? `-${p.baseSha.slice(0, 12)}` : ""}`;
    const skip = (reason: string): void => {
      if (skipped.length < MAX_CANDIDATES) skipped.push({ key, reason: reason.length <= REASON_CHARS ? reason : `${reason.slice(0, REASON_CHARS - 3)}...` });
    };
    // GitHub merges the queued head, so a push now would be left out of the merge (§19.6).
    if (queueMode(profile.maintain) && p.queueEntry !== null) { skip(`in the merge queue: ${entryText(p.queueEntry)}`); continue; }
    if (p.draft && loop.drafts !== true) { skip("draft: the loop keeps drafts only with graphs[\"pr-maintain\"].loop.drafts"); continue; }
    if (p.crossRepository) { skip(`its head is in ${p.headRepository ?? "a deleted fork"}, which the loop does not fetch: write the task with graphloom task new pr-maintain ${ref}`); continue; }
    const conflicting = p.mergeable === "conflicting" || p.mergeState === "dirty";
    const behind = p.mergeState === "behind" || p.mergeState === "blocked";
    if (!conflicting && (p.mergeable === "unknown" || p.mergeState === "unknown")) { skip("GitHub is still computing whether it merges: read again next tick"); continue; }
    if (!conflicting && !behind) { skip(`up to date (GitHub: ${p.mergeState})`); continue; }
    if (!conflicting && profile.maintain.when === "conflicting") { skip(`${p.mergeState} without a conflict, and the profile keeps pull requests current only when they conflict (when: conflicting)`); continue; }
    if (candidates.length < MAX_CANDIDATES) candidates.push({ key, taskArgs: [`${ref} at ${p.headSha}`] });
  }
  return skipped.length > 0 ? { candidates, skipped } : { candidates };
}

/** Eight hex digits that differ when `text` does (FNV-1a); the hook has no crypto to import. */
function digest(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

/**
 * What a subject adds to the head when the run is to approve its waiting runs (§22.4): `-ci-approval`, the `.github` version of the base the
 * waiting runs are checked against, and a digest of what else the answer depends on, the profile's approval policy and, with
 * `ci.freshRun`, what a fresh run needs of the pull request. A listing without the version gives the subject it had before 0.27.0.
 */
function approvalSubject(profile: Profile, p: PullState, approved: boolean, pending: string | undefined): string {
  const m = profile.maintain;
  if (p.baseGithub === null) return approvesCiOnApproval(m) ? "-ci-approval" : "";
  const ci = m.ci;
  const policy = [ci?.autoApprove === true, ci?.trustedWorkflows ?? [], ci?.protectedPaths ?? profile.fix.protectedPaths, ...(ci?.freshRun === true ? ["fresh", m.merge?.reapproveBaseMerge === true, approved, p.decisions.some((d) => d.state === "changes_requested"), p.maintainerCanModify, pending ?? null] : [])];
  return `-ci-approval-${p.baseGithub.slice(0, 12)}-${digest(JSON.stringify(policy))}`;
}

/** A pull request a run adds to the merge queue, or judges after the queue removed it (§19). `place`: it may take a place in the queue. */
interface QueueOffer {
  number: number;
  first: boolean;
  base: string;
  key: string;
  taskArgs: string[];
  skip: (reason: string) => void;
  place: boolean;
}

/**
 * The contributor loop's selection (docs/design-pr-maintain.md §13.6): every other author's open pull request, forks
 * included, never the maintainer's (`loop.author`, unless `loop.includeAuthor`) or a draft, when any of these
 * holds: it conflicts with its base; it is behind and about to merge (`gl:review-passed`, or approved by the maintainer; behind
 * alone is not enough, since every merge puts every open pull request behind) or, with `update.scope: "all"`, simply behind; its
 * runs await approval (with `update.scope: "all"`, only where the maintainer's approval is in force); it lacks a kind label of the
 * profile's `routing` or a milestone. A documents-only one (every listed file matches `documents`) gets no branch work but
 * being brought up to date when behind (approved, or under `update.scope: "all"`); then it is not listed for routing.
 *
 * Subject keys: Describe or Approve work only is `…@<head12>`, looked at once per head (runs to approve under `ci.approveWhen:
 * "approved"` are `…@<head12>-ci-approval`, §21; with the base's `.github` version and the policy, §22.4); branch work due is `…@<head12>-<base12>`, so a moved base lists it again.
 */
function selectContributors(profile: Profile, items: PullState[], rr?: { now: string; reads: ReReviewReads | undefined; replies: AuthorComments }, history?: QueueHistory): { reply: LoopCandidatesReply; plausible: number[]; /** The pull requests whose queue history the next round reads, those that could be queued first. */ queue: number[] } {
  const plausible: number[] = [];
  const offers: QueueOffer[] = [];
  const queued: number[] = [];
  const m = profile.maintain;
  const loop = m.loop!;
  const any = (loop.labels?.any ?? []).map((l) => l.toLowerCase());
  const none = new Set((loop.labels?.none ?? []).map((l) => l.toLowerCase()));
  const kinds = kindLabels(m);
  const documents = (m.documents ?? []).map(globToRegExp);
  // §21: CI plays no part in Route, Re-review and Advance; waiting runs are approved only where the approval is in force.
  const noCi = ignoresCi(m);
  const ciOnApproval = approvesCiOnApproval(m);
  const candidates: LoopCandidate[] = [];
  const skipped: LoopSkipped[] = [];
  const mergeLive: Array<{ number: number; key: string; taskArgs: string[] }> = [];
  const reapproving = new Map<string, string>();
  const seen = new Set<number>();
  for (const p of items) {
    if (seen.has(p.number)) continue;
    seen.add(p.number);
    // The maintainer's pull requests are the author loop's; drafts are not ready. Neither is mentioned.
    if (p.draft || (loop.includeAuthor !== true && p.author !== null && p.author.toLowerCase() === loop.author.toLowerCase())) continue;
    const labels = p.labels.map((l) => l.toLowerCase());
    if (any.length > 0 && !labels.some((l) => any.includes(l))) continue;
    if (labels.some((l) => none.has(l))) continue;
    const ref = `${profile.owner}/${profile.repo}#${p.number}`;
    const head = `github:${ref}@${p.headSha.slice(0, 12)}`;
    const skip = (key: string, reason: string): void => {
      if (skipped.length < MAX_CANDIDATES) skipped.push({ key, reason: reason.length <= REASON_CHARS ? reason : `${reason.slice(0, REASON_CHARS - 3)}...` });
    };
    // With `merge.via: "queue"` (§19) a queued pull request is left alone: GitHub tests and merges the queued head, and a push now would be left out.
    if (history !== undefined && p.queueEntry !== null) {
      queued.push(p.number);
      const read = history.read ? history.items.get(p.number)?.queueEntry : undefined;
      const gone = headApproved(p.decisions, loop.author, p.author, p.headSha, m.merge?.selfApproval) ? "" : "; its current head is not approved";
      skip(head, `in the merge queue: ${entryText({ ...p.queueEntry, ...(read !== null && read !== undefined ? { atHead: read.atHead ?? null } : {}) })}${gone}`);
      continue;
    }
    // A hold applies no label (docs/design-pr-maintain.md §13.9): the next head or base is a new subject and is judged afresh, and
    // the hold's comment is one per head and reason. A label the maintainer sets by hand is theirs; `loop.labels.none` names one the loop must skip.
    // A rename's old path is not in the listing, so a listing with one never calls it documents-only (Describe judges both paths).
    let pendingSkip: string | undefined;
    const documentsOnly = documents.length > 0 && p.fileRenames === 0 && p.fileTotal !== null && p.fileTotal > 0 && p.fileTotal <= p.files.length && p.files.every((f) => documents.some((re) => re.test(f)));
    const conflicting = p.mergeable === "conflicting" || p.mergeState === "dirty";
    const approved = headApproved(p.decisions, loop.author, p.author, p.headSha, m.merge?.selfApproval);
    // `update.scope: "all"` keeps every behind pull request current, approved or not; CI is approved only where the maintainer's approval is in force (§13.4).
    const scopeAll = m.update?.scope === "all";
    const inForce = approvalInForce(p.decisions, loop.author, p.author, m.merge?.selfApproval);
    // A pull request with a review pending (its trigger label) is not updated: the new head would supersede the review (§13.4.1).
    const pending = pendingReviewLabel(m, labels);
    const behind = !conflicting && p.mergeState === "behind";
    const updateWanted = behind && (scopeAll || labels.includes(REVIEW_PASSED_LABEL) || approved);
    const behindDue = updateWanted && pending === undefined;
    // A documents-only pull request has branch work only to be brought up to date once approved (Describe ends the rest).
    const branchWork = documentsOnly ? behindDue : conflicting || behindDue;
    // Merge-ready (§14): approved by the maintainer on this head, GitHub says clean, every check passed. Or GitHub says unstable, and a leftover
    // waiting run is all that is not passing (§22.3): its rollup of every check and commit status is success.
    const unstable = p.mergeState === "unstable" && p.leftovers > 0 && p.ciState === "success";
    const mergeReady = m.merge !== undefined && !conflicting && (p.mergeState === "clean" || unstable) && approved && p.suitesPassed;
    // Its own subject: no earlier run of this head, which may have ended on that state, stands for it.
    const mergeHead = unstable ? `${head}-leftover` : head;
    if (history !== undefined && mergeReady) {
      // Added to the merge queue (§19.4), or why not. Nothing here merges it directly.
      const block = m.merge!.blockLabels.find((b) => labels.includes(b.toLowerCase()));
      if (block !== undefined) { skip(head, `ready for the merge queue, but it carries ${block}`); continue; }
      if (!p.mergeQueueEnabled) { skip(head, `not queued: merge.via is "queue" and ${p.baseRef} has no merge queue`); continue; }
      const first = m.merge!.queue?.firstLabel !== undefined && labels.includes(m.merge!.queue.firstLabel.toLowerCase());
      const live = m.merge!.enabled && !m.merge!.dryRun;
      const onBase = p.baseSha !== null ? `-${p.baseSha.slice(0, 12)}` : "";
      const offer: QueueOffer = { number: p.number, first, base: p.baseRef, key: `${mergeHead}-queue${live ? `${onBase}-live` : ""}`, taskArgs: [`${ref} at ${p.headSha}`], skip: (reason: string) => skip(head, reason), place: true };
      if (!history.read) { offers.push(offer); continue; }
      const item = history.items.get(p.number);
      const s = item !== undefined && item.headSha === p.headSha ? standing(item) : undefined;
      if (s?.kind === "free") offers.push(offer);
      // Its checks failed in the queue at this head (§19.5): the run judges the first removal, and queues it once more or returns it to its
      // author; after a second it is returned, which needs no place in the queue. The subject names the removal, so each gets a run, and the
      // base while the run may have ended before its work was due; with gl:awaiting-author on it, one last look per removal is enough.
      else if (s?.kind === "removed" && s.settled && checksFailed(s) && (m.merge!.enabled || m.merge!.dryRun)) offers.push({ ...offer, place: s.times === 1, key: `${head}-queue-r${removalStamp(s.last)}${live ? `${labels.includes(STAGE_AWAITING_AUTHOR) ? "" : onBase}-live` : ""}` });
      else skip(head, s === undefined ? `not queued: ${history.problem !== undefined ? `its merge queue history could not be read (${history.problem})` : "its merge queue history was not read this tick; looked at again next tick"}` : s.kind === "removed" ? removedText(s) : s.kind === "unknown" ? `not queued: ${s.why}` : "not queued: the merge queue changed while it was read; looked at again next tick");
      continue;
    }
    // Re-approval (§14.6): the maintainer's latest decision is a dismissal (GitHub dismisses a stale approval on a push), nothing
    // else is due on the branch, and the profile asks for it. Whether a push dismissed it, and whether the change is the one the
    // person approved, are the run's to read (the listing names neither); a dismissal by hand ends such a run with its reason.
    if (m.merge?.reapproveAfterUpdate === true && !conflicting && !branchWork && maintainerApprovalInForce(p.decisions, loop.author).decision === "dismissed") {
      // Its own subject, ahead of any other work due on the head and sharing an exclusivity group with it: the check starts first,
      // and once it has settled (any outcome: the hub knows its key and it no longer uses the slot) the head's other reasons start
      // as if it were not there, in the same tick or the next.
      if (candidates.length < MAX_CANDIDATES) {
        const group = `reapprove:${ref}`;
        candidates.push({ key: `${head}-reapprove`, taskArgs: [`${ref} at ${p.headSha} ${REAPPROVAL_SUFFIX}`], exclusive: group, group: `pr:${ref}` });
        reapproving.set(head, group);
      }
    }
    const lacksKind = kinds.length > 0 && !labels.some((l) => kinds.includes(l));
    const lacksMilestone = p.milestone === null;
    if (pending !== undefined && updateWanted) pendingSkip = `not updated: a review is pending (${pending}); updated after it posts`;
    const approveRuns = p.awaitingApproval && (!documentsOnly || approved) && (ciOnApproval ? inForce : !scopeAll || inForce || m.ci?.approveBeforeReview === true);
    // Runs that await approval come before the review stages, whose run would end at Approve; with CI ignored, only where they are due.
    // Route and Re-review still read a leftover run's suite as CI that has not finished, so where they read CI they wait for it as before.
    const runsFirst = noCi ? approveRuns : p.awaitingApproval || p.leftovers > 0;
    const reasons = [
      ...(mergeReady ? [`approved by ${loop.author}, ${unstable ? "unstable only for a leftover run" : "clean"} and every check passed: ready to merge`] : []),
      ...(branchWork ? [conflicting ? "conflicts with its base" : scopeAll && !approved && !labels.includes(REVIEW_PASSED_LABEL) ? `behind its base (update.scope: all${inForce ? `, approved by ${loop.author}` : ", CI not approved without the maintainer's approval"})` : `behind its base and about to merge (${approved ? `approved by ${loop.author}` : REVIEW_PASSED_LABEL})`] : []),
      ...(approveRuns ? ["runs await approval"] : []),
      ...(lacksKind ? ["no kind label"] : []),
      ...(lacksMilestone ? ["no milestone"] : []),
    ];
    // Routing (§15): a prepared pull request with no stage label (or one waiting on its author) whose CI has settled.
    // A documents-only one with branch work due (behind, under `update.scope: "all"`) is not routed: the route key never names the
    // base, so one routing run would stand for every later update; it is listed under the branch-work key instead.
    const stages = labels.filter((l) => (STAGE_LABELS as readonly string[]).includes(l));
    // route.includeAuthor false (§15.8): no routing, advance or re-review subject for the maintainer's own; a red one is still
    // listed for CI triage.
    const kept = keptFromPipeline(m, p.author);
    // With `route.ci: "ignore"` a head is Route's once, whatever its CI says then or later, so its subject names no CI state.
    const routeCi = documentsOnly ? "docs" : noCi ? "any" : p.ciState === "success" ? "ok" : p.ciState === "failure" || p.ciState === "error" ? "red" : undefined;
    // A head behind its base is routed when its CI is green and no update of it is wanted (#579): the update comes first, its new head is
    // routed. Red CI may come from the old base, so its author is not asked to act on it.
    const behindRed = behind && routeCi === "red";
    const routeShape = m.route?.enabled === true && !conflicting && !approved && (documentsOnly ? !branchWork : (!updateWanted && !behindRed && !runsFirst)) && (stages.length === 0 || (stages.length === 1 && stages[0] === STAGE_AWAITING_AUTHOR)) && (documentsOnly || !lacksKind || (m.route.unknownKind ?? "wait") !== "wait");
    const triage = m.ci?.triage;
    // `ci.triage.scope: "approved"` (§18.7): an approved head whose CI settled red is listed for triage alone, never for Route, once no
    // branch work is due on it. One that is not approved is never rerun, so the maintainer's own kept out of Route has nothing to triage.
    const triageApproved = triage?.enabled === true && triage.scope === "approved";
    const approvedRed = triageApproved && approved && !conflicting && !updateWanted && !mergeReady && !p.awaitingApproval && (p.ciState === "failure" || p.ciState === "error");
    const keptTriage = kept && routeCi === "red" && triage?.enabled === true && !triageApproved;
    const routeWork = routeShape && (!kept || keptTriage);
    let routeReady = routeWork && routeCi !== undefined;
    // Re-review (§16): a pull request GraphLoom's reviewer commented on at an older head, with nothing else to do but its labels;
    // its reviews and commits are read (a later round) only once CI is green (at once with `route.ci: "ignore"`).
    const reviewer = rr !== undefined ? reviewerOf(m) : undefined;
    const reviewerComment = reviewer === undefined ? undefined : p.reviews.find((r) => r.user.toLowerCase() === reviewer.toLowerCase() && r.state === "commented");
    const advanceOn = m.route?.advance?.enabled === true;
    // A review of this very head is looked at only for Advance, and only with no stage label: the review graphs set `gl:awaiting-author` on open items, so a pull request waiting on its author is not read every tick.
    const atHead = reviewerComment !== undefined && reviewerComment.commit === p.headSha;
    const reviewed = reviewerComment !== undefined && (reviewerComment.commit !== p.headSha || (advanceOn && stages.length === 0));
    // With `onReply` (§16.6) a review of this head is looked at too, once its author may have replied to it.
    const repliedOnly = !reviewed && reviewerComment !== undefined && m.route?.reReview?.enabled === true && m.route.reReview.onReply === true && mayHaveReplied(p, reviewerComment);
    const reReviewShape = !kept && (reviewed || repliedOnly) && !conflicting && !branchWork && !mergeReady && !runsFirst && !documentsOnly && !approved && pending === undefined && (stages.length === 0 || (stages.length === 1 && stages[0] === STAGE_AWAITING_AUTHOR));
    const reReviewReady = reReviewShape && (noCi || p.ciState === "success");
    if (reReviewReady) plausible.push(p.number);
    if (rr !== undefined && reReviewReady && rr.reads !== undefined) {
      const read = rr.reads.get(p.number);
      // Not read this tick: treated as reviewed until a later tick reads it, so Route does not route it meanwhile.
      const d: ReReviewDecision = read !== undefined ? reReviewDecision(profile, p, read, rr.replies, rr.now) : { skip: `re-review check deferred: at most ${MAX_REREVIEW_PULLS} pull requests' reviews are read per tick; looked at on a later tick`, reviewed: true, ...(repliedOnly ? { replied: true } : {}) };
      if ("key" in d) {
        // The re-review run does Describe's work too, so its subject stands for the head's other work; a reviewed pull request is not Route's.
        if (candidates.length < MAX_CANDIDATES) candidates.push({ key: d.key, taskArgs: d.taskArgs });
        continue;
      }
      // A review of this head its author has not replied to: as without `onReply`.
      if (repliedOnly && d.replied !== true) { /* nothing of this check's */ }
      else if (repliedOnly) {
        // The reply is Re-review's, not Route's; what is due for another reason stays due.
        routeReady = false;
        if (reasons.length === 0) { skip(head, d.skip); continue; }
      } else if (d.reviewed) {
        routeReady = false;
        // With Route on, a plain run ends in Route, which moves a pull request on its kind label alone: a reviewed one waits for
        // its re-review check instead, which does Describe's work too.
        if (m.route?.enabled === true || reasons.length === 0) { skip(head, d.skip); continue; }
      } else if (reasons.length === 0 && !routeReady) { skip(head, d.skip); continue; }
    }
    if (rr !== undefined && reReviewShape && !reReviewReady && reasons.length === 0 && !routeWork) { skip(head, `re-review check waits for green CI (GitHub's rollup: ${p.ciState ?? "no checks yet"})`); continue; }
    if (approvedRed) reasons.push("approved, and its CI is red: ready for CI triage (ci.triage.scope: approved)");
    if (routeReady) reasons.push(keptTriage ? "CI is red: ready for CI triage (route.includeAuthor is false, so it is not routed)" : documentsOnly ? "documents-only, ready to route to the maintainer" : noCi ? "ready to route (route.ci: ignore)" : `CI is ${routeCi === "ok" ? "green" : "red"}: ready to route`);
    if (reasons.length === 0 && routeWork && routeCi === undefined) { skip(head, `ready to route, waiting for CI (GitHub's rollup: ${p.ciState ?? "no checks yet"})`); continue; }
    if (reasons.length === 0 && m.merge !== undefined && approved && !conflicting && !documentsOnly && !mergeReady) {
      skip(head, `approved by ${loop.author}, not merge-ready: GitHub says ${p.mergeState}${p.suitesPassed ? "" : ", and a check suite has not passed"}`);
      continue;
    }
    if (reasons.length === 0 && pendingSkip !== undefined) { skip(head, pendingSkip); continue; }
    if (reasons.length === 0 && kept) { skip(head, `nothing else is due: ${KEPT_REASON}`); continue; }
    if (reasons.length === 0 && m.route?.enabled === true && behindRed && stages.length === 0) { skip(head, "not routed: CI is red on a head behind its base, and the failure may come from the old base"); continue; }
    if (reasons.length === 0 && ciOnApproval && p.awaitingApproval && !documentsOnly) { skip(head, `runs await approval, and are approved once ${loop.author} approved the pull request (ci.approveWhen: approved)`); continue; }
    if (reasons.length === 0) { skip(head, documentsOnly ? "documents-only and described" : "nothing to prepare: labelled, with a milestone, no branch work due and no run awaiting approval"); continue; }
    // Merge work is its own subject: the head's earlier run (Describe, Approve) must not stand for it.
    // A dry run's success (`-merge`) must not stand for the real merge once `merge.dryRun` is off: the real one is `-merge-live`.
    // Routing's own subject names the CI state it saw and whether it writes, so a CI that settles later lists the head again and a dry run never stands for the real routing.
    // With ci.triage on (§18) a red CI's subject also names when the head's check suites last changed, so the same head is listed again once a
    // rerun settles or a workflow that was still going finishes (either updates a suite), and the second failure takes Route's red path; a dry run's subject never stands for the live one.
    // One kept out of Route (§15.8) is listed for triage alone, so only ci.triage.dryRun says whether its subject writes.
    const triageSig = routeCi === "red" && triage?.enabled === true && p.suiteStamp !== null ? `-triage-${p.suiteStamp}${triage.dryRun ? "-dry" : ""}` : "";
    const live = keptTriage ? triage?.dryRun !== true : m.route?.dryRun !== true;
    const routeKey = `${head}-route-${routeCi}${keptTriage && triageSig === "" ? "-triage" : ""}${triageSig}${live ? "-live" : ""}`;
    // An approved head's triage is its own subject: a run that judged the same failure before the approval must not stand for it.
    const approvedKey = `${head}-triage-approved${p.suiteStamp !== null ? `-${p.suiteStamp}` : ""}${triage?.dryRun === true ? "-dry" : "-live"}`;
    // With `ci.approveWhen: "approved"` the runs wait for the approval, often after another run of this head (Describe's work): their approval is its own subject.
    // What Approve decides depends on the base's workflow files and the profile's policy, which move without the head (§22.4): the subject names
    // both, so a held pull request is looked at again once either changed, and not before.
    const plainKey = approveRuns ? `${head}${approvalSubject(profile, p, approved, pending)}` : head;
    // Branch work paused by a pending review is its own subject: the run ends without the work, and the work is still due once the label is gone.
    const pausedConflict = conflicting && pending !== undefined;
    const key = approvedRed ? approvedKey : routeReady ? routeKey : mergeReady ? (m.merge?.enabled === true && !m.merge.dryRun ? `${mergeHead}-merge-live` : `${mergeHead}-merge`) : branchWork && p.baseSha !== null ? `${head}-${p.baseSha.slice(0, 12)}${pausedConflict ? "-review-pending" : ""}` : plainKey;
    // One real merge per tick (docs/design-pr-maintain.md §14.2): every merge moves the base, and a repository that requires
    // up-to-date branches refuses the next one (405). `-merge-live` subjects share an exclusivity group, lowest pull request
    // number first, so the loop starts the first that can start (one the hub already ran does not use the slot) and defers the
    // rest, which are offered again next tick on the new base.
    if (key.endsWith("-merge-live")) mergeLive.push({ number: p.number, key, taskArgs: [`${ref} at ${p.headSha}`] });
    else if (candidates.length < MAX_CANDIDATES) candidates.push({ key, taskArgs: [`${ref} at ${p.headSha}`] });
  }
  // The other subjects of a head whose re-approval check is listed wait for it (an exclusivity group, the check first).
  for (const c of candidates) {
    if (c.key.endsWith("-reapprove")) continue;
    const group = [...reapproving].find(([head, ]) => c.key === head || c.key.startsWith(`${head}-`))?.[1];
    if (group !== undefined) {
      c.exclusive = group;
      c.group = `pr:${group.slice("reapprove:".length)}`;
    }
  }
  mergeLive.sort((a, b) => a.number - b.number);
  for (const m of mergeLive) if (candidates.length < MAX_CANDIDATES) candidates.push({ key: m.key, taskArgs: m.taskArgs, exclusive: MERGE_GROUP });
  // The merge queue (§19.4): the first label's, then the lowest number; one starts per tick and one runs at a time, so two runs do not both take the last place.
  offers.sort((a, b) => Number(b.first) - Number(a.first) || a.number - b.number);
  const maxQueued = m.merge?.queue?.maxQueued ?? 3;
  for (const o of offers) {
    const mine = queuedBy(items.flatMap((p) => (p.queueEntry !== null && p.baseRef === o.base ? [{ number: p.number, enqueuer: p.queueEntry.enqueuer }] : [])), loop.author);
    if (o.place && mine.length >= maxQueued) o.skip(fullText(mine, maxQueued));
    else if (candidates.length < MAX_CANDIDATES) candidates.push({ key: o.key, taskArgs: o.taskArgs, ...(o.key.endsWith("-live") ? { ...(o.place ? { exclusive: QUEUE_GROUP } : {}), group: `${QUEUE_GROUP}:${profile.owner}/${profile.repo}` } : {}) });
  }
  return { reply: skipped.length > 0 ? { candidates, skipped } : { candidates }, plausible, queue: [...offers.map((o) => o.number), ...queued] };
}

/**
 * Whether the author may have replied to the reviewer's latest review (§16.6), from the listing alone: GraphLoom's reviews and the
 * reviewer's own come from one account, so when that latest one is not GraphLoom's (its marker on line 2), any comment of the author may be one. A review
 * that left nothing open has no reply to wait for.
 */
function mayHaveReplied(p: PullState, latest: Review): boolean {
  if (p.authorCommentedAt === null) return false;
  const at = latest.submittedAt === null ? Number.NaN : Date.parse(latest.submittedAt);
  const [first = "", second = ""] = (latest.opening ?? "").split("\n");
  const marked = /^<!-- graphloom-(?:intake-)?review: /.test(second);
  if (marked && !/^Changes requested: [1-9]/.test(first)) return false;
  return !marked || Number.isNaN(at) || p.authorCommentedAt > at;
}

/** A candidate, or why not. `reviewed`: GraphLoom has reviewed it, so Route does not route it. `replied`: its author replied since (§16.6), or that could not be read. */
type ReReviewDecision = { key: string; taskArgs: string[] } | { skip: string; reviewed: boolean; replied?: boolean };

/**
 * The hook's re-review gates (§16) for one pull request, from its reviews and commits: GraphLoom's latest review left open items,
 * none is the necessity question N1, fewer code reviews than the cap, the author committed since it, and the quiet period passed
 * since the last such commit. The subject names the head, the reviewed head and whether it writes, so a new commit is a new subject
 * and a dry run never stands for the live request. With `onReply` (§16.6) the author's replies to the review count beside the commits,
 * the quiet period also runs from the last of them, and the subject names it: a batch of replies is judged once, a later one again.
 */
function reReviewDecision(profile: Profile, p: PullState, read: { reviews?: LoopReadResult; commits?: LoopReadResult }, comments: AuthorComments, now: string): ReReviewDecision {
  const m = profile.maintain;
  const config = m.route?.reReview;
  const reOn = config?.enabled === true;
  const advance = m.route?.advance;
  const reviewer = reviewerOf(m)!;
  const reviews = readItems(read.reviews);
  if ("problem" in reviews || !reviews.complete) return { skip: `re-review check: the reviews could not be read whole (${"problem" in reviews ? reviews.problem : "more than 300"})`, reviewed: true };
  const posted = graphloomReviews(reviews.items, reviewer);
  const last = posted.at(-1);
  if (last === undefined) return { skip: `no review by GraphLoom (posted as ${reviewer}) to re-review`, reviewed: false };
  const what = `GraphLoom's latest review (${last.graph === "code" ? "code" : "intake"} review of ${last.head.slice(0, 12)})`;
  const ref = `${profile.owner}/${profile.repo}#${p.number}`;
  const commits = readItems(read.commits);
  const commitList = (): ReturnType<typeof pullCommits> | { skip: string; reviewed: boolean } => {
    if ("problem" in commits || !commits.complete) return { skip: `re-review check: the commits could not be read whole (${"problem" in commits ? commits.problem : "more than 300"})`, reviewed: true };
    const list = pullCommits(commits.items);
    if (list.at(-1)?.sha !== p.headSha) return { skip: "re-review check: the head moved while it was read; looked at again next tick", reviewed: true };
    return list;
  };
  // With CI ignored (§21) the subject is its own: a run that waited for CI before the switch must not stand for it.
  const anyCi = ignoresCi(m) ? "-any" : "";
  if (last.verdict === "clean") {
    // §21: a clean review sets no gl:awaiting-author, so routing's own red-CI hold may have; Route, which reads the comments, tells.
    if (ignoresCi(m) && p.labels.some((l) => l.toLowerCase() === STAGE_AWAITING_AUTHOR)) return { skip: `${what} was clean, but the pull request carries ${STAGE_AWAITING_AUTHOR}`, reviewed: false };
    if (advance?.enabled !== true) return { skip: `${what} left no open item to re-review`, reviewed: true };
    // Advance (§17.2): a clean review of this head, or of a head only merges of the base moved since; one subject per head and review.
    if (p.labels.some((l) => (STAGE_LABELS as readonly string[]).includes(l.toLowerCase()))) return { skip: `${what} was clean, but the pull request carries a stage label: the next stage is already set or the maintainer's`, reviewed: true };
    if (last.head !== p.headSha) {
      const list = commitList();
      if ("skip" in list) return list;
      const response = authorResponse(list, last.head, last.submittedAt);
      // The author changed the pull request since the clean review: a new head is a new subject, routed from the start.
      if (response.commits.length > 0 || response.rebased) return { skip: `${what} was clean, but the head changed since (${response.rebased ? "the history was rewritten" : "the author committed"}): routed from the start`, reviewed: false };
    }
    return { key: `github:${ref}@${p.headSha.slice(0, 12)}-advance-${last.graph}-${last.head.slice(0, 12)}${anyCi}${advance.dryRun ? "" : "-live"}`, taskArgs: [`${ref} at ${p.headSha} ${REREVIEW_SUFFIX}`] };
  }
  if (last.verdict !== "open") return { skip: `${what} left no open item to re-review`, reviewed: true };
  if (!reOn || config === undefined) return { skip: `${what} left open items; route.reReview is not enabled`, reviewed: true };
  let replies: AuthorReply[] = [];
  if (config.onReply === true) {
    const own = "problem" in comments ? undefined : comments.items.get(p.number);
    // Without them the subject would not name the reply, and the batch could be judged twice: nothing is started.
    if (own === undefined) return { skip: `re-review check: the author's comments could not be read (${"problem" in comments ? comments.problem : "none listed for it"}); looked at again next tick`, reviewed: true, replied: true };
    replies = listedReplies(last, own);
  }
  const newest = replies.at(-1);
  const replied = newest !== undefined ? { replied: true } : {};
  if (new RegExp(`graphloom-finding: ${NECESSITY_ITEM} -->|^- ${NECESSITY_ITEM} \\(open`, "m").test(last.body)) return { skip: `${what} left the necessity question ${NECESSITY_ITEM} open${newest !== undefined ? ` and ${repliedText(replies)}` : ""}: held for the maintainer`, reviewed: true, ...replied };
  const list = commitList();
  if ("skip" in list) return { ...list, ...replied };
  const response = authorResponse(list, last.head, last.submittedAt);
  if (response.commits.length === 0 && newest === undefined) return { skip: `${what}: no commit by the author since (merges of the base and rebases do not count)${config.onReply === true ? ", and no reply by the author to an open item or in the conversation" : ""}`, reviewed: true };
  const committed = response.last === null ? undefined : Date.parse(response.last);
  if (response.commits.length > 0 && (committed === undefined || Number.isNaN(committed))) return { skip: "re-review check: the author's last commit has no date", reviewed: true, ...replied };
  const spoke = newest === undefined ? undefined : Date.parse(newest.at);
  const settled = Math.max(committed ?? 0, spoke ?? 0) + config.quietMinutes * 60_000;
  if (Date.parse(now) < settled) {
    const waitsFor = spoke !== undefined && spoke > (committed ?? 0) ? `the author's replies to settle: last reply at ${newest!.at}` : `the author's pushes to settle: last commit at ${response.last}`;
    return { skip: `re-review waits for ${waitsFor}, listed from ${new Date(settled).toISOString()} (route.reReview.quietMinutes ${config.quietMinutes})`, reviewed: true, ...replied };
  }
  // The round cap (§17.4) is listed too: its run posts the one hold comment and stops.
  const rounds = posted.filter((r) => r.graph === last.graph).length;
  const capped = rounds >= (last.graph === "intake" ? config.maxIntakeReviews : config.maxCodeReviews);
  // The newest reply's id: GitHub numbers the conversation's comments and the review comments apart.
  const replyKey = newest === undefined ? "" : `-reply-${newest.kind === "thread" ? "t" : "c"}${newest.id}`;
  return { key: `github:${ref}@${p.headSha.slice(0, 12)}-rereview-${last.head.slice(0, 12)}${replyKey}${anyCi}${capped ? "-cap" : ""}${config.dryRun ? "" : "-live"}`, taskArgs: [`${ref} at ${p.headSha} ${REREVIEW_SUFFIX}`] };
}
