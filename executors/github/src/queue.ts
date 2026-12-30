// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * GitHub's merge queue as a pull request sees it (docs/design-pr-maintain.md §19): its entry, and the events that put it in the
 * queue and took it out. Merge queues exist only in GraphQL. One reader serves the read executor (`list-queue-history`) and the
 * write that adds a pull request (`enqueue-pull-request`), so both judge by the same facts.
 */
import { githubGraphql, GitHubHttpError, type GitHubClientOptions, type RateLimitSnapshot } from "./client.js";

/** Pull requests one read covers: one GraphQL query of that many aliased `pullRequest` fields (2 points and about 2.5 s for 50). */
export const MAX_QUEUE_PULLS = 50;
/** Queue events one query holds per pull request, the newest first read; GitHub's own page limit. */
export const QUEUE_EVENTS_PER_PAGE = 100;
/** Entries of a branch's queue one read lists, from its front; GitHub's own page limit, and `total` counts them all. */
const QUEUE_ENTRIES_LISTED = 100;

/** The fields of `PullRequest.mergeQueueEntry` every query here asks for. */
export const QUEUE_ENTRY_FIELDS = "state position enqueuedAt enqueuer { login }";

const EVENT_TYPES = "[ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT, HEAD_REF_FORCE_PUSHED_EVENT]";
const EVENT_FIELDS = `pageInfo { hasPreviousPage startCursor } nodes {
        __typename
        ... on AddedToMergeQueueEvent { id createdAt actor { login } }
        ... on RemovedFromMergeQueueEvent { id createdAt reason actor { login } beforeCommit { oid } }
        ... on HeadRefForcePushedEvent { createdAt beforeCommit { oid } afterCommit { oid } }
      }`;
const PULL_FIELDS = `id number state isDraft headRefOid headRefName baseRefName mergeCommit { oid }
      isMergeQueueEnabled mergeQueueEntry { ${QUEUE_ENTRY_FIELDS} }
      commits(last: 1) { nodes { commit { oid checkSuites(first: 50) { nodes { createdAt branch { name } } } } } }
      timelineItems(last: ${QUEUE_EVENTS_PER_PAGE}, itemTypes: ${EVENT_TYPES}) { ${EVENT_FIELDS} }`;

/** The query for `count` pull requests: variables `$n0`..`$n<count-1>`, each the number of the one aliased `p<k>`; `queue` is the branch's queue. */
function pullsQuery(count: number, withQueue: boolean): string {
  const variables = Array.from({ length: count }, (_, i) => `$n${i}: Int!`).join(", ");
  const fields = Array.from({ length: count }, (_, i) => `    p${i}: pullRequest(number: $n${i}) { ${PULL_FIELDS} }`).join("\n");
  const queue = withQueue ? `\n    queue: mergeQueue(branch: $base) { entries(first: ${QUEUE_ENTRIES_LISTED}) { totalCount nodes { ${QUEUE_ENTRY_FIELDS} pullRequest { number } } } }` : "";
  return `query($owner: String!, $name: String!, ${variables}${withQueue ? ", $base: String!" : ""}) {\n  repository(owner: $owner, name: $name) {\n${fields}${queue}\n  }\n}`;
}

const OLDER_EVENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $before: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(last: ${QUEUE_EVENTS_PER_PAGE}, before: $before, itemTypes: ${EVENT_TYPES}) { ${EVENT_FIELDS} }
    }
  }
}`;

export interface RawQueueEntry {
  state?: string | null;
  position?: number | null;
  enqueuedAt?: string | null;
  enqueuer?: { login?: string } | null;
}

interface RawEvent {
  __typename?: string;
  id?: string;
  createdAt?: string;
  reason?: string | null;
  actor?: { login?: string } | null;
  beforeCommit?: { oid?: string } | null;
  afterCommit?: { oid?: string } | null;
}

interface RawEvents {
  pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null };
  nodes?: (RawEvent | null)[];
}

interface RawQueuePull {
  id?: string;
  number?: number;
  state?: string;
  isDraft?: boolean;
  headRefOid?: string;
  headRefName?: string;
  baseRefName?: string;
  mergeCommit?: { oid?: string } | null;
  isMergeQueueEnabled?: boolean;
  mergeQueueEntry?: RawQueueEntry | null;
  commits?: { nodes?: ({ commit?: { oid?: string; checkSuites?: { nodes?: ({ createdAt?: string; branch?: { name?: string } | null } | null)[] } | null } | null } | null)[] } | null;
  timelineItems?: RawEvents | null;
}

interface RawBranchQueue {
  entries?: { totalCount?: number; nodes?: ((RawQueueEntry & { pullRequest?: { number?: number } | null }) | null)[] } | null;
}

/** A pull request's place in the merge queue. */
export interface QueueEntry {
  /** GitHub's entry state, lower-cased: `queued`, `awaiting_checks`, `mergeable`, `unmergeable` or `locked`. */
  state: string | null;
  /** 1 is the front. */
  position: number | null;
  enqueuedAt: string | null;
  /** The account that added it, without a `[bot]` suffix. */
  enqueuer: string | null;
}

export type QueueEvent =
  | { id: string; event: "added"; createdAt: string | null; actor: string | null }
  /** `reason` is GitHub's text as it spells it (seen: `merged`, `failed_checks`, `merge_conflict`, `manual`); its values are not documented. */
  | { id: string; event: "removed"; createdAt: string | null; actor: string | null; reason: string | null; beforeCommit: string | null };

export interface QueuePull {
  number: number;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headSha: string | null;
  baseRef: string | null;
  /** Whether the base branch has a merge queue. */
  mergeQueueEnabled: boolean;
  /**
   * `atHead`: whether the entry was added after the pull request's branch last came to its current head; null when GitHub does not say
   * when that was. A plain push has no time of its own, so a commit of a fork that was checked elsewhere before may read true too early.
   */
  queueEntry: (QueueEntry & { atHead: boolean | null }) | null;
  /**
   * The earliest sign of the current head: its first check suite, or the force push that brought it. An addition before it is of
   * another head. Null when there is neither, or when the branch is known to have been at this head earlier than that.
   */
  headSince: string | null;
  /** When the branch last came to the current head: its latest force push to it, else the first check suite not known to be another branch's (GitHub records no time for a plain push). */
  headSetAt: string | null;
  /** Additions and removals, oldest first. */
  events: QueueEvent[];
  /** Every event was read; when false the oldest are missing. */
  complete: boolean;
  nodeId: string | null;
  mergeCommit: string | null;
}

export interface BranchQueue {
  base: string;
  enabled: boolean;
  /** The entries from the front, at most 100 of `total`. */
  entries: (QueueEntry & { number: number })[];
  total: number;
  complete: boolean;
}

const login = (a: { login?: string } | null | undefined): string | null => (typeof a?.login === "string" ? a.login.replace(/\[bot\]$/, "") : null);
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** A raw `mergeQueueEntry`, or null when the pull request is not queued. */
export function queueEntryItem(e: RawQueueEntry | null | undefined): QueueEntry | null {
  if (e === null || e === undefined) return null;
  return { state: text(e.state)?.toLowerCase() ?? null, position: typeof e.position === "number" ? e.position : null, enqueuedAt: text(e.enqueuedAt), enqueuer: login(e.enqueuer) };
}

const earlier = (a: string | null, b: string | null): string | null => (a === null ? b : b === null ? a : Date.parse(a) <= Date.parse(b) ? a : b);

function queuePull(p: RawQueuePull, number: number, raw: RawEvent[], complete: boolean): QueuePull {
  const headSha = text(p.headRefOid);
  const commit = p.commits?.nodes?.at(-1)?.commit;
  // The commit list may lag the head for a moment: suites of another commit say nothing about this one.
  const suites = headSha !== null && commit?.oid === headSha ? (commit.checkSuites?.nodes ?? []) : [];
  const firstOf = (list: typeof suites): string | null => list.reduce<string | null>((first, c) => earlier(first, text(c?.createdAt)), null);
  const pushes = (side: "beforeCommit" | "afterCommit"): string[] => (headSha === null ? [] : raw.flatMap((e) => (e.__typename === "HeadRefForcePushedEvent" && e[side]?.oid === headSha && text(e.createdAt) !== null ? [e.createdAt!] : [])));
  const to = pushes("afterCommit");
  const since = earlier(firstOf(suites), to[0] ?? null);
  // A force push away from this head before any sign of it: the branch had it earlier, at a time GitHub does not say.
  const away = pushes("beforeCommit")[0] ?? null;
  const headSince = since !== null && away !== null && Date.parse(away) < Date.parse(since) ? null : since;
  // The commit may have been another branch's before (a stacked pull request): that branch's suites do not date this one's push.
  const headSetAt = to.at(-1) ?? firstOf(suites.filter((c) => c?.branch?.name === undefined || c.branch.name === p.headRefName));
  const entry = queueEntryItem(p.mergeQueueEntry);
  const atHead = entry?.enqueuedAt == null || headSetAt === null ? null : Date.parse(entry.enqueuedAt) >= Date.parse(headSetAt);
  return {
    number: p.number ?? number,
    state: p.state === "MERGED" ? "merged" : p.state === "OPEN" ? "open" : "closed",
    draft: p.isDraft === true,
    headSha,
    baseRef: text(p.baseRefName),
    mergeQueueEnabled: p.isMergeQueueEnabled === true,
    queueEntry: entry === null ? null : { ...entry, atHead },
    headSince,
    headSetAt,
    events: raw.flatMap((e): QueueEvent[] => {
      const at = { id: e.id ?? "", createdAt: text(e.createdAt), actor: login(e.actor) };
      if (e.__typename === "AddedToMergeQueueEvent") return [{ ...at, event: "added" }];
      if (e.__typename === "RemovedFromMergeQueueEvent") return [{ ...at, event: "removed", reason: text(e.reason)?.slice(0, 100) ?? null, beforeCommit: text(e.beforeCommit?.oid) }];
      return [];
    }),
    complete,
    nodeId: text(p.id),
    mergeCommit: text(p.mergeCommit?.oid),
  };
}

const present = (events: RawEvents | null | undefined): RawEvent[] => (events?.nodes ?? []).filter((e): e is RawEvent => e !== null);

/**
 * The queue facts of `numbers` (null for one that does not exist, when GitHub answers without an error), and with `base` that
 * branch's queue. One query, then one per older page of events while `maxPages` queries in all allow it.
 */
export async function readQueuePulls(
  client: GitHubClientOptions,
  input: { owner: string; repo: string; numbers: readonly number[]; base?: string; maxPages: number },
): Promise<{ pulls: (QueuePull | null)[]; queue?: BranchQueue; queries: number; rateLimit: RateLimitSnapshot }> {
  const variables: Record<string, unknown> = { owner: input.owner, name: input.repo, ...(input.base !== undefined ? { base: input.base } : {}) };
  input.numbers.forEach((n, i) => { variables[`n${i}`] = n; });
  const first = await githubGraphql<{ repository: Record<string, unknown> | null }>(client, pullsQuery(input.numbers.length, input.base !== undefined), variables);
  const repository = first.data.repository;
  if (repository === null || repository === undefined) throw new GitHubHttpError(`GitHub GraphQL returned 404: no repository ${input.owner}/${input.repo}`, 404);
  let queries = 1;
  let rateLimit = first.rateLimit;
  const pulls: (QueuePull | null)[] = [];
  for (const [i, number] of input.numbers.entries()) {
    const raw = repository[`p${i}`] as RawQueuePull | null | undefined;
    if (raw === null || raw === undefined) {
      pulls.push(null);
      continue;
    }
    let events = present(raw.timelineItems);
    let page = raw.timelineItems?.pageInfo;
    while (page?.hasPreviousPage === true && text(page.startCursor) !== null && queries < input.maxPages) {
      const older = await githubGraphql<{ repository: { pullRequest: { timelineItems?: RawEvents | null } | null } | null }>(client, OLDER_EVENTS_QUERY, { owner: input.owner, name: input.repo, number, before: page.startCursor });
      queries += 1;
      rateLimit = older.rateLimit;
      const items = older.data.repository?.pullRequest?.timelineItems;
      if (items === null || items === undefined) break;
      events = [...present(items), ...events];
      page = items.pageInfo;
    }
    pulls.push(queuePull(raw, number, events, page?.hasPreviousPage !== true));
  }
  if (input.base === undefined) return { pulls, queries, rateLimit };
  const branch = repository.queue as RawBranchQueue | null | undefined;
  const entries = (branch?.entries?.nodes ?? []).flatMap((e) => (typeof e?.pullRequest?.number === "number" ? [{ number: e.pullRequest.number, ...queueEntryItem(e)! }] : []));
  const total = branch?.entries?.totalCount ?? entries.length;
  return { pulls, queue: { base: input.base, enabled: branch !== null && branch !== undefined, entries, total, complete: entries.length >= total }, queries, rateLimit };
}
