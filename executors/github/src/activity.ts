// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What happened on a few pull requests, for a loop that must know without many reads (docs/design-executors.md): when a label was
 * last set and the reviews posted on the current head (docs/design-pr-triage-loop.md §2), and what the pull request's own author
 * wrote (docs/design-pr-maintain.md §16.6), or who did what since (§23). One GraphQL query, whatever the number of pull requests; ids, times and the opening of a
 * review's body only, never the text of a comment, so the result stays small.
 */
import { githubGraphql, GitHubHttpError, type GitHubClientOptions, type RateLimitSnapshot } from "./client.js";

/** Pull requests one read covers. */
export const MAX_ACTIVITY_PULLS = 20;
/** Of each pull request: the newest label events, reviews, comments and review threads read (GitHub's page limit), and the newest comments of a thread. */
const NEWEST = 100;
const NEWEST_IN_THREAD = 20;
/** Reviews of the head, and comments of the author, one item returns at most: the newest. */
const MAX_REVIEWS = 20;
const MAX_COMMENTS = 50;
/** Characters of a review's body returned: its first lines. */
export const OPENING_CHARS = 300;
/** With `events`, the newest of each kind one item returns at most, and the markers of one text: twenty busy pull requests still fit one read's result. */
const MAX_EVENT = { reviews: 8, comments: 15, threads: 10, commits: 15 } as const;
const MAX_MARKERS = 12;
const MAX_MARKER_CHARS = 160;
const MAX_FIRST_LINE = 120;

/** A text GraphLoom wrote: its executors and graphs mark each with an HTML comment. */
const GRAPHLOOM_TEXT = /<!-- graphloom-/;
const GRAPHLOOM_MARKER = /<!-- (graphloom-[^\r\n]*?) -->/g;

interface RawActor { login?: string; __typename?: string }
interface RawComment { databaseId?: number; createdAt?: string; body?: string; author?: RawActor | null; pullRequestReview?: { databaseId?: number } | null }
interface RawSignature { date?: string; user?: RawActor | null }
interface RawPull {
  number?: number;
  headRefOid?: string;
  author?: RawActor | null;
  timelineItems?: { nodes?: ({ createdAt?: string; label?: { name?: string } | null } | null)[] } | null;
  reviews?: { nodes?: ({ databaseId?: number; submittedAt?: string | null; authorAssociation?: string; state?: string; author?: RawActor | null; commit?: { oid?: string } | null; body?: string } | null)[] } | null;
  comments?: { nodes?: (RawComment | null)[] } | null;
  reviewThreads?: { nodes?: ({ first?: { nodes?: ({ databaseId?: number; pullRequestReview?: { databaseId?: number } | null } | null)[] } | null; newest?: { nodes?: (RawComment | null)[] } | null } | null)[] } | null;
  commits?: { nodes?: ({ commit?: { oid?: string; authoredDate?: string; committedDate?: string; author?: RawSignature | null; committer?: RawSignature | null } | null } | null)[] } | null;
}

/** A review of the pull request's current head, with the opening of its body (at most 300 characters). */
export interface HeadReview {
  id: number;
  user: string;
  association: string | null;
  submittedAt: string;
  opening: string;
}

/** A comment the pull request's author wrote: in the conversation, or in a review thread. Never an empty one, or one GraphLoom wrote. */
export type AuthorComment =
  | { id: number; kind: "conversation"; at: string }
  /** `rootId`: the comment that opened the thread; `reviewId`: the review it was posted with. */
  | { id: number; kind: "thread"; at: string; rootId: number; reviewId: number | null };

/**
 * With `events`: who did what on a pull request, each list its newest entries, oldest first, with the GraphLoom markers a text carries
 * (without `<!--` and `-->`) and never the text. A review without a body that decides nothing is left out (GitHub makes one for each
 * reply in a thread); commits are in the pull request's order.
 */
export interface PullEvents {
  reviews: { id: number; by: string; at: string; state: string; commit: string | null; firstLine: string; markers: string[] }[];
  comments: { id: number; by: string | null; at: string; markers: string[] }[];
  threads: { id: number; by: string | null; at: string; reviewId: number | null; markers: string[] }[];
  /** `author` and `committer`: the GitHub accounts, null when GitHub knows none. */
  commits: { sha: string; author: string | null; committer: string | null; authoredDate: string | null; committedDate: string | null }[];
}

export interface PullActivity {
  number: number;
  headSha: string | null;
  author: string | null;
  /** With `events`, and only when it is so: GitHub says the author is a bot (GraphQL names an app without its `[bot]`). */
  authorIsBot?: true;
  /** With `label`: when it was last set, null when no such event is among the newest 100 label events. */
  labeledAt?: string | null;
  /** With `label`: the newest reviews of the current head that have a body, oldest first. */
  headReviews?: HeadReview[];
  /** With `authorComments`: the newest comments of the author, oldest first. */
  authorComments?: AuthorComment[];
  events?: PullEvents;
}

const LABEL_FIELDS = `timelineItems(last: ${NEWEST}, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } }`;
const reviewFields = (state: boolean): string => `reviews(last: ${NEWEST}) { nodes { databaseId submittedAt authorAssociation${state ? " state" : ""} author { login } commit { oid } body } }`;
const COMMIT_FIELDS = `commits(last: ${MAX_EVENT.commits}) { nodes { commit { oid authoredDate committedDate author { user { login } } committer { user { login } } } } }`;
const commentFields = (events: boolean): string => `comments(last: ${NEWEST}) { nodes { databaseId createdAt author { login } body } }
      reviewThreads(last: ${NEWEST}) { nodes { first: comments(first: 1) { nodes { databaseId pullRequestReview { databaseId } } } newest: comments(last: ${NEWEST_IN_THREAD}) { nodes { databaseId createdAt author { login } body${events ? " pullRequestReview { databaseId }" : ""} } } } }`;

function activityQuery(count: number, label: boolean, comments: boolean, events: boolean): string {
  const variables = Array.from({ length: count }, (_, i) => `$n${i}: Int!`).join(", ");
  const fields = [`number headRefOid author { ${events ? "__typename " : ""}login }`, ...(label ? [LABEL_FIELDS] : []), ...(label || events ? [reviewFields(events)] : []), ...(comments || events ? [commentFields(events)] : []), ...(events ? [COMMIT_FIELDS] : [])].join("\n      ");
  const pulls = Array.from({ length: count }, (_, i) => `    a${i}: pullRequest(number: $n${i}) { ${fields} }`).join("\n");
  return `query($owner: String!, $name: String!, ${variables}) {\n  repository(owner: $owner, name: $name) {\n${pulls}\n  }\n}`;
}

const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const same = (a: string | null | undefined, b: string | null | undefined): boolean => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const byTime = (a: { at: string; id: number }, b: { at: string; id: number }): number => Date.parse(a.at) - Date.parse(b.at) || a.id - b.id;

function headReviews(p: RawPull): HeadReview[] {
  return (p.reviews?.nodes ?? [])
    .flatMap((r) =>
      r !== null && typeof r.databaseId === "number" && typeof r.author?.login === "string" && isTime(r.submittedAt) && typeof r.commit?.oid === "string" && r.commit.oid === p.headRefOid && typeof r.body === "string" && r.body.trim() !== ""
        ? [{ id: r.databaseId, user: r.author.login, association: r.authorAssociation ?? null, submittedAt: r.submittedAt, opening: r.body.slice(0, OPENING_CHARS) }]
        : [],
    )
    .slice(-MAX_REVIEWS);
}

function authorComments(p: RawPull): AuthorComment[] {
  const own = (c: RawComment | null): c is RawComment & { databaseId: number; createdAt: string } =>
    c !== null && typeof c.databaseId === "number" && isTime(c.createdAt) && same(c.author?.login, p.author?.login) && typeof c.body === "string" && c.body.trim() !== "" && !GRAPHLOOM_TEXT.test(c.body);
  const conversation = (p.comments?.nodes ?? []).filter(own).map((c): AuthorComment => ({ id: c.databaseId, kind: "conversation", at: c.createdAt }));
  const threads = (p.reviewThreads?.nodes ?? []).flatMap((t): AuthorComment[] => {
    const root = t?.first?.nodes?.[0];
    if (root === null || root === undefined || typeof root.databaseId !== "number") return [];
    const reviewId = root.pullRequestReview?.databaseId ?? null;
    return (t!.newest?.nodes ?? []).filter(own).flatMap((c) => (c.databaseId === root.databaseId ? [] : [{ id: c.databaseId, kind: "thread" as const, at: c.createdAt, rootId: root.databaseId!, reviewId }]));
  });
  return [...conversation, ...threads].sort(byTime).slice(-MAX_COMMENTS);
}

const markersOf = (body: string | undefined): string[] => [...(body ?? "").matchAll(GRAPHLOOM_MARKER)].slice(0, MAX_MARKERS).map((m) => m[1]!.slice(0, MAX_MARKER_CHARS));

function eventsOf(p: RawPull): PullEvents {
  const said = (c: RawComment | null): { id: number; by: string | null; at: string; markers: string[] }[] =>
    c !== null && typeof c.databaseId === "number" && isTime(c.createdAt) ? [{ id: c.databaseId, by: c.author?.login ?? null, at: c.createdAt, markers: markersOf(c.body) }] : [];
  return {
    reviews: (p.reviews?.nodes ?? [])
      .flatMap((r) => {
        if (r === null || typeof r.databaseId !== "number" || typeof r.author?.login !== "string" || !isTime(r.submittedAt) || typeof r.state !== "string") return [];
        const body = r.body ?? "";
        if (r.state === "COMMENTED" && body.trim() === "") return [];
        return [{ id: r.databaseId, by: r.author.login, at: r.submittedAt, state: r.state, commit: r.commit?.oid ?? null, firstLine: (body.split("\n")[0] ?? "").trim().slice(0, MAX_FIRST_LINE), markers: markersOf(body) }];
      })
      .sort(byTime)
      .slice(-MAX_EVENT.reviews),
    comments: (p.comments?.nodes ?? []).flatMap(said).sort(byTime).slice(-MAX_EVENT.comments),
    threads: (p.reviewThreads?.nodes ?? [])
      .flatMap((t) => (t?.newest?.nodes ?? []).flatMap((c) => said(c).map((x) => ({ id: x.id, by: x.by, at: x.at, reviewId: c?.pullRequestReview?.databaseId ?? null, markers: x.markers }))))
      .sort(byTime)
      .slice(-MAX_EVENT.threads),
    commits: (p.commits?.nodes ?? []).flatMap((n) => {
      const c = n?.commit;
      if (c === null || c === undefined || typeof c.oid !== "string") return [];
      return [{ sha: c.oid, author: c.author?.user?.login ?? null, committer: c.committer?.user?.login ?? null, authoredDate: isTime(c.authoredDate) ? c.authoredDate : null, committedDate: isTime(c.committedDate) ? c.committedDate : null }];
    }),
  };
}

/** The activity of `numbers`, in their order; a pull request GitHub does not find fails the read (GraphQL answers with an error). */
export async function readPullActivity(client: GitHubClientOptions, input: { owner: string; repo: string; numbers: readonly number[]; label?: string; authorComments?: boolean; events?: boolean }): Promise<{ items: PullActivity[]; rateLimit: RateLimitSnapshot }> {
  const variables: Record<string, unknown> = { owner: input.owner, name: input.repo, ...Object.fromEntries(input.numbers.map((n, i) => [`n${i}`, n])) };
  const res = await githubGraphql<{ repository: Record<string, RawPull | null> | null }>(client, activityQuery(input.numbers.length, input.label !== undefined, input.authorComments === true, input.events === true), variables);
  const repository = res.data.repository;
  if (repository === null || repository === undefined) throw new GitHubHttpError(`GitHub GraphQL returned 404: no repository ${input.owner}/${input.repo}`, 404);
  const items = input.numbers.map((number, i): PullActivity => {
    const p = repository[`a${i}`];
    if (p === null || p === undefined) throw new GitHubHttpError(`GitHub GraphQL returned 404: no pull request #${number} in ${input.owner}/${input.repo}`, 404);
    const set = (p.timelineItems?.nodes ?? []).flatMap((e) => (e !== null && same(e.label?.name, input.label) && isTime(e.createdAt) ? [e.createdAt] : []));
    return {
      number,
      headSha: p.headRefOid ?? null,
      author: p.author?.login ?? null,
      ...(input.label !== undefined ? { labeledAt: set.at(-1) ?? null, headReviews: headReviews(p) } : {}),
      ...(input.authorComments === true ? { authorComments: authorComments(p) } : {}),
      ...(input.events === true && p.author?.__typename === "Bot" ? { authorIsBot: true as const } : {}),
      ...(input.events === true ? { events: eventsOf(p) } : {}),
    };
  });
  return { items, rateLimit: res.rateLimit };
}
