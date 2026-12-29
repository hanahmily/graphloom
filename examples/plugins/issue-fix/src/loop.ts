// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { LoopCandidate, LoopCandidatesInput, LoopCandidatesReply, LoopRead, LoopReadResult, LoopSkipped } from "@graphloom/sdk";
import { issueRef, ProfileError, parseProfile, sinceMs, type LoopSelection, type Profile } from "./profile.js";
import { pullsRepository } from "./triage.js";

export const LIST_ISSUES = "graphloom.github/list-issues";
/** The selection rules' reads (`loop.skipBlocked`, `loop.skipUmbrellas`, `loop.milestones`). */
export const LIST_ISSUE_RELATIONS = "graphloom.github/list-issue-relations";
export const LIST_MILESTONE_OPEN_ISSUES = "graphloom.github/list-milestone-open-issues";
/** The review-backlog rule's read (`loop.maxAwaitingReview`): the delivery repository's open pull requests. */
export const LIST_PULLS = "graphloom.github/list-pulls";
/** The pulls read: this many pages of 100 open pull requests, newest first. */
const PULLS_PAGES = 3;
/** Issues per page. */
const PER_PAGE = 100;
/** The wide listing: this many reads of `PAGES_PER_READ` pages each, from the first page. */
const WIDE_READS = 4;
const PAGES_PER_READ = 2;
const MAX_LISTED = WIDE_READS * PAGES_PER_READ * PER_PAGE;
/** The hook protocol's limit on candidates in one reply (validateLoopReply); the SDK exports no constant for it. Skipped subjects have the same limit. */
const MAX_CANDIDATES = 500;
const REFUSAL_CHARS = 300;
/** Issues one relations read covers (the executor's limit), and the relations reads of one round: with the milestone read, the protocol's 8. */
const RELATION_CHUNK = 100;
const RELATION_READS = 7;
const MAX_RELATED = RELATION_CHUNK * RELATION_READS;
/** The milestone read: up to this many pages of 100 milestones, each with this many of its oldest open issues named. */
const MILESTONE_PAGES = 3;
const MILESTONE_SAMPLE = 5;
/** Open issues a reason names before "and N more". */
const NAMED = 5;
/** The protocol's limit on a skip reason (MAX_LOOP_SKIP_REASON). */
const REASON_CHARS = 512;

interface IssueItem {
  number: number;
  labels: string[];
  createdAt: string | null;
  pullRequest: boolean;
}

/** The selection rules the profile turns on; each is off unless set. */
interface Rules { blocked: boolean; umbrellas: boolean; milestones: boolean }

/**
 * The issues a loop may start a run for, as the hook protocol's multi-round, pure `loopCandidates` (design-loop.md 14):
 * the profile's `loop` section selects the issues of `issues.owner/issues.repo` assigned to `loop.assignee`.
 *
 * The hook is stateless and a round sees only the previous round's results, so a listing that spans pages cannot be
 * accumulated one page per round. Round 0 therefore reads the first page; when that is complete (the usual case) round 1
 * answers. When more follows, round 1 reads pages 1 to 8 afresh in {@link WIDE_READS} reads of {@link PAGES_PER_READ}
 * pages, which all come back together in round 2, so three rounds at most (the evaluator allows 5) and five reads. A
 * listing still incomplete after those eight pages is refused, never truncated: GitHub lists newest first, so a cut
 * would drop the oldest issues, which are the first candidates.
 *
 * Candidates drop pull requests, apply `labels.any`, `labels.none` and `since`, and go oldest first (creation time,
 * then number; at most {@link MAX_CANDIDATES}, the oldest, since the protocol rejects more and the engine skips keys it
 * already started, so the rest follow on later ticks), each keyed `github:<owner>/<repo>#<n>` with the issue reference `owner/repo#N` as the one task argument.
 *
 * The selection rules (`skipBlocked`, `skipUmbrellas`, `milestones: "in-order"`; each off unless set, see {@link applyRules})
 * need one more round once the listing is complete: the relations of the listed issues in reads of {@link RELATION_CHUNK}
 * (more than {@link MAX_RELATED} after the filters is refused), and, for the milestone rule, every milestone with its open issues. Since a round sees
 * only the round before it, the answer is built from those reads alone, in the listing's order (their items come in the
 * order asked). An issue a rule skips is returned in `skipped` with its reason, which the loop records as a skip decision.
 *
 * A failed read throws, which blocks this tick only (a rule never picks on a partial answer); the profile's own errors are refused.
 */
export function loopCandidates(input: LoopCandidatesInput): LoopCandidatesReply {
  const profile = input.profile;
  if (profile === null || typeof profile !== "object" || Array.isArray(profile)) return { refused: "the profile is not an object" };
  const raw = profile as Record<string, unknown>;
  const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.replace(/[\r\n\0]+/g, " ").slice(0, 100) : "(unnamed)";
  const section = raw.loop;
  if (section === null || typeof section !== "object" || Array.isArray(section) || typeof (section as { assignee?: unknown }).assignee !== "string" || (section as { assignee: string }).assignee === "") {
    return { refused: `profile ${name} has no loop.assignee` };
  }
  let parsed: Profile;
  try {
    parsed = parseProfile(profile);
  } catch (err) {
    if (err instanceof ProfileError) return { refused: err.message.replace(/[\r\n\0]+/g, " ").slice(0, REFUSAL_CHARS) };
    throw err;
  }
  const loop = parsed.loop!;
  const rules: Rules = { blocked: loop.skipBlocked === true, umbrellas: loop.skipUmbrellas === true, milestones: loop.milestones === "in-order" };

  if (input.round === 0) return { reads: [read("first", parsed, loop, 1, 1), ...backlogReads(parsed, loop)] };

  if (input.round === 1) {
    const { pulls, rest } = splitBacklog(input.results);
    const first = listing(rest, 1);
    if (first.complete) return listed(parsed, loop, rules, first.items, pulls);
    // The pulls read is asked again: a round sees only the one before it, and the backlog is judged where the listing completes.
    return { reads: [...Array.from({ length: WIDE_READS }, (_, i) => read(`wide${i + 1}`, parsed, loop, 1 + i * PAGES_PER_READ, PAGES_PER_READ)), ...backlogReads(parsed, loop, BACKLOG_AGAIN_ID)] };
  }

  if (input.results[0]?.id.startsWith("rel") === true) return applyRules(parsed, loop, rules, input.results);

  const { pulls, rest } = splitBacklog(input.results);
  const wide = listing(rest, WIDE_READS);
  if (!wide.complete) return { refused: `profile ${name}: more than ${MAX_LISTED} issues and pull requests match on GitHub (pull requests count); only a single loop.labels.any label or fewer issues assigned to ${loop.assignee} narrows the listing` };
  return listed(parsed, loop, rules, wide.items, pulls);
}

const BACKLOG_ID = "pulls";
/** The backlog read of round 1, asked again beside the wide reads: the evaluator forbids a read id repeated within a tick. */
const BACKLOG_AGAIN_ID = "pulls-again";
/** The executor's limit on closing references per pull request (MAX_CLOSING_REFERENCES). */
const MAX_CLOSES = 50;

/** The review-backlog rule's one read; none when `loop.maxAwaitingReview` is unset or 0 (0 holds the loop whatever is open). */
function backlogReads(profile: Profile, loop: LoopSelection, id: string = BACKLOG_ID): LoopRead[] {
  if (loop.maxAwaitingReview === undefined || loop.maxAwaitingReview === 0) return [];
  return [{ id, executor: LIST_PULLS, input: { ...pullsRepository(profile), state: "open", perPage: PER_PAGE, maxPages: PULLS_PAGES } }];
}

function splitBacklog(results: LoopReadResult[]): { pulls: LoopReadResult | undefined; rest: LoopReadResult[] } {
  return { pulls: results.find((r) => r.id === BACKLOG_AGAIN_ID) ?? results.find((r) => r.id === BACKLOG_ID), rest: results.filter((r) => r.id !== BACKLOG_ID && r.id !== BACKLOG_AGAIN_ID) };
}

/**
 * The review-backlog rule: the delivered pull requests that await review, or undefined while under the limit. A pull
 * request counts when it is open (not merged), not a draft, authored by `loop.assignee` (the account the loop delivers
 * as, compared without case) and its title or body closes an issue of the profile's issue repository with a GitHub
 * closing keyword (the `closes` list of the executor, as Triage reads it). The read fails closed: a failed or malformed
 * read, a pull request with no `closes`, or a listing cut short while the count is still under the limit throws,
 * which blocks the tick, since the limit could not be shown to hold.
 */
function backlog(profile: Profile, loop: LoopSelection, result: LoopReadResult | undefined): string | undefined {
  const limit = loop.maxAwaitingReview;
  if (limit === undefined) return undefined;
  if (limit === 0) return "review backlog: loop.maxAwaitingReview is 0, so no issue is started";
  if (result === undefined) throw new Error("reading delivered pull requests: the read is missing");
  if (!result.ok) throw new Error(`reading delivered pull requests failed (${result.id}): ${(result.error ?? "no reason given").slice(0, REFUSAL_CHARS)}`);
  const output = githubOf(result) as { items?: unknown; page?: { complete?: unknown } } | undefined;
  if (output === undefined || output === null || typeof output !== "object" || !Array.isArray(output.items) || typeof output.page?.complete !== "boolean") {
    throw new Error("reading delivered pull requests returned no items and page");
  }
  const author = loop.assignee.toLowerCase();
  const prefix = `${profile.issues.owner}/${profile.issues.repo}#`.toLowerCase();
  const awaiting = new Set<number>();
  for (const raw of output.items as unknown[]) {
    const item = raw as { number?: unknown; state?: unknown; merged?: unknown; draft?: unknown; author?: unknown; closes?: unknown } | null;
    if (item === null || typeof item !== "object" || !Number.isSafeInteger(item.number)) throw new Error("reading delivered pull requests returned a malformed item");
    // A deleted account has no author (null), which is nobody's; any other shape is malformed, never skipped.
    if (typeof item.state !== "string" || (item.author !== null && typeof item.author !== "string") || (item.draft !== undefined && typeof item.draft !== "boolean") || (item.merged !== undefined && typeof item.merged !== "boolean")) {
      throw new Error("reading delivered pull requests returned a malformed item");
    }
    if (item.author === null || item.author.toLowerCase() !== author) continue;
    if (item.state !== "open" || item.merged === true || item.draft === true) continue;
    if (!Array.isArray(item.closes)) throw new Error("reading delivered pull requests returned no closing references (an executor-github older than 0.14.0); update the executors");
    if (item.closes.some((ref) => typeof ref === "string" && ref.toLowerCase().startsWith(prefix))) awaiting.add(item.number as number);
    // The executor reports at most this many references per pull request: one that hit the cap may name more than were read.
    else if (item.closes.length >= MAX_CLOSES) throw new Error(`reading delivered pull request #${item.number as number}: ${MAX_CLOSES} closing references were read and none is in ${prefix.slice(0, -1)}, so the rest cannot be ruled out`);
  }
  if (awaiting.size < limit) {
    if (!output.page.complete) throw new Error(`reading delivered pull requests stopped after ${PULLS_PAGES * PER_PAGE} open pull requests with ${awaiting.size} awaiting review, under the limit of ${limit}, so the rest cannot be ruled out`);
    return undefined;
  }
  const numbers = [...awaiting].sort((a, b) => a - b);
  const named = numbers.slice(0, NAMED).map((n) => `#${n}`).join(", ");
  return `review backlog: ${numbers.length} delivered pull request${numbers.length === 1 ? "" : "s"} await${numbers.length === 1 ? "s" : ""} review (${named}${numbers.length > NAMED ? ` and ${numbers.length - NAMED} more` : ""}), limit ${limit}${output.page.complete ? "" : "; more open pull requests were not read"}`;
}

function read(id: string, profile: Profile, loop: LoopSelection, page: number, pages: number): LoopRead {
  const any = loop.labels?.any ?? [];
  return {
    id,
    executor: LIST_ISSUES,
    input: {
      owner: profile.issues.owner,
      repo: profile.issues.repo,
      state: loop.state ?? "open",
      assignee: loop.assignee,
      // GitHub's labels filter is "all of"; with a single `any` label it narrows the listing server side, and the hook filters anyway.
      ...(any.length === 1 ? { labels: [any[0]!] } : {}),
      perPage: PER_PAGE,
      maxPages: pages,
      ...(page > 1 ? { cursor: String(page) } : {}),
    },
  };
}

/** The items of `count` read results in order, and whether the last read reached the end of the listing. */
function listing(results: LoopReadResult[], count: number): { items: IssueItem[]; complete: boolean } {
  if (results.length !== count) throw new Error(`expected ${count} read result(s), got ${results.length}`);
  const items: IssueItem[] = [];
  let complete = false;
  for (const result of results) {
    if (!result.ok) throw new Error(`listing issues failed (${result.id}): ${(result.error ?? "no reason given").slice(0, REFUSAL_CHARS)}`);
    const output = githubOf(result) as { items?: unknown; page?: { complete?: unknown } } | undefined;
    if (output === undefined || output === null || typeof output !== "object" || !Array.isArray(output.items) || typeof output.page?.complete !== "boolean") {
      throw new Error(`listing issues (${result.id}) returned no items and page`);
    }
    for (const item of output.items as Record<string, unknown>[]) {
      if (item === null || typeof item !== "object" || !Number.isSafeInteger(item.number)) continue;
      items.push({
        number: item.number as number,
        labels: Array.isArray(item.labels) ? item.labels.filter((l): l is string => typeof l === "string") : [],
        createdAt: typeof item.createdAt === "string" ? item.createdAt : null,
        pullRequest: item.pullRequest !== undefined || item.pull_request !== undefined,
      });
    }
    complete = output.page.complete;
  }
  return { items, complete };
}

/** The read host gives the executor's evidence payload, `{ github: { ... } }`; a bare object is taken as is. */
function githubOf(result: LoopReadResult): unknown {
  const payload = result.output as { github?: unknown } | undefined;
  return payload !== undefined && payload !== null && typeof payload === "object" && "github" in payload ? payload.github : payload;
}

/** The answer to a complete listing: the candidates, or with a selection rule on, the reads the rules need. */
function listed(profile: Profile, loop: LoopSelection, rules: Rules, items: IssueItem[], pulls?: LoopReadResult): LoopCandidatesReply {
  const kept = select(loop, items);
  // The review backlog holds every candidate, before any rule's further read.
  const held = backlog(profile, loop, pulls);
  if (held !== undefined) {
    return { candidates: [], skipped: kept.slice(0, MAX_CANDIDATES).map((n) => ({ key: candidate(profile, n).key, reason: cut(held) })) };
  }
  if (!rules.blocked && !rules.umbrellas && !rules.milestones) return { candidates: kept.slice(0, MAX_CANDIDATES).map((n) => candidate(profile, n)) };
  if (kept.length === 0) return { candidates: [] };
  // Refused, never cut: a skipped issue stays in the listing, so the oldest MAX_RELATED could be skipped on every tick
  // and an issue past them (perhaps the very blocker that holds them) would never be read.
  if (kept.length > MAX_RELATED) {
    return { refused: `profile ${profile.name.replace(/[\r\n\0]+/g, " ").slice(0, 100)}: ${kept.length} issues pass the loop's filters, more than the ${MAX_RELATED} the selection rules (loop.skipBlocked, loop.skipUmbrellas, loop.milestones) read in one tick; narrow loop.labels or loop.since` };
  }
  const reads: LoopRead[] = [];
  for (let i = 0; i < kept.length; i += RELATION_CHUNK) {
    reads.push({ id: `rel${reads.length + 1}`, executor: LIST_ISSUE_RELATIONS, input: { owner: profile.issues.owner, repo: profile.issues.repo, numbers: kept.slice(i, i + RELATION_CHUNK) } });
  }
  if (rules.milestones) {
    reads.push({ id: "milestones", executor: LIST_MILESTONE_OPEN_ISSUES, input: { owner: profile.issues.owner, repo: profile.issues.repo, state: "all", sample: MILESTONE_SAMPLE, perPage: 100, maxPages: MILESTONE_PAGES } });
  }
  return { reads };
}

/** The numbers of the listed issues a loop may consider, oldest first: today's filters, before any selection rule. */
function select(loop: LoopSelection, items: IssueItem[]): number[] {
  const any = (loop.labels?.any ?? []).map((l) => l.toLowerCase());
  const none = new Set((loop.labels?.none ?? []).map((l) => l.toLowerCase()));
  const since = loop.since === undefined ? undefined : sinceMs(loop.since);
  const created = (i: IssueItem): number => (i.createdAt === null ? Number.NaN : Date.parse(i.createdAt));
  const seen = new Set<number>();
  const kept = items.filter((i) => {
    // A page boundary can shift between reads, so an issue may come twice.
    if (seen.has(i.number)) return false;
    seen.add(i.number);
    if (i.pullRequest) return false;
    const labels = i.labels.map((l) => l.toLowerCase());
    if (any.length > 0 && !labels.some((l) => any.includes(l))) return false;
    if (labels.some((l) => none.has(l))) return false;
    // An issue with no readable creation time cannot be shown to be recent enough.
    if (since !== undefined && !(created(i) >= since)) return false;
    return true;
  });
  const order = (i: IssueItem): number => (Number.isNaN(created(i)) ? Number.POSITIVE_INFINITY : created(i));
  kept.sort((a, b) => (order(a) === order(b) ? a.number - b.number : order(a) < order(b) ? -1 : 1));
  return kept.map((i) => i.number);
}

function candidate(profile: Profile, issue: number): LoopCandidate {
  const ref = issueRef(profile, issue);
  return { key: `github:${ref}`, taskArgs: [ref] };
}

interface Related {
  number: number;
  open: boolean;
  milestone: number | null;
  milestoneTitle: string;
  blockers: { total: number; items: Array<{ number: number; repository: string | null; open: boolean }> };
  subIssues: number;
}

interface Milestone { number: number; title: string; due: number; open: number; sample: number[] }

/**
 * The answer from the rules' reads, in the order the listing gave (oldest first). Each enabled rule must pass, with the
 * listing's own filters already applied:
 *
 * - `skipBlocked`: an issue with any open "blocked by" issue is skipped, `blocked by #20 (open)`; a closed blocker does not
 *   count, and an issue with more blockers than the read lists, none of the listed ones open, is skipped too (they were
 *   not all seen).
 * - `skipUmbrellas`: an issue with sub-issues is skipped, `umbrella: N sub-issues`.
 * - `milestones: "in-order"`: milestones are ordered by due date, then number, undated ones last; only the first that
 *   still has an open issue (any open issue, whatever its labels, assignee or eligibility) supplies candidates, and an
 *   issue with no milestone is eligible only when no milestone has an open issue.
 *
 * An issue the relations read shows closed since the listing (with the default `state: open`) is left out, as a fresh
 * listing would.
 */
function applyRules(profile: Profile, loop: LoopSelection, rules: Rules, results: LoopReadResult[]): LoopCandidatesReply {
  const related: Related[] = [];
  let milestones: Milestone[] | undefined;
  for (const result of results) {
    if (!result.ok) throw new Error(`${result.id === "milestones" ? "reading milestones" : "reading issue relations"} failed (${result.id}): ${(result.error ?? "no reason given").slice(0, REFUSAL_CHARS)}`);
    if (result.id === "milestones") milestones = milestoneList(result);
    else if (result.id.startsWith("rel")) related.push(...relations(result));
    else throw new Error(`unexpected read result ${JSON.stringify(result.id.slice(0, 40))} beside the relations reads`);
  }
  if (rules.milestones && milestones === undefined) throw new Error("the milestone read is missing beside the relations reads");
  const active = milestones === undefined ? undefined : activeMilestone(milestones);
  const byNumber = new Map((milestones ?? []).map((m) => [m.number, m]));
  const own = `${profile.issues.owner}/${profile.issues.repo}`.toLowerCase();

  const candidates: LoopCandidate[] = [];
  const skipped: LoopSkipped[] = [];
  const seen = new Set<number>();
  for (const issue of related) {
    if (seen.has(issue.number)) continue;
    seen.add(issue.number);
    if (!issue.open && (loop.state ?? "open") === "open") continue;
    const reasons: string[] = [];
    if (rules.blocked) {
      const open = issue.blockers.items.filter((b) => b.open);
      if (open.length > 0) {
        const named = open.slice(0, NAMED).map((b) => `${b.repository === null || b.repository.toLowerCase() === own ? "" : b.repository}#${b.number} (open)`);
        reasons.push(`blocked by ${named.join(", ")}${open.length > NAMED ? ` and ${open.length - NAMED} more` : ""}`);
      } else if (issue.blockers.total > issue.blockers.items.length) {
        reasons.push(`blocked by: ${issue.blockers.total} blockers, only ${issue.blockers.items.length} read (none of them open)`);
      }
    }
    if (rules.umbrellas && issue.subIssues > 0) reasons.push(`umbrella: ${issue.subIssues} sub-issue${issue.subIssues === 1 ? "" : "s"}`);
    if (rules.milestones) {
      if (issue.milestone === null) {
        if (active !== undefined) reasons.push(`no milestone: waits for ${title(active)} (${openList(active)})`);
      } else if (active === undefined || active.number !== issue.milestone) {
        const mine = byNumber.get(issue.milestone);
        const named = mine !== undefined ? title(mine) : clean(issue.milestoneTitle) || `#${issue.milestone}`;
        if (mine === undefined) reasons.push(`milestone ${named} is not in the milestone listing`);
        else if (active === undefined) reasons.push(`milestone ${named}: no open issue listed in any milestone (read again next tick)`);
        else reasons.push(`milestone ${named} waits for ${title(active)} (${openList(active)})`);
      }
    }
    const subject = candidate(profile, issue.number);
    if (reasons.length === 0) {
      if (candidates.length < MAX_CANDIDATES) candidates.push(subject);
    } else if (skipped.length < MAX_CANDIDATES) {
      skipped.push({ key: subject.key, reason: cut(reasons.join("; ")) });
    }
  }
  return skipped.length > 0 ? { candidates, skipped } : { candidates };
}

/** The issues of one relations read, checked. */
function relations(result: LoopReadResult): Related[] {
  const output = githubOf(result) as { items?: unknown } | undefined;
  if (output === undefined || output === null || typeof output !== "object" || !Array.isArray(output.items)) throw new Error(`reading issue relations (${result.id}) returned no items`);
  return (output.items as unknown[]).map((raw): Related => {
    const item = raw as { number?: unknown; state?: unknown; milestone?: unknown; blockedBy?: { total?: unknown; items?: unknown }; subIssues?: { total?: unknown } } | null;
    const malformed = (): never => { throw new Error(`reading issue relations (${result.id}) returned a malformed item`); };
    if (item === null || typeof item !== "object" || !Number.isSafeInteger(item.number) || (item.state !== "open" && item.state !== "closed")) return malformed();
    const blockedBy = item.blockedBy;
    if (blockedBy === null || typeof blockedBy !== "object" || !Number.isSafeInteger(blockedBy.total) || !Array.isArray(blockedBy.items)) return malformed();
    const blockers = (blockedBy.items as unknown[]).map((b) => {
      const x = b as { number?: unknown; repository?: unknown; state?: unknown } | null;
      if (x === null || typeof x !== "object" || !Number.isSafeInteger(x.number) || (x.state !== "open" && x.state !== "closed")) return malformed();
      return { number: x.number as number, repository: typeof x.repository === "string" ? x.repository : null, open: x.state === "open" };
    });
    const sub = item.subIssues;
    if (sub === null || typeof sub !== "object" || !Number.isSafeInteger(sub.total)) return malformed();
    const milestone = item.milestone as { number?: unknown; title?: unknown } | null | undefined;
    if (milestone !== null && (typeof milestone !== "object" || !Number.isSafeInteger(milestone.number))) return malformed();
    return {
      number: item.number as number,
      open: item.state === "open",
      milestone: milestone === null ? null : (milestone.number as number),
      milestoneTitle: milestone !== null && typeof milestone.title === "string" ? milestone.title : "",
      blockers: { total: blockedBy.total as number, items: blockers },
      subIssues: sub.total as number,
    };
  });
}

/** The milestones of the milestone read, checked; an incomplete listing throws, since the earliest open milestone could be missing. */
function milestoneList(result: LoopReadResult): Milestone[] {
  const output = githubOf(result) as { items?: unknown; page?: { complete?: unknown } } | undefined;
  if (output === undefined || output === null || typeof output !== "object" || !Array.isArray(output.items) || typeof output.page?.complete !== "boolean") throw new Error("reading milestones returned no items and page");
  if (!output.page.complete) throw new Error(`reading milestones: more than ${MILESTONE_PAGES * 100} milestones, so the earliest one with open issues cannot be known`);
  return (output.items as unknown[]).map((raw): Milestone => {
    const m = raw as { number?: unknown; title?: unknown; dueOn?: unknown; openIssues?: { total?: unknown; sample?: unknown } } | null;
    if (m === null || typeof m !== "object" || !Number.isSafeInteger(m.number) || m.openIssues === null || typeof m.openIssues !== "object" || !Number.isSafeInteger(m.openIssues.total) || !Array.isArray(m.openIssues.sample)) {
      throw new Error("reading milestones returned a malformed milestone");
    }
    const due = typeof m.dueOn === "string" ? Date.parse(m.dueOn) : Number.NaN;
    return {
      number: m.number as number,
      title: typeof m.title === "string" ? m.title : "",
      due: Number.isNaN(due) ? Number.POSITIVE_INFINITY : due,
      open: m.openIssues.total as number,
      sample: (m.openIssues.sample as unknown[]).filter((n): n is number => Number.isSafeInteger(n)),
    };
  });
}

/** The earliest milestone by due date (undated last), then number, that still has an open issue. */
function activeMilestone(milestones: Milestone[]): Milestone | undefined {
  const ordered = [...milestones].sort((a, b) => (a.due === b.due ? a.number - b.number : a.due < b.due ? -1 : 1));
  return ordered.find((m) => m.open > 0);
}

/** `open: #5, #7 and 3 more`: the milestone's oldest open issues the read named, and how many more it holds. */
function openList(m: Milestone): string {
  const named = m.sample.slice(0, NAMED);
  if (named.length === 0) return `${m.open} open`;
  const more = m.open - named.length;
  return `open: ${named.map((n) => `#${n}`).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

function title(m: Milestone): string {
  return clean(m.title) || `#${m.number}`;
}

/** A name for a one-line reason: control characters to spaces, trimmed, at most 80 characters. */
function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 80);
}

function cut(text: string): string {
  return text.length <= REASON_CHARS ? text : `${text.slice(0, REASON_CHARS - 3)}...`;
}
