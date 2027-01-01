// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Whose turn a pull request is, and since when (docs/design-pr-maintain.md §23): a waiting period starts at the latest review or
 * maintainer's question its author has not answered, and any commit, comment or thread reply by the author since is an answer. Pure, and
 * read from what happened on the pull request, never from its stage label (most waiting pull requests carry none). The loop hook asks it
 * with what `list-pull-activity` lists and the Remind node with the reads of its own, so both see one rule.
 */
import { HOLD_LABEL, STAGE_CODE_REVIEW, STAGE_INTAKE_REVIEW } from "./constants.js";
import { pendingReviewLabel, type MaintainSection } from "./profile.js";
import { NECESSITY_ITEM } from "./rereview.js";

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** REST spells an app's login `name[bot]`, GraphQL `name`. */
const login = (v: string): string => v.toLowerCase().replace(/\[bot\]$/, "");
const same = (a: string | null, b: string | null): boolean => a !== null && b !== null && login(a) === login(b);
const time = (v: string | null): number => (v === null ? Number.NaN : Date.parse(v));
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

export interface Said {
  id: number;
  by: string | null;
  at: string;
  /** The GraphLoom markers it carries, without `<!--` and `-->`. */
  markers: string[];
  /** The Remind node's reads have these; the listing does not. */
  text?: string;
  url?: string;
}
export interface SaidReview extends Said {
  state: string;
  commit: string | null;
  firstLine: string;
}
export interface SaidThread extends Said {
  reviewId: number | null;
}
export interface Committed {
  sha: string;
  author: string | null;
  committer: string | null;
  authoredDate: string | null;
  committedDate: string | null;
}
/** What happened on a pull request: each list oldest first, the commits in the pull request's order. */
export interface Activity {
  reviews: SaidReview[];
  comments: Said[];
  threads: SaidThread[];
  commits: Committed[];
}

const MARKER = /<!-- (graphloom-[^\r\n]*?) -->/g;
const markersIn = (body: string): string[] => [...body.matchAll(MARKER)].map((m) => m[1]!);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObj) : []);

/** Whether a pull request's author is a bot, by what `list-pull-activity` or `get-pull` says of the account, or its REST login. */
export const byBot = (item: unknown): boolean => isObj(item) && (item.authorIsBot === true || (typeof item.author === "string" && item.author.toLowerCase().endsWith("[bot]")));

/** The `events` of one `list-pull-activity` item; undefined when it has none. */
export function listedActivity(item: unknown): Activity | undefined {
  const e = isObj(item) && isObj(item.events) ? item.events : undefined;
  if (e === undefined) return undefined;
  const said = (c: Record<string, unknown>): Said[] =>
    typeof c.id === "number" && isTime(c.at) ? [{ id: c.id, by: text(c.by), at: c.at, markers: Array.isArray(c.markers) ? c.markers.filter((m): m is string => typeof m === "string") : [] }] : [];
  return {
    reviews: list(e.reviews).flatMap((r) => said(r).map((s) => ({ ...s, state: String(r.state ?? "").toUpperCase(), commit: text(r.commit), firstLine: text(r.firstLine) ?? "" }))),
    comments: list(e.comments).flatMap(said),
    threads: list(e.threads).flatMap((t) => said(t).map((s) => ({ ...s, reviewId: typeof t.reviewId === "number" ? t.reviewId : null }))),
    commits: commitsOf(e.commits),
  };
}

/** The same from the Remind node's reads: `list-pull-reviews`, `list-issue-comments`, `list-pull-review-comments` and `list-pull-commits`. */
export function readActivity(reads: { reviews: readonly unknown[]; comments: readonly unknown[]; threads: readonly unknown[]; commits: readonly unknown[] }): Activity {
  const said = (c: Record<string, unknown>, by: unknown, at: unknown): Said[] => {
    const body = text(c.body) ?? "";
    return typeof c.id === "number" && isTime(at) ? [{ id: c.id, by: text(by), at, markers: markersIn(body), text: body, ...(typeof c.url === "string" ? { url: c.url } : {}) }] : [];
  };
  return {
    reviews: list(reads.reviews).flatMap((r) => said(r, r.user, r.submittedAt).map((s) => ({ ...s, state: String(r.state ?? "").toUpperCase(), commit: text(r.commitId), firstLine: (s.text!.split("\n")[0] ?? "").trim() }))),
    comments: list(reads.comments).flatMap((c) => said(c, c.author, c.createdAt)),
    threads: list(reads.threads).flatMap((t) => said(t, t.user, t.createdAt).map((s) => ({ ...s, reviewId: typeof t.reviewId === "number" ? t.reviewId : null }))),
    commits: commitsOf(reads.commits),
  };
}

const commitsOf = (v: unknown): Committed[] =>
  list(v).flatMap((c) => (typeof c.sha === "string" ? [{ sha: c.sha, author: text(c.author), committer: text(c.committer), authoredDate: text(c.authoredDate), committedDate: text(c.committedDate) }] : []));

/** Something the author has not answered. */
export interface Ask {
  /** `r<review>`, `c<comment>` or `t<thread comment>`. */
  id: string;
  at: string;
  /** How the reminder names what it links to. */
  what: "review" | "comment";
  /** In the run's reasons. */
  label: string;
  /** Whether it certainly asks the author for something. A maintainer's plain words may be a question, a request or a thank-you: the judge says. */
  sure: boolean;
  /** Counts only while the head's CI is red, which the caller has not said (`ciRed` undefined). */
  needsCi?: true;
  url?: string;
  text?: string;
}

export type Turn =
  /** The next step is the maintainer's, whatever else is open. */
  | { kind: "ours"; reason: string }
  /** Nothing waits for the author. */
  | { kind: "none"; reason: string }
  /** `asks`: what the author has not answered, newest first, at least one. `reminders`: GraphLoom's reminders on the pull request, oldest first. */
  | { kind: "waiting"; asks: Ask[]; reminders: Reminder[] };

export interface Reminder {
  /** The ask it was posted for, as its marker names it. */
  of: string;
  at: string;
}

export interface PullNow {
  author: string;
  maintainer: string;
  /** The account GraphLoom's reviews are posted as. */
  reviewer: string;
  head: string;
  /** Whether the pull request conflicts with its base now. */
  conflicts: boolean;
  /** Whether the head's CI is red now; undefined when it was not read. */
  ciRed: boolean | undefined;
}

export const REMINDER_MARKER = "graphloom-author-reminder";
/** A reminder's marker: what it waits for. Anyone's comment with it counts, so a run under another token finds it too. */
export const reminderMarker = (ask: string): string => `<!-- ${REMINDER_MARKER}: ${ask} -->`;
const REMINDER = new RegExp(`^${REMINDER_MARKER}: ([rct][0-9]+)$`);

const REVIEW = /^graphloom-(intake-)?review: ([0-9a-f]{40}) /;
const MAINTENANCE_HOLD = /^graphloom-pr-maintain-hold: ([0-9a-f]{12}) ([a-z-]+)$/;
const ROUTING_HOLD = /^graphloom-triage-hold: ([0-9a-f]{40}) ci-red$/;
const QUEUE_RETURN = /^graphloom-merge-queue: ([0-9a-f]{12}) /;
/** pr-maintain's holds that the author ends by resolving a conflict; its other holds wait for the maintainer. */
const CONFLICT_HOLDS = ["conflict", "maintainer-edits", "update-conflict"];

const necessityOpen = (r: SaidReview, threads: readonly SaidThread[]): boolean => {
  const marker = `graphloom-finding: ${NECESSITY_ITEM}`;
  return r.markers.includes(marker) || threads.some((t) => t.reviewId === r.id && t.markers.includes(marker)) || new RegExp(`^- ${NECESSITY_ITEM}(?: \\(open|: still open)`, "m").test(r.text ?? "");
};

/**
 * When the author last answered, in milliseconds (NaN: never), and whether they committed after `reviewed` in the branch's history,
 * whatever that commit's date. A commit is the author's when they committed it, or when they wrote it and GitHub (`web-flow`) or an
 * account GitHub does not know did: a merge of the base or a rebase by us names us, or keeps the author's old date.
 */
function answers(a: Activity, author: string): { at: number; commitAfter: (reviewed: string | null) => boolean } {
  const own = (c: Committed): "committed" | "written" | undefined => {
    if (same(c.committer, author)) return "committed";
    return (c.committer === null || login(c.committer) === "web-flow") && (c.author === null || same(c.author, author)) ? "written" : undefined;
  };
  const times = [
    ...[...a.reviews, ...a.comments, ...a.threads].filter((x) => same(x.by, author)).map((x) => time(x.at)),
    ...a.commits.flatMap((c) => { const how = own(c); return how === undefined ? [] : [time(how === "committed" ? c.committedDate : c.authoredDate)]; }),
  ].filter((t) => !Number.isNaN(t));
  return {
    at: times.length > 0 ? Math.max(...times) : Number.NaN,
    commitAfter: (reviewed) => {
      const at = reviewed === null ? -1 : a.commits.findIndex((c) => c.sha === reviewed);
      return at >= 0 && a.commits.slice(at + 1).some((c) => own(c) !== undefined);
    },
  };
}

/** Whose turn the pull request is. */
export function turnOf(a: Activity, now: PullNow): Turn {
  const ours = (x: Said): boolean => same(x.by, now.maintainer) || same(x.by, now.reviewer);
  const marked = (x: Said): boolean => x.markers.length > 0;
  const graphloom = a.reviews.flatMap((r) => { const m = ours(r) ? r.markers.map((x) => REVIEW.exec(x)).find((x) => x !== null) : undefined; return m === undefined || m === null ? [] : [{ r, head: m[2]! }]; });
  const latest = graphloom.at(-1);
  const open = (r: SaidReview): boolean => /^Changes requested: [1-9][0-9]* open$/.test(r.firstLine);

  // What ends everything asked before it: the maintainer's approval or the dismissal of their decision, and a GraphLoom review that left nothing open.
  let settled = Number.NEGATIVE_INFINITY;
  let settledBy = "";
  const settle = (at: string, by: string): void => { if (time(at) >= settled) { settled = time(at); settledBy = by; } };
  for (const r of a.reviews) if (same(r.by, now.maintainer) && (r.state === "APPROVED" || r.state === "DISMISSED")) settle(r.at, r.state === "APPROVED" ? "the maintainer approved it" : "the maintainer's decision was dismissed");
  for (const { r } of graphloom) if (!open(r)) settle(r.at, `GraphLoom's review asks nothing ("${r.firstLine.slice(0, 80)}")`);

  const asks: Array<Ask & { commit?: string | null }> = [];
  const extra = (x: Said): { url?: string; text?: string } => ({ ...(x.url !== undefined ? { url: x.url } : {}), ...(x.text !== undefined ? { text: x.text } : {}) });
  // GraphLoom's latest review: an earlier one is settled by it.
  if (latest !== undefined && open(latest.r) && time(latest.r.at) > settled) {
    if (necessityOpen(latest.r, a.threads)) return { kind: "ours", reason: `GraphLoom's latest review leaves the question ${NECESSITY_ITEM} open, whether the change is needed: the maintainer's decision` };
    asks.push({ id: `r${latest.r.id}`, at: latest.r.at, what: "review", label: `GraphLoom's review ("${latest.r.firstLine}")`, sure: true, commit: latest.head, ...extra(latest.r) });
  }
  // The maintainer's own words: a request for changes asks, anything else may. The comments of one review are one ask.
  const words = (x: Said): boolean => same(x.by, now.maintainer) && !marked(x);
  const byReview = new Map<number, SaidThread[]>();
  const alone: SaidThread[] = [];
  for (const t of a.threads.filter(words)) if (t.reviewId === null) alone.push(t); else byReview.set(t.reviewId, [...(byReview.get(t.reviewId) ?? []), t]);
  for (const r of a.reviews.filter(words)) {
    const own = byReview.get(r.id) ?? [];
    byReview.delete(r.id);
    if (r.state === "CHANGES_REQUESTED") asks.push({ id: `r${r.id}`, at: r.at, what: "review", label: "the maintainer's request for changes", sure: true, commit: r.commit, ...extra(r) });
    else if (r.state !== "COMMENTED") continue;
    // The listing leaves out a comment review without a body, so only a read of the run's own shows one here.
    else if (r.text !== undefined && r.text.trim() === "" && own.length < 2) alone.push(...own);
    else asks.push({ id: `r${r.id}`, at: r.at, what: "review", label: "the maintainer's review", sure: false, commit: r.commit, ...extra(r), ...(r.text !== undefined ? { text: [r.text, ...own.map((t) => t.text ?? "")].filter((x) => x.trim() !== "").join("\n\n") } : {}) });
  }
  for (const [id, own] of byReview) {
    if (own.length < 2) alone.push(...own);
    else asks.push({ id: `r${id}`, at: own.at(-1)!.at, what: "review", label: "the maintainer's review", sure: false, ...extra(own[0]!), ...(own[0]!.text !== undefined ? { text: own.map((t) => t.text ?? "").join("\n\n") } : {}) });
  }
  for (const t of alone) asks.push({ id: `t${t.id}`, at: t.at, what: "comment", label: "the maintainer's comment in a thread", sure: false, ...extra(t) });
  const held = new Set<string>();
  for (const c of a.comments) {
    if (words(c)) { asks.push({ id: `c${c.id}`, at: c.at, what: "comment", label: "the maintainer's comment", sure: false, ...extra(c) }); continue; }
    if (!ours(c)) continue;
    const hold = holdOf(c, now);
    if (hold === undefined) continue;
    asks.push({ id: `c${c.id}`, at: c.at, what: "comment", label: hold.label, sure: true, ...(hold.needsCi === true ? { needsCi: true as const } : {}), ...extra(c) });
  }

  const answered = answers(a, now.author);
  const unanswered = asks
    .filter((x) => time(x.at) > settled && !(answered.at >= time(x.at)) && !(x.commit !== undefined && answered.commitAfter(x.commit)))
    .sort((x, y) => time(x.at) - time(y.at))
    // The same hold said again, for a head that moved without its author, asks nothing new: the first one stands.
    .filter((x) => { const again = x.sure && x.what === "comment" && held.has(x.label); held.add(x.label); return !again; })
    .reverse()
    .map(({ commit: _commit, ...ask }): Ask => ask);
  if (unanswered.length === 0) return { kind: "none", reason: asks.length === 0 || asks.every((x) => time(x.at) <= settled) ? settledBy || "no review or maintainer's comment asks the author for anything" : "its author answered since the last review or question" };
  const reminders = a.comments.flatMap((c) => c.markers.flatMap((m) => { const r = REMINDER.exec(m); return r === null ? [] : [{ of: r[1]!, at: c.at }]; }));
  return { kind: "waiting", asks: unanswered, reminders };
}

/** A comment of GraphLoom's that leaves the next step to the author, while what it says still holds. */
function holdOf(c: Said, now: PullNow): { label: string; needsCi?: true } | undefined {
  for (const m of c.markers) {
    const maintenance = MAINTENANCE_HOLD.exec(m);
    if (maintenance !== null && CONFLICT_HOLDS.includes(maintenance[2]!) && now.conflicts) return { label: "GraphLoom's comment that the branch conflicts with its base" };
    const ci = ROUTING_HOLD.exec(m);
    if (ci !== null && ci[1] === now.head && now.ciRed !== false) return { label: "GraphLoom's comment that CI is red", ...(now.ciRed === undefined ? { needsCi: true as const } : {}) };
    const queue = QUEUE_RETURN.exec(m);
    if (queue !== null && now.head.startsWith(queue[1]!)) return { label: "GraphLoom's comment that the merge queue's checks failed" };
  }
  return undefined;
}

/** The reminder that covers `asks` (newest first): posted after the newest of them, so this waiting period has had its one; undefined when none does. */
export function coveredBy(asks: readonly Ask[], reminders: readonly Reminder[]): Reminder | undefined {
  return [...reminders].reverse().find((r) => r.of === asks[0]!.id || time(r.at) >= time(asks[0]!.at));
}
/** The asks a reminder may still be posted for, newest first: none covers them yet, and none is older than one that certainly asks, where the waiting period starts at the latest. */
export function uncovered(asks: readonly Ask[], reminders: readonly Reminder[]): Ask[] {
  const sure = asks.findIndex((x) => x.sure);
  return asks.slice(0, sure < 0 ? undefined : sure + 1).filter((x) => coveredBy([x], reminders) === undefined);
}

export const DAY_MS = 24 * 60 * 60_000;
/** Whether `ask` is at least `days` old at `now`. */
export const olderThan = (ask: Pick<Ask, "at">, days: number, now: string): boolean => time(now) - time(ask.at) >= days * DAY_MS;
export const plusDays = (at: string, days: number): string => new Date(time(at) + days * DAY_MS).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Why the pull request's labels leave it out: a hold, or a next step that is ours (a review that is queued or runs). */
export function excludedByLabel(labels: readonly string[], maintain: MaintainSection): string | undefined {
  const has = (names: readonly string[]): string | undefined => labels.find((l) => names.some((n) => n.toLowerCase() === l.toLowerCase()));
  const hold = has([HOLD_LABEL, ...(maintain.reminder?.holdLabels ?? []), ...(maintain.merge?.blockLabels ?? [])]);
  if (hold !== undefined) return `it is on hold (${hold})`;
  const review = pendingReviewLabel(maintain, labels) ?? has([STAGE_INTAKE_REVIEW, STAGE_CODE_REVIEW]);
  return review !== undefined ? `a review is pending (${review})` : undefined;
}
