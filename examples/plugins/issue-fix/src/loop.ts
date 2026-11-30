// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { LoopCandidate, LoopCandidatesInput, LoopCandidatesReply, LoopRead, LoopReadResult } from "@graphloom/sdk";
import { issueRef, ProfileError, parseProfile, sinceMs, type LoopSelection, type Profile } from "./profile.js";

export const LIST_ISSUES = "graphloom.github/list-issues";
/** Issues per page. */
const PER_PAGE = 100;
/** The wide listing: this many reads of `PAGES_PER_READ` pages each, from the first page. */
const WIDE_READS = 4;
const PAGES_PER_READ = 2;
const MAX_LISTED = WIDE_READS * PAGES_PER_READ * PER_PAGE;
/** The hook protocol's limit on candidates in one reply (validateLoopReply); the SDK exports no constant for it. */
const MAX_CANDIDATES = 500;
const REFUSAL_CHARS = 300;

interface IssueItem {
  number: number;
  labels: string[];
  createdAt: string | null;
  pullRequest: boolean;
}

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
 * A failed read throws, which blocks this tick only; the profile's own errors are refused.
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

  if (input.round === 0) return { reads: [read("first", parsed, loop, 1, 1)] };

  if (input.round === 1) {
    const first = listing(input.results, 1);
    if (first.complete) return { candidates: select(parsed, loop, first.items) };
    return { reads: Array.from({ length: WIDE_READS }, (_, i) => read(`wide${i + 1}`, parsed, loop, 1 + i * PAGES_PER_READ, PAGES_PER_READ)) };
  }

  const wide = listing(input.results, WIDE_READS);
  if (!wide.complete) return { refused: `profile ${name}: more than ${MAX_LISTED} issues and pull requests match on GitHub (pull requests count); only a single loop.labels.any label or fewer issues assigned to ${loop.assignee} narrows the listing` };
  return { candidates: select(parsed, loop, wide.items) };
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
    // The read host gives the executor's evidence payload, `{ github: { items, page, ... } }`.
    const payload = result.output as { github?: unknown } | undefined;
    const output = (payload !== undefined && payload !== null && typeof payload === "object" && "github" in payload ? payload.github : payload) as { items?: unknown; page?: { complete?: unknown } } | undefined;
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

/** The candidates among the listed issues, oldest first. */
function select(profile: Profile, loop: LoopSelection, items: IssueItem[]): LoopCandidate[] {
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
  return kept.slice(0, MAX_CANDIDATES).map((i) => {
    const ref = issueRef(profile, i.number);
    return { key: `github:${ref}`, taskArgs: [ref] };
  });
}
