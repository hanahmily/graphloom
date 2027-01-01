// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * What happened on a few pull requests, for a loop that must know without many reads (docs/design-executors.md): when a label was
 * last set and the reviews posted on the current head (docs/design-pr-triage-loop.md §2), and what the pull request's own author
 * wrote (docs/design-pr-maintain.md §16.6). One GraphQL query, whatever the number of pull requests; ids, times and the opening of a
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

/** A text GraphLoom wrote: its executors and graphs mark each with an HTML comment. */
const GRAPHLOOM_TEXT = /<!-- graphloom-/;

interface RawActor { login?: string }
interface RawComment { databaseId?: number; createdAt?: string; body?: string; author?: RawActor | null }
interface RawPull {
  number?: number;
  headRefOid?: string;
  author?: RawActor | null;
  timelineItems?: { nodes?: ({ createdAt?: string; label?: { name?: string } | null } | null)[] } | null;
  reviews?: { nodes?: ({ databaseId?: number; submittedAt?: string | null; authorAssociation?: string; author?: RawActor | null; commit?: { oid?: string } | null; body?: string } | null)[] } | null;
  comments?: { nodes?: (RawComment | null)[] } | null;
  reviewThreads?: { nodes?: ({ first?: { nodes?: ({ databaseId?: number; pullRequestReview?: { databaseId?: number } | null } | null)[] } | null; newest?: { nodes?: (RawComment | null)[] } | null } | null)[] } | null;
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

export interface PullActivity {
  number: number;
  headSha: string | null;
  author: string | null;
  /** With `label`: when it was last set, null when no such event is among the newest 100 label events. */
  labeledAt?: string | null;
  /** With `label`: the newest reviews of the current head that have a body, oldest first. */
  headReviews?: HeadReview[];
  /** With `authorComments`: the newest comments of the author, oldest first. */
  authorComments?: AuthorComment[];
}

const LABEL_FIELDS = `timelineItems(last: ${NEWEST}, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } }
      reviews(last: ${NEWEST}) { nodes { databaseId submittedAt authorAssociation author { login } commit { oid } body } }`;
const COMMENT_FIELDS = `comments(last: ${NEWEST}) { nodes { databaseId createdAt author { login } body } }
      reviewThreads(last: ${NEWEST}) { nodes { first: comments(first: 1) { nodes { databaseId pullRequestReview { databaseId } } } newest: comments(last: ${NEWEST_IN_THREAD}) { nodes { databaseId createdAt author { login } body } } } }`;

function activityQuery(count: number, label: boolean, comments: boolean): string {
  const variables = Array.from({ length: count }, (_, i) => `$n${i}: Int!`).join(", ");
  const fields = ["number headRefOid author { login }", ...(label ? [LABEL_FIELDS] : []), ...(comments ? [COMMENT_FIELDS] : [])].join("\n      ");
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

/** The activity of `numbers`, in their order; a pull request GitHub does not find fails the read (GraphQL answers with an error). */
export async function readPullActivity(client: GitHubClientOptions, input: { owner: string; repo: string; numbers: readonly number[]; label?: string; authorComments?: boolean }): Promise<{ items: PullActivity[]; rateLimit: RateLimitSnapshot }> {
  const variables: Record<string, unknown> = { owner: input.owner, name: input.repo, ...Object.fromEntries(input.numbers.map((n, i) => [`n${i}`, n])) };
  const res = await githubGraphql<{ repository: Record<string, RawPull | null> | null }>(client, activityQuery(input.numbers.length, input.label !== undefined, input.authorComments === true), variables);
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
    };
  });
  return { items, rateLimit: res.rateLimit };
}
