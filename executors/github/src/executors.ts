// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineExecutor, jsonSchemaProblem, type ExecutorContext, type ExecutorInputShape } from "@graphloom/sdk";
import {
  DEFAULT_GITHUB_API_URL,
  GITHUB_API_URL_ENV,
  GitHubHttpError,
  GitHubRateLimitError,
  githubGraphql,
  githubRequest,
  githubStreamLines,
  isAmbiguous,
  type GitHubClientOptions,
  type RateLimitSnapshot,
} from "./client.js";
import { closingReferences } from "./closing.js";
import {
  DEFAULT_AFTER_LINES,
  DEFAULT_BEFORE_LINES,
  DEFAULT_ERROR_WINDOWS,
  DEFAULT_LOG_BYTES,
  LogCollector,
  MAX_CONTEXT_LINES,
  MAX_ERROR_WINDOWS,
  MAX_LOG_BYTES,
  MAX_SCAN_BYTES,
} from "./job-log.js";
import { GITHUB_CREDENTIAL } from "./package.js";
import { MAX_ACTIVITY_PULLS, OPENING_CHARS, readPullActivity } from "./activity.js";
import { MAX_QUEUE_PULLS, QUEUE_ENTRY_FIELDS, queueEntryItem, readQueuePulls, type RawQueueEntry } from "./queue.js";

export const GITHUB_EXECUTOR_VERSION = "1";

const MAX_PAGES_PER_CALL = 10;
/** Pages scanned for an idempotency marker before reconciliation gives up. */
const MAX_RECONCILE_PAGES = 10;
/**
 * The most characters of an issue's or pull request's body, a comment, a review or a commit message a read returns:
 * GitHub's own maximum for a body (65,536), so a body GitHub stores comes back whole. Past it the text is cut, and the
 * read says so beside it (`bodyTruncated`, `bodyLength`), so a caller never mistakes a prefix for the whole.
 */
export const MAX_BODY_CHARS = 65_536;
/** The most characters of a pull request's title a timeline event reports (`titleTruncated` says when it was cut). */
export const MAX_TIMELINE_TITLE_CHARS = 200;
/** Largest file `get-file` returns whole: what the contents API itself serves inline. */
export const MAX_FILE_BYTES = 1_000_000;

const packageIdentity = readPackageIdentity();

type JobOutput = {
  status: "ok" | "failed" | "conflict";
  summary: string;
  evidence?: { kind: "other"; payload: { github: Record<string, unknown> } }[];
  /** Wait the host should honor before running this executor again. */
  retryAfterMs?: number;
  /**
   * On a failure: `none` when the executor knows the try changed nothing on
   * GitHub (a read's failure, or a write GitHub refused before anything was
   * written), which makes the failure definite (JobSpec `onFailure`). Absent
   * when a write's outcome is unknown or something was written.
   */
  effects?: "none";
};

interface RepoInput {
  owner: string;
  repo: string;
}

interface ListIssuesInput extends RepoInput {
  state?: "open" | "closed" | "all";
  labels?: string[];
  /** A login, `none` (unassigned) or `*` (assigned to anyone), as GitHub's `assignee` filter. */
  assignee?: string;
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface ListPullsInput extends RepoInput {
  state?: "open" | "closed" | "all";
  base?: string;
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface NumberInput extends RepoInput {
  number: number;
}

interface GetFileInput extends RepoInput {
  /** Repository-relative path of a text file. */
  path: string;
  /** Branch, tag or commit; the repository's default branch when absent. */
  ref?: string;
}

interface ListCommentsInput extends NumberInput {
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface CreateCommentInput extends RepoInput {
  issueNumber: number;
  body: string;
  idempotencyKey: string;
}

interface CreatePullInput extends RepoInput {
  head: string;
  base: string;
  title: string;
  body?: string;
  draft?: boolean;
  idempotencyKey: string;
}

interface ListMilestonesInput extends RepoInput {
  state?: "open" | "closed" | "all";
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface ReviewComment {
  path: string;
  line: number;
  side?: "LEFT" | "RIGHT";
  startLine?: number;
  body: string;
}

interface CreateReviewInput extends NumberInput {
  event: "REQUEST_CHANGES" | "COMMENT" | "APPROVE";
  body: string;
  comments?: ReviewComment[];
  commitId?: string;
  idempotencyKey: string;
}

interface AddLabelsInput extends NumberInput {
  labels: string[];
  createMissing?: boolean;
  idempotencyKey: string;
}

interface RemoveLabelsInput extends NumberInput {
  labels: string[];
  idempotencyKey: string;
}

interface UpdateIssueInput extends NumberInput {
  title?: string;
  body?: string;
  milestone?: number | null;
  /**
   * Refuse the edit if the issue changed since this time. GitHub's REST API has
   * no conditional update, so an edit landing between this check and the PATCH
   * can still be overwritten; `previous` in the evidence allows recovery.
   */
  expectedUpdatedAt?: string;
  /**
   * Set `milestone` only while the issue's milestone is this one (`null`: none): a milestone somebody set meanwhile is
   * left alone, reported as `skipped`, so a graph that fills in a missing milestone never replaces a person's.
   */
  expectedMilestone?: number | null;
  idempotencyKey: string;
}

interface RawMilestone {
  number: number;
  title: string;
  state?: string;
  due_on?: string | null;
  open_issues?: number;
  closed_issues?: number;
  html_url?: string;
}

interface RawLabel {
  name: string;
  color?: string;
  description?: string | null;
}

interface RawReview {
  id: number;
  /** The reviewer's relation to the repository (OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, ...). */
  author_association?: string;
  body?: string | null;
  state?: string;
  commit_id?: string;
  html_url?: string;
  user?: { login?: string } | null;
}

interface RawIssue {
  number: number;
  title: string;
  state: string;
  body?: string | null;
  html_url: string;
  user?: { login?: string; type?: string } | null;
  labels?: ({ name?: string } | string)[];
  milestone?: RawMilestone | null;
  comments?: number;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  pull_request?: unknown;
}

interface RawPull extends RawIssue {
  draft?: boolean;
  merged_at?: string | null;
  maintainer_can_modify?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string;
  merge_commit_sha?: string | null;
  head?: { ref?: string; sha?: string; label?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; sha?: string; label?: string; repo?: { full_name?: string } | null };
}

interface RawContent {
  type?: string;
  sha?: string;
  size?: number;
  encoding?: string;
  content?: string;
}

interface RawTimelineEvent {
  event?: string;
  created_at?: string;
  actor?: { login?: string } | null;
  commit_id?: string | null;
  state_reason?: string | null;
  source?: {
    type?: string;
    issue?: {
      number?: number;
      state?: string;
      html_url?: string;
      title?: string | null;
      body?: string | null;
      repository?: { full_name?: string } | null;
      pull_request?: { merged_at?: string | null } | null;
      head?: { ref?: string } | null;
    } | null;
  } | null;
}

interface RawComment {
  id: number;
  html_url: string;
  body?: string | null;
  user?: { login?: string } | null;
  created_at?: string;
}

// Declared input shapes of the read executors, shown to whoever composes a job.
const REPO_PROPERTIES = {
  owner: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}$" },
  repo: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}$" },
};
const PAGE_PROPERTIES = {
  perPage: { type: "integer", minimum: 1, maximum: 100 },
  maxPages: { type: "integer", minimum: 1, maximum: MAX_PAGES_PER_CALL },
  cursor: { type: "string", pattern: "^[1-9][0-9]{0,6}$", description: "The nextCursor of an earlier incomplete page." },
};
/** A GitHub login (alphanumerics and hyphens, up to 39, an optional `[bot]` suffix), or `*`; `none` already has a login's shape. */
const ASSIGNEE_PATTERN = "^([A-Za-z0-9][A-Za-z0-9-]{0,38}(\\[bot\\])?|\\*)$";
const STATE = { type: "string", enum: ["open", "closed", "all"] };
const NUMBER = { type: "integer", minimum: 1 };
const EXAMPLE_REPO = { owner: "apache", repo: "skywalking-banyandb" };

function readShape(required: string[], properties: Record<string, unknown>, example: Record<string, unknown>): {
  inputShape: ExecutorInputShape;
  inputProblem: (v: unknown) => string | undefined;
} {
  const schema = { type: "object", required: ["owner", "repo", ...required], properties: { ...REPO_PROPERTIES, ...properties } };
  return { inputShape: { schema, example: { ...EXAMPLE_REPO, ...example } }, inputProblem: (v) => jsonSchemaProblem(schema, v) };
}

// ---------------------------------------------------------------------------
// Reads

export const listIssues = defineExecutor<ListIssuesInput, JobOutput>({
  id: "graphloom.github/list-issues",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    [],
    {
      state: STATE,
      labels: { type: "array", maxItems: 20, items: { type: "string", maxLength: 100 } },
      assignee: { type: "string", pattern: ASSIGNEE_PATTERN, description: "A login, `none` for unassigned issues, or `*` for any assignee." },
      ...PAGE_PROPERTIES,
    },
    { state: "open" },
  ),
  inputSchema: (v): v is ListIssuesInput =>
    isRepoInput(v) &&
    optionalEnum(v, "state", ["open", "closed", "all"]) &&
    optionalStringArray(v, "labels") &&
    optionalAssignee(v) &&
    isPageInput(v),
  async execute(input, ctx) {
    const query = {
      owner: input.owner,
      repo: input.repo,
      state: input.state ?? "open",
      labels: input.labels ?? [],
      perPage: input.perPage ?? 30,
      ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
    };
    return runRead(ctx, "list-issues", query, async (client) => {
      const params = new URLSearchParams({ state: query.state, per_page: String(query.perPage) });
      if (query.labels.length > 0) params.set("labels", query.labels.join(","));
      if (input.assignee !== undefined) params.set("assignee", input.assignee);
      const pages = await fetchPages<RawIssue>(
        client,
        `/repos/${repoPath(input)}/issues`,
        params,
        input,
      );
      // The issues endpoint also returns pull requests; they are not issues.
      const items = pages.items.filter((i) => i.pull_request === undefined).map(summarizeIssue);
      const excludedPullRequests = pages.items.length - items.length;
      return {
        summary: `listed ${items.length} issues from ${pages.page.pagesFetched} page(s); ${
          pages.page.complete ? "complete" : `more after cursor ${pages.page.nextCursor}`
        }`,
        github: { items, page: { ...pages.page, excludedPullRequests }, rateLimit: pages.rateLimit },
      };
    });
  },
});

export const listPulls = defineExecutor<ListPullsInput, JobOutput>({
  id: "graphloom.github/list-pulls",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape([], { state: STATE, base: { type: "string", maxLength: 255 }, ...PAGE_PROPERTIES }, { state: "open" }),
  inputSchema: (v): v is ListPullsInput =>
    isRepoInput(v) &&
    optionalEnum(v, "state", ["open", "closed", "all"]) &&
    optionalRef(v, "base") &&
    isPageInput(v),
  async execute(input, ctx) {
    const query = {
      owner: input.owner,
      repo: input.repo,
      state: input.state ?? "open",
      perPage: input.perPage ?? 30,
      ...(input.base !== undefined ? { base: input.base } : {}),
    };
    return runRead(ctx, "list-pulls", query, async (client) => {
      const params = new URLSearchParams({ state: query.state, per_page: String(query.perPage) });
      if (input.base !== undefined) params.set("base", input.base);
      const pages = await fetchPages<RawPull>(client, `/repos/${repoPath(input)}/pulls`, params, input);
      // `closes`, as in get-pull: the issues each pull request's title and body close with GitHub's closing keywords.
      const items = pages.items.map((pull) => ({ ...summarizePull(pull), closes: closingReferences(`${pull.title ?? ""}\n${pull.body ?? ""}`, pull.base?.repo?.full_name ?? `${input.owner}/${input.repo}`, webHost(pull.html_url)) }));
      return {
        summary: `listed ${items.length} pull requests from ${pages.page.pagesFetched} page(s); ${
          pages.page.complete ? "complete" : `more after cursor ${pages.page.nextCursor}`
        }`,
        github: { items, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

export const getIssue = defineExecutor<NumberInput, JobOutput>({
  id: "graphloom.github/get-issue",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(["number"], { number: NUMBER }, { number: 1 }),
  inputSchema: (v): v is NumberInput => isRepoInput(v) && isPositiveInt(field(v, "number")),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, number: input.number };
    return runRead(ctx, "get-issue", query, async (client) => {
      const res = await githubRequest<RawIssue>(
        client,
        "GET",
        `/repos/${repoPath(input)}/issues/${input.number}`,
      );
      return {
        summary: `fetched issue #${res.data.number}`,
        github: { item: { ...summarizeIssue(res.data), ...bodyFields(res.data.body) }, rateLimit: res.rateLimit },
      };
    });
  },
});

export const getPull = defineExecutor<NumberInput, JobOutput>({
  id: "graphloom.github/get-pull",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(["number"], { number: NUMBER }, { number: 1 }),
  inputSchema: (v): v is NumberInput => isRepoInput(v) && isPositiveInt(field(v, "number")),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, number: input.number };
    return runRead(ctx, "get-pull", query, async (client) => {
      const res = await githubRequest<RawPull>(
        client,
        "GET",
        `/repos/${repoPath(input)}/pulls/${input.number}`,
      );
      const pull = res.data;
      const repository = pull.base?.repo?.full_name ?? `${input.owner}/${input.repo}`;
      return {
        summary: `fetched pull request #${pull.number}`,
        github: {
          item: {
            ...summarizePull(pull),
            ...bodyFields(pull.body),
            // Only when GitHub says the author's account is a bot.
            ...(pull.user?.type === "Bot" ? { authorIsBot: true } : {}),
            // Whether the author lets maintainers edit the head branch (a fork's), GitHub's merge state (`mergeable`: true,
            // false on a conflict, null while GitHub computes it; `mergeableState`: `behind`, `dirty`, `clean`, `blocked`, ...),
            // and the issues its title and body close with GitHub's closing keywords, read from the whole text.
            maintainerCanModify: pull.maintainer_can_modify === true,
            mergeable: typeof pull.mergeable === "boolean" ? pull.mergeable : null,
            mergeableState: typeof pull.mergeable_state === "string" && pull.mergeable_state !== "" ? pull.mergeable_state.toLowerCase() : "unknown",
            // GitHub's test merge of an open pull request into its base (null while it computes one, and on a conflict); the merge itself once merged.
            mergeCommitSha: typeof pull.merge_commit_sha === "string" ? pull.merge_commit_sha : null,
            closes: closingReferences(`${pull.title ?? ""}\n${pull.body ?? ""}`, repository, webHost(pull.html_url)),
          },
          rateLimit: res.rateLimit,
        },
      };
    });
  },
});

/**
 * The login the credential authenticates as (`GET /user`): what a graph compares a review's author to, to tell its own
 * post from one somebody else made. Takes the repository like every read, which it does not use.
 */
export const getViewer = defineExecutor<RepoInput, JobOutput>({
  id: "graphloom.github/get-viewer",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape([], {}, {}),
  inputSchema: (v): v is RepoInput => isRepoInput(v),
  async execute(input, ctx) {
    return runRead(ctx, "get-viewer", { owner: input.owner, repo: input.repo }, async (client) => {
      const res = await githubRequest<{ login?: string }>(client, "GET", "/user");
      return { summary: `authenticated as ${res.data.login ?? "unknown"}`, github: { item: { login: res.data.login ?? null }, rateLimit: res.rateLimit } };
    });
  },
});

/**
 * One text file at a ref, whole, with its blob sha. A path that is not a
 * readable text file is an answer, not a failed read: the item says
 * `found: false` and why, so the caller can name the problem.
 */
export const getFile = defineExecutor<GetFileInput, JobOutput>({
  id: "graphloom.github/get-file",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["path"],
    {
      path: { type: "string", minLength: 1, maxLength: 1_000, description: "Repository-relative path of a text file." },
      ref: { type: "string", pattern: "^[A-Za-z0-9_.\\/:-]{1,255}$", description: "Branch, tag or commit; the default branch when absent." },
    },
    { path: "docs/design.md", ref: "main" },
  ),
  inputSchema: (v): v is GetFileInput => isRepoInput(v) && isFilePath(field(v, "path")) && optionalRef(v, "ref"),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, path: input.path, ref: input.ref ?? null };
    return runRead(ctx, "get-file", query, async (client) => {
      const target = `/repos/${repoPath(input)}/contents/${input.path.split("/").map(encodeURIComponent).join("/")}`;
      const answer = (reason: string, why: string, rateLimit: RateLimitSnapshot = {}) => ({
        summary: `${input.path} was not read: ${why}`,
        github: { item: { found: false, path: input.path, ref: input.ref ?? null, reason }, rateLimit },
      });
      let res: Awaited<ReturnType<typeof githubRequest<RawContent | RawContent[]>>>;
      try {
        res = await githubRequest<RawContent | RawContent[]>(client, "GET", input.ref !== undefined ? `${target}?ref=${encodeURIComponent(input.ref)}` : target);
      } catch (err) {
        if ((err as { status?: unknown }).status === 404) return answer("not-found", "no such file at that ref");
        throw err;
      }
      const data = res.data;
      if (Array.isArray(data) || data === undefined || data.type !== "file") return answer("not-a-file", "the path is not a regular file", res.rateLimit);
      const size = data.size ?? 0;
      if (size > MAX_FILE_BYTES || data.encoding !== "base64" || typeof data.content !== "string") {
        return answer("too-large", `${size} bytes, more than the ${MAX_FILE_BYTES} the contents API returns inline`, res.rateLimit);
      }
      const bytes = Buffer.from(data.content, "base64");
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return answer("not-text", "the file is not UTF-8 text", res.rateLimit);
      }
      return {
        summary: `read ${input.path} (${bytes.length} bytes, blob ${(data.sha ?? "").slice(0, 12)})`,
        github: { item: { found: true, path: input.path, ref: input.ref ?? null, sha: data.sha ?? null, size: bytes.length, text }, rateLimit: res.rateLimit },
      };
    });
  },
});

export const listIssueComments = defineExecutor<ListCommentsInput, JobOutput>({
  id: "graphloom.github/list-issue-comments",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(["number"], { number: NUMBER, ...PAGE_PROPERTIES }, { number: 1 }),
  inputSchema: (v): v is ListCommentsInput =>
    isRepoInput(v) && isPositiveInt(field(v, "number")) && isPageInput(v),
  async execute(input, ctx) {
    const query = {
      owner: input.owner,
      repo: input.repo,
      number: input.number,
      perPage: input.perPage ?? 30,
    };
    return runRead(ctx, "list-issue-comments", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      const pages = await fetchPages<RawComment>(
        client,
        `/repos/${repoPath(input)}/issues/${input.number}/comments`,
        params,
        input,
      );
      const items = pages.items.map((c) => ({
        id: c.id,
        url: c.html_url,
        author: c.user?.login ?? null,
        createdAt: c.created_at ?? null,
        ...bodyFields(c.body),
      }));
      return {
        summary: `listed ${items.length} comments on #${input.number}; ${
          pages.page.complete ? "complete" : `more after cursor ${pages.page.nextCursor}`
        }`,
        github: { items, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

// ---------------------------------------------------------------------------
// Writes: each carries an idempotency marker and reconciles against observed
// remote state before (and after an ambiguous) POST. Remote effects are never
// promised exactly-once; an unestablished outcome is reported, not retried.

export const createIssueComment = defineExecutor<CreateCommentInput, JobOutput>({
  id: "graphloom.github/create-issue-comment",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputSchema: (v): v is CreateCommentInput =>
    isRepoInput(v) &&
    isPositiveInt(field(v, "issueNumber")) &&
    isNonEmptyString(field(v, "body")) &&
    isIdempotencyKey(field(v, "idempotencyKey")),
  async execute(input, ctx) {
    const client = await writeClient(ctx);
    if (typeof client === "string") return failed(client);
    const marker = operationMarker(ctx, input.idempotencyKey);
    const target = { owner: input.owner, repo: input.repo, issueNumber: input.issueNumber };
    const commentsPath = `/repos/${repoPath(input)}/issues/${input.issueNumber}/comments`;
    const find = () => findMarked<RawComment>(client, commentsPath, marker, (c) => c.body);

    return runWrite("create-issue-comment", target, input.idempotencyKey, async () => {
      const existing = await find();
      if (existing.kind === "found") {
        return reconciled(`comment already posted (${existing.item.html_url})`, {
          comment: { id: existing.item.id, url: existing.item.html_url },
        });
      }
      if (existing.kind === "unknown") return failed(existing.reason);
      try {
        const res = await githubRequest<RawComment>(client, "POST", commentsPath, {
          body: `${input.body}\n\n${marker}`,
        });
        return created(`commented on #${input.issueNumber} (${res.data.html_url})`, {
          comment: { id: res.data.id, url: res.data.html_url },
          rateLimit: res.rateLimit,
        });
      } catch (err) {
        if (!isAmbiguous(err)) throw err;
        const after = await find().catch(() => ({ kind: "unknown" as const, reason: "recheck failed" }));
        if (after.kind === "found") {
          return reconciled(`comment POST outcome confirmed by marker (${after.item.html_url})`, {
            comment: { id: after.item.id, url: after.item.html_url },
          });
        }
        return ambiguous(
          `comment outcome unknown: ${errorText(err)}; no marked comment is visible, retry reconciles by idempotency key before posting`,
        );
      }
    });
  },
});

export const createPull = defineExecutor<CreatePullInput, JobOutput>({
  id: "graphloom.github/create-pull",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputSchema: (v): v is CreatePullInput =>
    isRepoInput(v) &&
    isRef(field(v, "head")) &&
    isRef(field(v, "base")) &&
    isNonEmptyString(field(v, "title")) &&
    optionalString(v, "body") &&
    optionalBoolean(v, "draft") &&
    isIdempotencyKey(field(v, "idempotencyKey")),
  async execute(input, ctx) {
    const client = await writeClient(ctx);
    if (typeof client === "string") return failed(client);
    const marker = operationMarker(ctx, input.idempotencyKey);
    const head = input.head.includes(":") ? input.head : `${input.owner}:${input.head}`;
    const target = { owner: input.owner, repo: input.repo, head, base: input.base };
    const pullsPath = `/repos/${repoPath(input)}/pulls`;

    const inspect = async (): Promise<JobOutput | undefined> => {
      let foreign: RawPull | undefined;
      let page: number | undefined = 1;
      for (let fetched = 0; page !== undefined; fetched += 1) {
        if (fetched >= MAX_RECONCILE_PAGES) {
          return failed(
            `cannot reconcile: more than ${MAX_RECONCILE_PAGES} pages of pull requests for ${head} -> ${input.base}`,
          );
        }
        const params = new URLSearchParams({
          state: "all",
          head,
          base: input.base,
          per_page: "100",
          page: String(page),
        });
        const res: Awaited<ReturnType<typeof githubRequest<RawPull[]>>> = await githubRequest<RawPull[]>(
          client,
          "GET",
          `${pullsPath}?${params.toString()}`,
        );
        const ours = res.data.find((p) => (p.body ?? "").includes(marker));
        if (ours) {
          return reconciled(`pull request already created (#${ours.number})`, {
            pull: summarizePull(ours),
          });
        }
        foreign ??= res.data.find((p) => p.state === "open");
        page = res.nextPage;
      }
      if (foreign) {
        return {
          status: "conflict",
          summary: `open pull request #${foreign.number} for ${head} -> ${input.base} lacks this operation's marker; not creating a duplicate`,
          evidence: [evidence("write", { outcome: "conflict", pull: summarizePull(foreign) })],
          effects: "none",
        };
      }
      return undefined;
    };

    return runWrite("create-pull", target, input.idempotencyKey, async () => {
      const before = await inspect();
      if (before) return before;
      try {
        const res = await githubRequest<RawPull>(client, "POST", pullsPath, {
          title: input.title,
          head,
          base: input.base,
          body: `${input.body ?? ""}\n\n${marker}`.trimStart(),
          ...(input.draft !== undefined ? { draft: input.draft } : {}),
        });
        return created(`created pull request #${res.data.number}`, {
          pull: summarizePull(res.data),
          rateLimit: res.rateLimit,
        });
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        if (!isAmbiguous(err) && status !== 422) throw err;
        // A 422 can mean a concurrent create won the race; otherwise it is a definite rejection.
        const after = await inspect().catch(() => undefined);
        if (after && after.status !== "failed") return after;
        if (status === 422) throw err;
        return ambiguous(
          `pull request outcome unknown: ${errorText(err)}; none is visible for ${head} -> ${input.base}, retry reconciles before creating`,
        );
      }
    });
  },
});

export const createPullReview = defineExecutor<CreateReviewInput, JobOutput>({
  id: "graphloom.github/create-pull-review",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputSchema: (v): v is CreateReviewInput =>
    isRepoInput(v) &&
    isPositiveInt(field(v, "number")) &&
    ["REQUEST_CHANGES", "COMMENT", "APPROVE"].includes(field(v, "event") as string) &&
    isNonEmptyString(field(v, "body")) &&
    isReviewComments(field(v, "comments")) &&
    (field(v, "commitId") === undefined || isSha(field(v, "commitId"))) &&
    isIdempotencyKey(field(v, "idempotencyKey")),
  async execute(input, ctx) {
    const client = await writeClient(ctx);
    if (typeof client === "string") return failed(client);
    const marker = operationMarker(ctx, input.idempotencyKey);
    const target = { owner: input.owner, repo: input.repo, number: input.number, event: input.event };
    const reviewsPath = `/repos/${repoPath(input)}/pulls/${input.number}/reviews`;
    const find = () => findMarked<RawReview>(client, reviewsPath, marker, (r) => r.body);

    return runWrite("create-pull-review", target, input.idempotencyKey, async () => {
      const existing = await find();
      if (existing.kind === "found") {
        return reconciled(`review already submitted (${existing.item.html_url})`, {
          review: summarizeReview(existing.item),
        });
      }
      if (existing.kind === "unknown") return failed(existing.reason);
      try {
        const res = await githubRequest<RawReview>(client, "POST", reviewsPath, {
          event: input.event,
          body: `${input.body}\n\n${marker}`,
          ...(input.commitId !== undefined ? { commit_id: input.commitId } : {}),
          ...(input.comments !== undefined && input.comments.length > 0
            ? { comments: input.comments.map(toApiReviewComment) }
            : {}),
        });
        return created(`submitted ${res.data.state ?? input.event} review on #${input.number} (${res.data.html_url})`, {
          review: summarizeReview(res.data),
          rateLimit: res.rateLimit,
        });
      } catch (err) {
        if (!isAmbiguous(err)) throw err;
        const after = await find().catch(() => ({ kind: "unknown" as const, reason: "recheck failed" }));
        if (after.kind === "found") {
          return reconciled(`review POST outcome confirmed by marker (${after.item.html_url})`, {
            review: summarizeReview(after.item),
          });
        }
        return ambiguous(
          `review outcome unknown: ${errorText(err)}; no marked review is visible, retry reconciles by idempotency key before posting`,
        );
      }
    });
  },
});

// Label and field edits converge on a desired state, so observed remote state
// (not a marker) decides whether a retry still has anything to do.

export const addLabels = defineExecutor<AddLabelsInput, JobOutput>({
  id: "graphloom.github/add-labels",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputSchema: (v): v is AddLabelsInput =>
    isRepoInput(v) &&
    isPositiveInt(field(v, "number")) &&
    isLabelList(field(v, "labels")) &&
    optionalBoolean(v, "createMissing") &&
    isIdempotencyKey(field(v, "idempotencyKey")),
  async execute(input, ctx) {
    const client = await writeClient(ctx);
    if (typeof client === "string") return failed(client);
    const target = { owner: input.owner, repo: input.repo, number: input.number, labels: input.labels };
    const issuePath = `/repos/${repoPath(input)}/issues/${input.number}`;
    const missingFrom = (current: string[]) => {
      const have = new Set(current.map((l) => l.toLowerCase()));
      return input.labels.filter((l) => !have.has(l.toLowerCase()));
    };

    // Whether something may have been written: a failure before any write, or a write GitHub refused outright, changed nothing (definite).
    let wrote = false;
    const addMissing = async (): Promise<JobOutput> => {
      const before = await githubRequest<RawIssue>(client, "GET", issuePath);
      const missing = missingFrom(labelNames(before.data));
      if (missing.length === 0) {
        return reconciled(`#${input.number} already has ${input.labels.join(", ")}`, {
          added: [],
          labels: labelNames(before.data),
        });
      }
      const createdLabels: string[] = [];
      for (const name of missing) {
        if (await labelExists(client, input, name)) continue;
        if (input.createMissing !== true) {
          return failed(
            `label "${name}" does not exist in ${input.owner}/${input.repo}; set createMissing to create it`,
          );
        }
        wrote = true;
        if (await createLabel(client, input, name)) createdLabels.push(name);
      }
      try {
        const res = await githubRequest<RawLabel[]>(client, "POST", `${issuePath}/labels`, { labels: missing });
        wrote = true;
        return updated(`added ${missing.join(", ")} to #${input.number}`, {
          added: missing,
          ...(createdLabels.length > 0 ? { createdLabels } : {}),
          labels: res.data.map((l) => l.name),
          rateLimit: res.rateLimit,
        });
      } catch (err) {
        // Only GitHub's own refusal (a 4xx, a rate limit) says the labels were not added; anything else may have applied.
        if (!refusedByGitHub(err)) wrote = true;
        if (!isAmbiguous(err)) throw err;
        const after = await githubRequest<RawIssue>(client, "GET", issuePath).catch(() => undefined);
        if (after && missingFrom(labelNames(after.data)).length === 0) {
          return updated(`label POST outcome confirmed by re-read of #${input.number}`, {
            added: missing,
            labels: labelNames(after.data),
          });
        }
        return ambiguous(`label outcome unknown: ${errorText(err)}; retry re-reads #${input.number} before adding`);
      }
    };

    return runWrite("add-labels", target, input.idempotencyKey, async () => {
      let out: JobOutput;
      try {
        out = await addMissing();
      } catch (err) {
        out = failure("add-labels", err);
      }
      return wrote ? out : definite(out);
    });
  },
});

export const removeLabels = defineExecutor<RemoveLabelsInput, JobOutput>({
  id: "graphloom.github/remove-labels",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputSchema: (v): v is RemoveLabelsInput =>
    isRepoInput(v) &&
    isPositiveInt(field(v, "number")) &&
    isLabelList(field(v, "labels")) &&
    isIdempotencyKey(field(v, "idempotencyKey")),
  async execute(input, ctx) {
    const client = await writeClient(ctx);
    if (typeof client === "string") return failed(client);
    const target = { owner: input.owner, repo: input.repo, number: input.number, labels: input.labels };
    const issuePath = `/repos/${repoPath(input)}/issues/${input.number}`;
    const presentIn = (current: string[]) => {
      const wanted = new Set(input.labels.map((l) => l.toLowerCase()));
      return current.filter((l) => wanted.has(l.toLowerCase()));
    };

    return runWrite("remove-labels", target, input.idempotencyKey, async () => {
      const before = await githubRequest<RawIssue>(client, "GET", issuePath);
      const toRemove = presentIn(labelNames(before.data));
      if (toRemove.length === 0) {
        return reconciled(`#${input.number} has none of ${input.labels.join(", ")}`, {
          removed: [],
          labels: labelNames(before.data),
        });
      }
      const removed: string[] = [];
      let labels = labelNames(before.data);
      for (const name of toRemove) {
        try {
          const res = await githubRequest<RawLabel[]>(
            client,
            "DELETE",
            `${issuePath}/labels/${encodeURIComponent(name)}`,
          );
          labels = res.data.map((l) => l.name);
          removed.push(name);
        } catch (err) {
          // Someone else removed it between the read and the delete.
          if ((err as { status?: unknown }).status === 404) {
            labels = labels.filter((l) => l !== name);
            continue;
          }
          if (isAmbiguous(err)) {
            const after = await githubRequest<RawIssue>(client, "GET", issuePath).catch(() => undefined);
            if (after && presentIn(labelNames(after.data)).length === 0) {
              return updated(`label removal confirmed by re-read of #${input.number}`, {
                removed: toRemove,
                labels: labelNames(after.data),
              });
            }
            return ambiguous(
              `label removal outcome unknown: ${errorText(err)}; retry re-reads #${input.number} before removing`,
            );
          }
          if (removed.length === 0) throw err;
          return failed(
            `${errorText(err)}; already removed ${removed.join(", ")} from #${input.number}, retry re-reads before removing the rest`,
          );
        }
      }
      return updated(`removed ${toRemove.join(", ")} from #${input.number}`, { removed: toRemove, labels });
    });
  },
});

/** The stage labels (docs/design-pr-triage-loop.md §3): a pull request carries at most one. */
export const STAGE_LABELS = ["gl:intake-review", "gl:code-review", "gl:awaiting-author", "gl:needs-maintainer", "gl:review-passed", "gl:invalid"] as const;
/**
 * A stage label a profile names itself (the intake review's `stageLabels.invalid`, for a pull request the maintainer judged
 * invalid): `gl:` and a lower-case name. A transition may name one as `from` or `to`; the pull request's stage labels are then the
 * known ones and the ones the call names, and no other `gl:` label (a hold label, say) is read as a stage label.
 */
export const CUSTOM_STAGE_LABEL = "^gl:[a-z0-9][a-z0-9-]{0,48}$";
const isCustomStageLabel = (v: unknown): v is string => typeof v === "string" && new RegExp(CUSTOM_STAGE_LABEL).test(v);

interface TransitionStageLabelInput extends NumberInput {
  from: string;
  to: string;
  expectedHead: string;
  idempotencyKey: string;
}

/**
 * One guarded stage transition (docs/design-pr-triage-loop.md §6): reads the pull request, then replaces its label set
 * in one request (`PUT /issues/{n}/labels`: every non-stage label unchanged, the one stage label `to`), so there is no
 * window with no stage label or with two. The state read decides: a head other than `expectedHead` is `stale` (nothing
 * written); stage labels exactly `{to}` is `reconciled` (a retry); exactly `{from}` (none, when `from` is empty) is
 * written (`updated`); anything else, a person or another graph having moved it, is `moved` (nothing written).
 */
const TRANSITION_SCHEMA = {
  type: "object",
  required: ["owner", "repo", "number", "from", "to", "expectedHead", "idempotencyKey"],
  properties: {
    ...REPO_PROPERTIES,
    number: { type: "integer", minimum: 1 },
    from: { type: "string", pattern: `^(|${CUSTOM_STAGE_LABEL.slice(1, -1)})$`, description: "The stage label the pull request carries now (one of gl:intake-review, gl:code-review, gl:awaiting-author, gl:needs-maintainer, gl:review-passed, gl:invalid, or a profile's own gl: label), or empty when it carries none." },
    to: { type: "string", pattern: `^(|${CUSTOM_STAGE_LABEL.slice(1, -1)})$`, description: "The stage label to move to, or empty to remove the pull request's stage label (a run consuming the label that triggered it)." },
    expectedHead: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The head the transition is about: a pull request at another head is left alone." },
    idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$" },
  },
};

export const transitionStageLabel = defineExecutor<TransitionStageLabelInput, JobOutput>({
  id: "graphloom.github/transition-stage-label",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputShape: {
    schema: TRANSITION_SCHEMA,
    example: { ...EXAMPLE_REPO, number: 7, from: "", to: "gl:code-review", expectedHead: "a".repeat(40), idempotencyKey: "route-7" },
  },
  inputProblem: (v) => jsonSchemaProblem(TRANSITION_SCHEMA, v),
  inputSchema: (v): v is TransitionStageLabelInput =>
    isRepoInput(v) &&
    isPositiveInt(field(v, "number")) &&
    (field(v, "from") === "" || isCustomStageLabel(field(v, "from"))) &&
    (field(v, "to") === "" || isCustomStageLabel(field(v, "to"))) &&
    (field(v, "to") !== "" || field(v, "from") !== "") &&
    isSha(field(v, "expectedHead")) &&
    String(field(v, "expectedHead")).length === 40 &&
    isIdempotencyKey(field(v, "idempotencyKey")),
  async execute(input, ctx) {
    const client = await writeClient(ctx);
    if (typeof client === "string") return failed(client);
    const target = { owner: input.owner, repo: input.repo, number: input.number, from: input.from, to: input.to };
    const issuePath = `/repos/${repoPath(input)}/issues/${input.number}`;
    const isStage = (l: string): boolean => (STAGE_LABELS as readonly string[]).includes(l.toLowerCase()) || l.toLowerCase() === input.from || l.toLowerCase() === input.to;
    const stagesOf = (labels: string[]): string[] => labels.filter(isStage).map((l) => l.toLowerCase());
    let wrote = false;
    return runWrite("transition-stage-label", target, input.idempotencyKey, async () => {
      let out: JobOutput;
      try {
        const pull = await githubRequest<RawPull>(client, "GET", `/repos/${repoPath(input)}/pulls/${input.number}`);
        const head = pull.data.head?.sha ?? "";
        const labels = labelNames(pull.data);
        const stages = stagesOf(labels);
        if (head !== input.expectedHead) {
          out = { status: "ok", summary: `#${input.number} is at ${head.slice(0, 12)}, not ${input.expectedHead.slice(0, 12)}: no label changed`, evidence: [evidence("write", { outcome: "stale", head, labels })] };
        } else if (input.to === "" ? stages.length === 0 : stages.length === 1 && stages[0] === input.to) {
          out = reconciled(input.to === "" ? `#${input.number} carries no stage label` : `#${input.number} already carries ${input.to}`, { labels });
        } else if ((input.from === "" && stages.length === 0) || (stages.length === 1 && stages[0] === input.from)) {
          if (input.to !== "" && !(await labelExists(client, input, input.to))) {
            wrote = true;
            await createLabel(client, input, input.to);
          }
          const next = [...labels.filter((l) => !isStage(l)), ...(input.to === "" ? [] : [input.to])];
          try {
            const res = await githubRequest<RawLabel[]>(client, "PUT", `${issuePath}/labels`, { labels: next });
            wrote = true;
            out = updated(`${input.to === "" ? `removed ${input.from} from #${input.number}` : `moved #${input.number} from ${input.from || "no stage label"} to ${input.to}`}`, { from: input.from, to: input.to, labels: res.data.map((l) => l.name), rateLimit: res.rateLimit });
          } catch (err) {
            if (!refusedByGitHub(err)) wrote = true;
            if (!isAmbiguous(err)) throw err;
            const after = await githubRequest<RawIssue>(client, "GET", issuePath).catch(() => undefined);
            const now = after === undefined ? [] : stagesOf(labelNames(after.data));
            if (input.to === "" ? now.length === 0 : now.length === 1 && now[0] === input.to) out = updated(`stage label write confirmed by re-read of #${input.number}`, { from: input.from, to: input.to, labels: labelNames(after!.data) });
            else out = ambiguous(`stage label outcome unknown: ${errorText(err)}; retry re-reads #${input.number} before writing`);
          }
        } else {
          out = { status: "ok", summary: `#${input.number} carries ${stages.join(", ") || "no stage label"}, not ${input.from || "none"}: someone moved it; no label changed`, evidence: [evidence("write", { outcome: "moved", stageLabels: stages, labels })] };
        }
      } catch (err) {
        out = failure("transition-stage-label", err);
      }
      return wrote ? out : definite(out);
    });
  },
});

export const updateIssue = defineExecutor<UpdateIssueInput, JobOutput>({
  id: "graphloom.github/update-issue",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputSchema: (v): v is UpdateIssueInput =>
    isRepoInput(v) &&
    isPositiveInt(field(v, "number")) &&
    (field(v, "title") === undefined || isTitle(field(v, "title"))) &&
    optionalString(v, "body") &&
    (field(v, "milestone") === undefined || field(v, "milestone") === null || isPositiveInt(field(v, "milestone"))) &&
    (field(v, "title") !== undefined || field(v, "body") !== undefined || field(v, "milestone") !== undefined) &&
    (field(v, "expectedUpdatedAt") === undefined || isTimestamp(field(v, "expectedUpdatedAt"))) &&
    (field(v, "expectedMilestone") === undefined || field(v, "expectedMilestone") === null || isPositiveInt(field(v, "expectedMilestone"))) &&
    isIdempotencyKey(field(v, "idempotencyKey")),
  async execute(input, ctx) {
    const client = await writeClient(ctx);
    if (typeof client === "string") return failed(client);
    const target = { owner: input.owner, repo: input.repo, number: input.number };
    const issuePath = `/repos/${repoPath(input)}/issues/${input.number}`;
    const pending = (current: RawIssue) => {
      const fields: ("title" | "body" | "milestone")[] = [];
      if (input.title !== undefined && current.title !== input.title) fields.push("title");
      if (input.body !== undefined && normalizeBody(current.body) !== normalizeBody(input.body)) fields.push("body");
      if (input.milestone !== undefined && (current.milestone?.number ?? null) !== input.milestone) {
        fields.push("milestone");
      }
      return fields;
    };
    /** A milestone edit the guard holds back: the issue's milestone is no longer the expected one. */
    const guarded = (current: RawIssue): boolean =>
      input.expectedMilestone !== undefined && (current.milestone?.number ?? null) !== input.expectedMilestone;

    // One PATCH: a failure before it, or a PATCH GitHub refused outright, changed nothing (definite).
    let wrote = false;
    const edit = async (): Promise<JobOutput> => {
      const before = await githubRequest<RawIssue>(client, "GET", issuePath);
      let changed = pending(before.data);
      const skipped = changed.includes("milestone") && guarded(before.data) ? ["milestone"] : [];
      if (skipped.length > 0) {
        changed = changed.filter((f) => f !== "milestone");
        if (changed.length === 0) {
          return {
            status: "ok",
            summary: `#${input.number}'s milestone is ${before.data.milestone?.title ?? "none"}, not the expected one: left alone`,
            evidence: [evidence("write", { outcome: "skipped", changed: [], skipped, item: summarizeIssue(before.data) })],
          };
        }
      }
      if (changed.length === 0) {
        return reconciled(`#${input.number} already matches the requested edit`, {
          changed: [],
          item: summarizeIssue(before.data),
        });
      }
      if (
        input.expectedUpdatedAt !== undefined &&
        Date.parse(before.data.updated_at ?? "") !== Date.parse(input.expectedUpdatedAt)
      ) {
        return {
          status: "conflict",
          summary: `#${input.number} changed at ${before.data.updated_at} after the expected ${input.expectedUpdatedAt}; re-read it before editing`,
          evidence: [evidence("write", { outcome: "conflict", item: summarizeIssue(before.data) })],
        };
      }
      const previous: Record<string, unknown> = {};
      const patch: Record<string, unknown> = {};
      for (const f of changed) {
        if (f === "title") previous.title = before.data.title;
        if (f === "body") {
          const body = boundText(before.data.body);
          previous.body = body.text;
          if (body.truncated) Object.assign(previous, { bodyTruncated: true, bodyLength: body.length });
        }
        if (f === "milestone") previous.milestone = before.data.milestone?.number ?? null;
        patch[f] = input[f];
      }
      try {
        const res = await githubRequest<RawIssue>(client, "PATCH", issuePath, patch);
        wrote = true;
        return updated(`updated ${changed.join(", ")} of #${input.number}`, {
          changed,
          ...(skipped.length > 0 ? { skipped } : {}),
          previous,
          item: summarizeIssue(res.data),
          rateLimit: res.rateLimit,
        });
      } catch (err) {
        // Only GitHub's own refusal (a 4xx, a rate limit) says nothing was edited; anything else may have applied.
        if (!refusedByGitHub(err)) wrote = true;
        if (!isAmbiguous(err)) throw err;
        const after = await githubRequest<RawIssue>(client, "GET", issuePath).catch(() => undefined);
        if (after && pending(after.data).filter((f) => !skipped.includes(f)).length === 0) {
          return updated(`edit outcome confirmed by re-read of #${input.number}`, {
            changed,
            previous,
            item: summarizeIssue(after.data),
          });
        }
        return ambiguous(`edit outcome unknown: ${errorText(err)}; retry re-reads #${input.number} before editing`);
      }
    };

    return runWrite("update-issue", target, input.idempotencyKey, async () => {
      let out: JobOutput;
      try {
        out = await edit();
      } catch (err) {
        out = failure("update-issue", err);
      }
      return wrote ? out : definite(out);
    });
  },
});

export const listIssueTimeline = defineExecutor<ListCommentsInput, JobOutput>({
  id: "graphloom.github/list-issue-timeline",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(["number"], { number: NUMBER, ...PAGE_PROPERTIES }, { number: 1 }),
  inputSchema: (v): v is ListCommentsInput =>
    isRepoInput(v) && isPositiveInt(field(v, "number")) && isPageInput(v),
  async execute(input, ctx) {
    const query = {
      owner: input.owner,
      repo: input.repo,
      number: input.number,
      perPage: input.perPage ?? 30,
    };
    return runRead(ctx, "list-issue-timeline", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      const pages = await fetchPages<RawTimelineEvent>(
        client,
        `/repos/${repoPath(input)}/issues/${input.number}/timeline`,
        params,
        input,
      );
      // Only the events that say whether a pull request exists or the issue was closed; the rest of the timeline is not read.
      const items = pages.items.flatMap((e) => {
        const item = summarizeTimelineEvent(e);
        return item === undefined ? [] : [item];
      });
      const excludedEvents = pages.items.length - items.length;
      return {
        summary: `listed ${items.length} cross-reference and closed events on #${input.number}; ${
          pages.page.complete ? "complete" : `more after cursor ${pages.page.nextCursor}`
        }`,
        github: { items, page: { ...pages.page, excludedEvents }, rateLimit: pages.rateLimit },
      };
    });
  },
});

// GitHub's own closing references of an issue (the pull requests a closing keyword or a manual Development link
// connects to it) exist only in GraphQL: `Issue.closedByPullRequestsReferences`.
const CLOSING_PULLS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      closedByPullRequestsReferences(first: $first, after: $after, includeClosedPrs: true) {
        pageInfo { hasNextPage endCursor }
        nodes { number state merged url headRefName repository { nameWithOwner } }
      }
    }
  }
}`;

interface RawClosingPull {
  number?: number;
  state?: string;
  merged?: boolean;
  url?: string;
  headRefName?: string | null;
  repository?: { nameWithOwner?: string } | null;
}

interface RawClosingPullsPage {
  repository: {
    issue: { closedByPullRequestsReferences: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (RawClosingPull | null)[] } } | null;
  } | null;
}

/**
 * The pull requests GitHub records as closing an issue (`closedByPullRequestsReferences`, closed ones included):
 * those whose closing keywords name it and those linked to it by hand in the issue's Development section. A plain
 * mention is not among them. Each names its number, repository, state (`open`, `closed` or `merged`) and head branch.
 */
export const listIssueClosingPulls = defineExecutor<ListCommentsInput, JobOutput>({
  id: "graphloom.github/list-issue-closing-pulls",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(["number"], { number: NUMBER, perPage: PAGE_PROPERTIES.perPage, maxPages: PAGE_PROPERTIES.maxPages }, { number: 1 }),
  inputSchema: (v): v is ListCommentsInput =>
    isRepoInput(v) && isPositiveInt(field(v, "number")) && field(v, "cursor") === undefined && isPageInput(v),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, number: input.number, perPage: input.perPage ?? 50 };
    return runRead(ctx, "list-issue-closing-pulls", query, async (client) => {
      const maxPages = input.maxPages ?? 1;
      const items: Array<{ number: number; repository: string | null; url: string | null; state: "open" | "closed" | "merged"; headRef: string | null }> = [];
      let cursor: string | null = null;
      let pagesFetched = 0;
      let rateLimit: RateLimitSnapshot = {};
      let more = true;
      while (more && pagesFetched < maxPages) {
        const res: { data: RawClosingPullsPage; rateLimit: RateLimitSnapshot } = await githubGraphql<RawClosingPullsPage>(client, CLOSING_PULLS_QUERY, {
          owner: input.owner,
          name: input.repo,
          number: input.number,
          first: query.perPage,
          after: cursor,
        });
        rateLimit = res.rateLimit;
        const refs = res.data.repository?.issue?.closedByPullRequestsReferences;
        if (refs === undefined) throw new GitHubHttpError(`GitHub GraphQL returned 404: no issue #${input.number} in ${input.owner}/${input.repo}`, 404);
        for (const pull of refs.nodes) {
          if (pull === null || typeof pull.number !== "number") continue;
          const state = pull.merged === true || pull.state === "MERGED" ? "merged" : pull.state === "CLOSED" ? "closed" : "open";
          items.push({ number: pull.number, repository: pull.repository?.nameWithOwner ?? null, url: pull.url ?? null, state, headRef: pull.headRefName ?? null });
        }
        pagesFetched += 1;
        more = refs.pageInfo.hasNextPage;
        cursor = refs.pageInfo.endCursor;
      }
      const page = { pagesFetched, perPage: query.perPage, complete: !more, nextCursor: more ? cursor : null };
      return {
        summary: `listed ${items.length} pull requests that close #${input.number}; ${page.complete ? "complete" : `more after cursor ${page.nextCursor}`}`,
        github: { items, page, rateLimit },
      };
    });
  },
});

// Issue dependencies ("blocked by") and sub-issues exist only in GraphQL (`Issue.blockedBy`, `Issue.subIssues`).
/** Issues one `list-issue-relations` read covers: one GraphQL query of that many aliased `issue` fields. */
export const MAX_RELATION_ISSUES = 100;
/** Blockers listed per issue; `blockedBy.total` counts them all, so a caller knows when the list is cut. */
export const MAX_BLOCKERS_LISTED = 20;
const RELATION_FIELDS = `number state createdAt
      milestone { number title dueOn }
      blockedBy(first: ${MAX_BLOCKERS_LISTED}) { totalCount nodes { number state repository { nameWithOwner } } }
      subIssues(first: 1) { totalCount }`;

/** The query for `count` issues: variables `$n0`..`$n<count-1>`, each the number of the issue aliased `i<k>`. */
function relationsQuery(count: number): string {
  const variables = Array.from({ length: count }, (_, i) => `$n${i}: Int!`).join(", ");
  const fields = Array.from({ length: count }, (_, i) => `    i${i}: issue(number: $n${i}) { ${RELATION_FIELDS} }`).join("\n");
  return `query($owner: String!, $name: String!, ${variables}) {\n  repository(owner: $owner, name: $name) {\n${fields}\n  }\n}`;
}

interface RelationsInput extends RepoInput {
  numbers: number[];
}

interface RawRelationIssue {
  number?: number;
  state?: string;
  createdAt?: string | null;
  milestone?: { number?: number; title?: string; dueOn?: string | null } | null;
  blockedBy?: { totalCount?: number; nodes?: ({ number?: number; state?: string; repository?: { nameWithOwner?: string } | null } | null)[] } | null;
  subIssues?: { totalCount?: number } | null;
}

/**
 * The relations of up to {@link MAX_RELATION_ISSUES} issues of one repository in one GraphQL query: each issue's state,
 * creation time and milestone (with its due date), the issues it is blocked by (`blockedBy`: their total, and the first
 * {@link MAX_BLOCKERS_LISTED} with number, repository and state) and how many sub-issues it has. Items come in the order
 * of `numbers`. An issue that does not exist fails the read (GitHub answers the whole query with an error), so a caller
 * never decides on a partial answer.
 */
export const listIssueRelations = defineExecutor<RelationsInput, JobOutput>({
  id: "graphloom.github/list-issue-relations",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(["numbers"], { numbers: { type: "array", minItems: 1, maxItems: MAX_RELATION_ISSUES, uniqueItems: true, items: NUMBER } }, { numbers: [1, 2] }),
  inputSchema: (v): v is RelationsInput => {
    if (!isRepoInput(v)) return false;
    const numbers = field(v, "numbers");
    return Array.isArray(numbers) && numbers.length > 0 && numbers.length <= MAX_RELATION_ISSUES && numbers.every(isPositiveInt) && new Set(numbers).size === numbers.length;
  },
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, numbers: [...input.numbers] };
    return runRead(ctx, "list-issue-relations", query, async (client) => {
      const variables: Record<string, unknown> = { owner: input.owner, name: input.repo };
      input.numbers.forEach((n, i) => { variables[`n${i}`] = n; });
      const res = await githubGraphql<{ repository: Record<string, RawRelationIssue | null> | null }>(client, relationsQuery(input.numbers.length), variables);
      const repository = res.data.repository;
      if (repository === null || repository === undefined) throw new GitHubHttpError(`GitHub GraphQL returned 404: no repository ${input.owner}/${input.repo}`, 404);
      const items = input.numbers.map((n, i) => {
        const issue = repository[`i${i}`];
        if (issue === null || issue === undefined) throw new GitHubHttpError(`GitHub GraphQL returned 404: no issue #${n} in ${input.owner}/${input.repo}`, 404);
        const blockers = (issue.blockedBy?.nodes ?? []).flatMap((b) => (b === null || typeof b.number !== "number" ? [] : [{ number: b.number, repository: b.repository?.nameWithOwner ?? null, state: b.state === "CLOSED" ? "closed" : "open" }]));
        const milestone = issue.milestone !== null && issue.milestone !== undefined && typeof issue.milestone.number === "number" ? { number: issue.milestone.number, title: issue.milestone.title ?? "", dueOn: issue.milestone.dueOn ?? null } : null;
        return {
          number: typeof issue.number === "number" ? issue.number : n,
          state: issue.state === "CLOSED" ? "closed" : "open",
          createdAt: issue.createdAt ?? null,
          milestone,
          blockedBy: { total: issue.blockedBy?.totalCount ?? blockers.length, items: blockers },
          subIssues: { total: issue.subIssues?.totalCount ?? 0 },
        };
      });
      return { summary: `read the relations of ${items.length} issues`, github: { items, rateLimit: res.rateLimit } };
    });
  },
});

/** Open issues sampled per milestone by `list-milestone-open-issues` (oldest first); `openIssues.total` counts them all. */
export const MAX_MILESTONE_SAMPLE = 10;
const MILESTONE_OPEN_ISSUES_QUERY = `query($owner: String!, $name: String!, $first: Int!, $after: String, $states: [MilestoneState!], $sample: Int!) {
  repository(owner: $owner, name: $name) {
    milestones(first: $first, after: $after, states: $states, orderBy: { field: NUMBER, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title state dueOn
        issues(states: [OPEN], first: $sample, orderBy: { field: CREATED_AT, direction: ASC }) { totalCount nodes { number } }
      }
    }
  }
}`;

interface MilestoneOpenIssuesInput extends RepoInput {
  state?: "open" | "closed" | "all";
  sample?: number;
  perPage?: number;
  maxPages?: number;
}

interface RawMilestoneOpenIssues {
  repository: {
    milestones: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: ({ number?: number; title?: string; state?: string; dueOn?: string | null; issues?: { totalCount?: number; nodes?: ({ number?: number } | null)[] } | null } | null)[];
    };
  } | null;
}

/**
 * A repository's milestones (`state`: open, closed or, the default, all) with their due dates and their open issues: how
 * many (`openIssues.total`, issues only; pull requests are not counted) and the numbers of the oldest `sample` of them.
 * GraphQL's milestone issue list, unlike REST's `open_issues`, holds no pull requests.
 */
export const listMilestoneOpenIssues = defineExecutor<MilestoneOpenIssuesInput, JobOutput>({
  id: "graphloom.github/list-milestone-open-issues",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape([], { state: STATE, sample: { type: "integer", minimum: 1, maximum: MAX_MILESTONE_SAMPLE }, perPage: PAGE_PROPERTIES.perPage, maxPages: PAGE_PROPERTIES.maxPages }, { state: "all", sample: 5 }),
  inputSchema: (v): v is MilestoneOpenIssuesInput => {
    if (!isRepoInput(v) || !optionalEnum(v, "state", ["open", "closed", "all"]) || field(v, "cursor") !== undefined || !isPageInput(v)) return false;
    const sample = field(v, "sample");
    return sample === undefined || (isPositiveInt(sample) && sample <= MAX_MILESTONE_SAMPLE);
  },
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, state: input.state ?? "all", sample: input.sample ?? 5, perPage: input.perPage ?? 100 };
    return runRead(ctx, "list-milestone-open-issues", query, async (client) => {
      const maxPages = input.maxPages ?? 1;
      const states = query.state === "all" ? ["OPEN", "CLOSED"] : [query.state.toUpperCase()];
      const items: Array<{ number: number; title: string; state: "open" | "closed"; dueOn: string | null; openIssues: { total: number; sample: number[] } }> = [];
      let cursor: string | null = null;
      let pagesFetched = 0;
      let rateLimit: RateLimitSnapshot = {};
      let more = true;
      while (more && pagesFetched < maxPages) {
        const res: { data: RawMilestoneOpenIssues; rateLimit: RateLimitSnapshot } = await githubGraphql<RawMilestoneOpenIssues>(client, MILESTONE_OPEN_ISSUES_QUERY, {
          owner: input.owner,
          name: input.repo,
          first: query.perPage,
          after: cursor,
          states,
          sample: query.sample,
        });
        rateLimit = res.rateLimit;
        const milestones = res.data.repository?.milestones;
        if (milestones === undefined) throw new GitHubHttpError(`GitHub GraphQL returned 404: no repository ${input.owner}/${input.repo}`, 404);
        for (const m of milestones.nodes) {
          if (m === null || typeof m.number !== "number") continue;
          const open = (m.issues?.nodes ?? []).flatMap((i) => (i === null || typeof i.number !== "number" ? [] : [i.number]));
          items.push({ number: m.number, title: m.title ?? "", state: m.state === "CLOSED" ? "closed" : "open", dueOn: m.dueOn ?? null, openIssues: { total: m.issues?.totalCount ?? open.length, sample: open } });
        }
        pagesFetched += 1;
        more = milestones.pageInfo.hasNextPage;
        cursor = milestones.pageInfo.endCursor;
      }
      const page = { pagesFetched, perPage: query.perPage, complete: !more, nextCursor: more ? cursor : null };
      return {
        summary: `listed ${items.length} ${query.state} milestones with their open issues; ${page.complete ? "complete" : `more after cursor ${page.nextCursor}`}`,
        github: { items, page, rateLimit },
      };
    });
  },
});

export const listLabels = defineExecutor<RepoInput & PageInput, JobOutput>({
  id: "graphloom.github/list-labels",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape([], { ...PAGE_PROPERTIES }, {}),
  inputSchema: (v): v is RepoInput & PageInput => isRepoInput(v) && isPageInput(v),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, perPage: input.perPage ?? 100 };
    return runRead(ctx, "list-labels", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      const pages = await fetchPages<RawLabel>(client, `/repos/${repoPath(input)}/labels`, params, {
        ...input,
        perPage: query.perPage,
      });
      const items = pages.items.map((l) => ({ name: l.name, color: l.color ?? null, description: l.description ?? null }));
      return {
        summary: `listed ${items.length} labels; ${
          pages.page.complete ? "complete" : `more after cursor ${pages.page.nextCursor}`
        }`,
        github: { items, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

export const listMilestones = defineExecutor<ListMilestonesInput, JobOutput>({
  id: "graphloom.github/list-milestones",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape([], { state: STATE, ...PAGE_PROPERTIES }, { state: "open" }),
  inputSchema: (v): v is ListMilestonesInput =>
    isRepoInput(v) && optionalEnum(v, "state", ["open", "closed", "all"]) && isPageInput(v),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, state: input.state ?? "open", perPage: input.perPage ?? 30 };
    return runRead(ctx, "list-milestones", query, async (client) => {
      const params = new URLSearchParams({ state: query.state, per_page: String(query.perPage) });
      const pages = await fetchPages<RawMilestone>(client, `/repos/${repoPath(input)}/milestones`, params, input);
      const items = pages.items.map((m) => ({
        number: m.number,
        title: m.title,
        state: m.state ?? null,
        dueOn: m.due_on ?? null,
        openIssues: m.open_issues ?? 0,
        closedIssues: m.closed_issues ?? 0,
        url: m.html_url ?? null,
      }));
      return {
        summary: `listed ${items.length} ${query.state} milestones; ${
          pages.page.complete ? "complete" : `more after cursor ${pages.page.nextCursor}`
        }`,
        github: { items, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

// ---------------------------------------------------------------------------
// Pull request snapshot reads (docs/design-pr-review-graph.md, `pr-snapshot`).
// Same pagination and `complete` contract as the list reads above. GitHub caps
// some of these lists whatever the page size; when a list reaches its cap the
// result says so (`limitReached`) and is never `complete`.

/** GitHub serves at most this many files of a pull request, however many pages are asked for. */
const PULL_FILES_LIMIT = 3_000;
/** GitHub serves at most this many commits of a pull request. */
const PULL_COMMITS_LIMIT = 250;
const SNAPSHOT_PER_PAGE = 100;

interface PullPageInput extends NumberInput {
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface CheckRunsInput extends RepoInput {
  sha: string;
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface ThreadsInput extends NumberInput {
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface RawPullFile {
  filename: string;
  status?: string;
  previous_filename?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
  sha?: string;
  patch?: string;
}

interface RawCommit {
  sha: string;
  html_url?: string;
  parents?: { sha: string }[];
  author?: { login?: string } | null;
  committer?: { login?: string } | null;
  commit?: {
    message?: string;
    author?: { name?: string; date?: string } | null;
    committer?: { name?: string; date?: string } | null;
  };
}

interface RawReviewFull extends RawReview {
  submitted_at?: string | null;
}

interface RawReviewComment {
  id: number;
  pull_request_review_id?: number | null;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  start_line?: number | null;
  original_start_line?: number | null;
  side?: string | null;
  start_side?: string | null;
  commit_id?: string;
  original_commit_id?: string;
  in_reply_to_id?: number | null;
  body?: string | null;
  html_url?: string;
  created_at?: string;
  user?: { login?: string } | null;
}

interface RawCheckRun {
  id: number;
  name: string;
  status?: string;
  conclusion?: string | null;
  details_url?: string | null;
  html_url?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  app?: { slug?: string } | null;
}

const SNAPSHOT_EXAMPLE = { number: 1, perPage: SNAPSHOT_PER_PAGE, maxPages: MAX_PAGES_PER_CALL };
const pullSnapshotShape = () => readShape(["number"], { number: NUMBER, ...PAGE_PROPERTIES }, SNAPSHOT_EXAMPLE);
const isPullPageInput = (v: unknown): v is PullPageInput => isRepoInput(v) && isPositiveInt(field(v, "number")) && isPageInput(v);


/** Apply a service-side cap to a finished page: a list that reached it cannot be called complete. */
function capped<P extends { startCursor: string; perPage: number; complete: boolean }>(
  page: P,
  count: number,
  limit: number,
): P & { limitReached: boolean } {
  const total = (Number.parseInt(page.startCursor, 10) - 1) * page.perPage + count;
  const limitReached = page.complete && total >= limit;
  return { ...page, complete: page.complete && !limitReached, limitReached };
}

function describeComplete(page: { complete: boolean; nextCursor: string | null; limitReached?: boolean }): string {
  if (page.limitReached === true) return "incomplete: GitHub's list cap was reached";
  return page.complete ? "complete" : `more after cursor ${page.nextCursor}`;
}

export const listPullFiles = defineExecutor<PullPageInput, JobOutput>({
  id: "graphloom.github/list-pull-files",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...pullSnapshotShape(),
  inputSchema: isPullPageInput,
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, number: input.number, perPage: input.perPage ?? SNAPSHOT_PER_PAGE };
    return runRead(ctx, "list-pull-files", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      const pages = await fetchPages<RawPullFile>(client, `/repos/${repoPath(input)}/pulls/${input.number}/files`, params, { ...input, perPage: query.perPage });
      const items = pages.items.map((f) => ({
        path: f.filename,
        status: f.status ?? null,
        previousPath: f.previous_filename ?? null,
        additions: f.additions ?? 0,
        deletions: f.deletions ?? 0,
        sha: f.sha ?? null,
        patch: f.patch ?? null,
        // GitHub drops the patch of a diff it will not render; a binary file or a pure rename has no changed lines to show.
        patchOmitted: f.patch === undefined && (f.additions ?? 0) + (f.deletions ?? 0) > 0,
      }));
      const page = capped(pages.page, items.length, PULL_FILES_LIMIT);
      return {
        summary: `listed ${items.length} files of #${input.number}; ${describeComplete(page)}`,
        github: { items, page, rateLimit: pages.rateLimit },
      };
    });
  },
});

export const listPullCommits = defineExecutor<PullPageInput, JobOutput>({
  id: "graphloom.github/list-pull-commits",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...pullSnapshotShape(),
  inputSchema: isPullPageInput,
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, number: input.number, perPage: input.perPage ?? SNAPSHOT_PER_PAGE };
    return runRead(ctx, "list-pull-commits", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      const pages = await fetchPages<RawCommit>(client, `/repos/${repoPath(input)}/pulls/${input.number}/commits`, params, { ...input, perPage: query.perPage });
      const items = pages.items.map((c) => {
        const message = boundText(c.commit?.message);
        return {
          sha: c.sha,
          parents: (c.parents ?? []).map((p) => p.sha),
          message: message.text,
          messageTruncated: message.truncated,
          messageLength: message.length,
          author: c.author?.login ?? null,
          authorName: c.commit?.author?.name ?? null,
          authoredDate: c.commit?.author?.date ?? null,
          // The account that committed it: who rebased or pushed the commit, or web-flow for one GitHub made.
          committer: c.committer?.login ?? null,
          committedDate: c.commit?.committer?.date ?? null,
          url: c.html_url ?? null,
        };
      });
      const page = capped(pages.page, items.length, PULL_COMMITS_LIMIT);
      return {
        summary: `listed ${items.length} commits of #${input.number}; ${describeComplete(page)}`,
        github: { items, page, rateLimit: pages.rateLimit },
      };
    });
  },
});

export const listPullReviews = defineExecutor<PullPageInput, JobOutput>({
  id: "graphloom.github/list-pull-reviews",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...pullSnapshotShape(),
  inputSchema: isPullPageInput,
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, number: input.number, perPage: input.perPage ?? SNAPSHOT_PER_PAGE };
    return runRead(ctx, "list-pull-reviews", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      const pages = await fetchPages<RawReviewFull>(client, `/repos/${repoPath(input)}/pulls/${input.number}/reviews`, params, { ...input, perPage: query.perPage });
      const items = pages.items.map((r) => {
        const body = boundText(r.body);
        return {
          id: r.id,
          user: r.user?.login ?? null,
          state: r.state ?? null,
          body: body.text,
          bodyTruncated: body.truncated,
          bodyLength: body.length,
          commitId: r.commit_id ?? null,
          authorAssociation: typeof r.author_association === "string" ? r.author_association : null,
          submittedAt: r.submitted_at ?? null,
          url: r.html_url ?? null,
        };
      });
      return {
        summary: `listed ${items.length} reviews of #${input.number}; ${describeComplete(pages.page)}`,
        github: { items, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

export const listPullReviewComments = defineExecutor<PullPageInput, JobOutput>({
  id: "graphloom.github/list-pull-review-comments",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...pullSnapshotShape(),
  inputSchema: isPullPageInput,
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, number: input.number, perPage: input.perPage ?? SNAPSHOT_PER_PAGE };
    return runRead(ctx, "list-pull-review-comments", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      const pages = await fetchPages<RawReviewComment>(client, `/repos/${repoPath(input)}/pulls/${input.number}/comments`, params, { ...input, perPage: query.perPage });
      const items = pages.items.map((c) => {
        const body = boundText(c.body);
        return {
          id: c.id,
          reviewId: c.pull_request_review_id ?? null,
          path: c.path ?? null,
          // `line` is null once the commented line is gone from the head; `originalLine` stays.
          line: c.line ?? null,
          originalLine: c.original_line ?? null,
          side: c.side ?? null,
          startLine: c.start_line ?? null,
          originalStartLine: c.original_start_line ?? null,
          commitId: c.commit_id ?? null,
          originalCommitId: c.original_commit_id ?? null,
          inReplyTo: c.in_reply_to_id ?? null,
          body: body.text,
          bodyTruncated: body.truncated,
          bodyLength: body.length,
          user: c.user?.login ?? null,
          createdAt: c.created_at ?? null,
          url: c.html_url ?? null,
        };
      });
      return {
        summary: `listed ${items.length} review comments of #${input.number}; ${describeComplete(pages.page)}`,
        github: { items, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

export const listCheckRuns = defineExecutor<CheckRunsInput, JobOutput>({
  id: "graphloom.github/list-check-runs",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["sha"],
    { sha: { type: "string", pattern: "^[0-9a-f]{7,64}$", description: "The commit whose check runs are listed." }, ...PAGE_PROPERTIES },
    { sha: "0123456789abcdef0123456789abcdef01234567", perPage: SNAPSHOT_PER_PAGE, maxPages: MAX_PAGES_PER_CALL },
  ),
  inputSchema: (v): v is CheckRunsInput => isRepoInput(v) && isSha(field(v, "sha")) && isPageInput(v),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, sha: input.sha, perPage: input.perPage ?? SNAPSHOT_PER_PAGE };
    return runRead(ctx, "list-check-runs", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      let totalCount: number | null = null;
      const pages = await fetchPages<RawCheckRun, { total_count?: number; check_runs?: RawCheckRun[] }>(
        client,
        `/repos/${repoPath(input)}/commits/${input.sha}/check-runs`,
        params,
        { ...input, perPage: query.perPage },
        (data) => {
          totalCount = data.total_count ?? totalCount;
          return data.check_runs ?? [];
        },
      );
      const items = pages.items.map((c) => ({
        id: c.id,
        name: c.name,
        status: c.status ?? null,
        conclusion: c.conclusion ?? null,
        detailsUrl: c.details_url ?? null,
        url: c.html_url ?? null,
        startedAt: c.started_at ?? null,
        completedAt: c.completed_at ?? null,
        app: c.app?.slug ?? null,
      }));
      return {
        summary: `listed ${items.length} check runs of ${input.sha.slice(0, 12)}; ${describeComplete(pages.page)}`,
        github: { items, totalCount, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

interface RawCheckSuite {
  id: number;
  status?: string | null;
  conclusion?: string | null;
  head_sha?: string;
  app?: { slug?: string } | null;
  latest_check_runs_count?: number | null;
}

/**
 * The check suites of a commit (`GET /repos/{o}/{r}/commits/{sha}/check-suites`): one per app that checks it, with its
 * status and conclusion. A suite whose conclusion is `action_required` holds workflow runs waiting for a maintainer to
 * approve them (a first-time contributor's), which have no check runs yet, so `list-check-runs` cannot show them. `checkRuns` is how many
 * the suite has: an installed app that never reports leaves its suite queued with none.
 */
export const listCheckSuites = defineExecutor<CheckRunsInput, JobOutput>({
  id: "graphloom.github/list-check-suites",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["sha"],
    { sha: { type: "string", pattern: "^[0-9a-f]{7,64}$", description: "The commit whose check suites are listed." }, ...PAGE_PROPERTIES },
    { sha: "0123456789abcdef0123456789abcdef01234567", perPage: SNAPSHOT_PER_PAGE },
  ),
  inputSchema: (v): v is CheckRunsInput => isRepoInput(v) && isSha(field(v, "sha")) && isPageInput(v),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, sha: input.sha, perPage: input.perPage ?? SNAPSHOT_PER_PAGE };
    return runRead(ctx, "list-check-suites", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      let totalCount: number | null = null;
      const pages = await fetchPages<RawCheckSuite, { total_count?: number; check_suites?: RawCheckSuite[] }>(
        client,
        `/repos/${repoPath(input)}/commits/${input.sha}/check-suites`,
        params,
        { ...input, perPage: query.perPage },
        (data) => {
          totalCount = data.total_count ?? totalCount;
          return data.check_suites ?? [];
        },
      );
      const items = pages.items.map((c) => ({
        id: c.id,
        status: c.status ?? null,
        conclusion: c.conclusion ?? null,
        headSha: c.head_sha ?? null,
        app: c.app?.slug ?? null,
        checkRuns: typeof c.latest_check_runs_count === "number" ? c.latest_check_runs_count : null,
      }));
      return {
        summary: `listed ${items.length} check suites of ${input.sha.slice(0, 12)}; ${describeComplete(pages.page)}`,
        github: { items, totalCount, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

interface RawCombinedStatus {
  state?: string;
  total_count?: number;
  statuses?: { context?: string; state?: string; updated_at?: string }[];
}

/**
 * The commit statuses of a commit (`GET /repos/{o}/{r}/commits/{sha}/status`): the combined state GitHub computes
 * (`success`, `failure`, `error` or `pending`; `pending` with no statuses at all means none was ever posted) and each
 * context's latest state. Checks posted as check runs are in the check suites, not here (docs/design-pr-maintain.md §15).
 */
export const listCommitStatuses = defineExecutor<CheckRunsInput, JobOutput>({
  id: "graphloom.github/list-commit-statuses",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["sha"],
    { sha: { type: "string", pattern: "^[0-9a-f]{7,64}$", description: "The commit whose combined status is read." } },
    { sha: "0123456789abcdef0123456789abcdef01234567" },
  ),
  inputSchema: (v): v is CheckRunsInput => isRepoInput(v) && isSha(field(v, "sha")),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, sha: input.sha };
    return runRead(ctx, "list-commit-statuses", query, async (client) => {
      const res = await githubRequest<RawCombinedStatus>(client, "GET", `/repos/${repoPath(input)}/commits/${input.sha}/status?per_page=100`);
      const items = (res.data.statuses ?? []).map((c) => ({ context: c.context ?? null, state: c.state ?? null }));
      const total = res.data.total_count ?? items.length;
      return {
        summary: `read the combined status of ${input.sha.slice(0, 12)}: ${res.data.state ?? "unknown"} (${total} context${total === 1 ? "" : "s"})`,
        github: { state: res.data.state ?? null, totalCount: total, items, complete: items.length >= total, rateLimit: res.rateLimit },
      };
    });
  },
});

/** The longest `list-workflow-runs` may wait for a head's first run, and the bounds of the pause between its reads. */
export const MAX_RUNS_WAIT_MS = 120_000;
const MAX_RUNS_POLL_MS = 30_000;
const DEFAULT_RUNS_POLL_MS = 5_000;
/** The pause before the one read more after a waited-for run showed. */
const SETTLE_MS = 3_000;

interface WorkflowRunsInput extends RepoInput {
  /** The head commit whose runs are listed; the one filter `waitMs` needs. */
  headSha?: string;
  /** Only runs created at or after this time (ISO 8601, UTC). */
  createdFrom?: string;
  /** Only runs created before this time (exclusive). GitHub's own filter is inclusive here; the read drops the boundary. */
  createdBefore?: string;
  /** `queued`, `in_progress`, `completed` or any other value GitHub's `status` filter takes. */
  status?: string;
  /** Only runs that ended with this conclusion (`failure`, `timed_out`, `startup_failure`, ...); GitHub filters it through `status`, so it is compared again here. */
  conclusion?: string;
  event?: string;
  branch?: string;
  /** One workflow: its id, its file name or its `.github/workflows/<file>` path. */
  workflow?: string;
  /** Wait up to this long (at most 120 s, and three quarters of the job's timeout) for the head's first run to appear. */
  waitMs?: number;
  /** The pause between two reads while waiting (default 5 s). */
  pollMs?: number;
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface RawWorkflowRun {
  id: number;
  name?: string | null;
  event?: string;
  status?: string | null;
  conclusion?: string | null;
  path?: string;
  head_sha?: string;
  head_branch?: string | null;
  run_attempt?: number;
  workflow_id?: number;
  html_url?: string;
  head_repository?: { full_name?: string } | null;
  created_at?: string;
  updated_at?: string;
  run_started_at?: string;
  actor?: { login?: string } | null;
  triggering_actor?: { login?: string } | null;
  pull_requests?: { number?: number }[] | null;
  check_suite_id?: number;
  referenced_workflows?: { path?: string; sha?: string; ref?: string }[] | null;
}

/**
 * The commits a run's reusable workflows come from, each once: GitHub names every one with its `sha` and, when it has one, the `ref` it
 * was found by. For a `pull_request` run's own repository that is the test merge (`refs/pull/<n>/merge`) the whole run uses.
 */
function referencedCommits(r: RawWorkflowRun): { repository: string; sha: string; ref: string | null }[] {
  const seen = new Map<string, { repository: string; sha: string; ref: string | null }>();
  for (const w of r.referenced_workflows ?? []) {
    const repository = /^([^/@]+\/[^/@]+)\//.exec(w.path ?? "")?.[1];
    if (repository === undefined || typeof w.sha !== "string") continue;
    const ref = typeof w.ref === "string" && w.ref !== "" ? w.ref : null;
    seen.set(`${repository}@${w.sha}@${ref ?? ""}`, { repository, sha: w.sha, ref });
  }
  return [...seen.values()];
}

const workflowRunItem = (r: RawWorkflowRun) => ({
  id: r.id,
  name: r.name ?? null,
  event: r.event ?? null,
  status: r.status ?? null,
  conclusion: r.conclusion ?? null,
  path: r.path ?? null,
  headSha: r.head_sha ?? null,
  headBranch: r.head_branch ?? null,
  runAttempt: r.run_attempt ?? null,
  workflowId: r.workflow_id ?? null,
  headRepository: r.head_repository?.full_name ?? null,
  createdAt: r.created_at ?? null,
  updatedAt: r.updated_at ?? null,
  runStartedAt: r.run_started_at ?? null,
  actor: r.actor?.login ?? null,
  pullNumbers: (r.pull_requests ?? []).flatMap((p) => (typeof p.number === "number" ? [p.number] : [])).slice(0, 10),
  checkSuiteId: r.check_suite_id ?? null,
  ...((r.referenced_workflows ?? []).length > 0 ? { referencedCommits: referencedCommits(r) } : {}),
  url: r.html_url ?? null,
});

/** Whether a workflow run waits for a maintainer's approval: GitHub reports it `completed` with conclusion `action_required`. */
const awaitsApproval = (r: { status?: string | null; conclusion?: string | null }): boolean =>
  r.conclusion === "action_required" || r.status === "action_required";

const WORKFLOW_FILE = /^(?:\.github\/workflows\/)?[A-Za-z0-9_.-]{1,100}\.ya?ml$/;
const WORKFLOW_ID = /^[1-9][0-9]{0,15}$/;
const RUN_WORD = /^[a-z_]{1,40}$/;
const HEAD_SHA = /^[0-9a-f]{40}$/;

/** The path segment of one workflow: its id, or its file name (GitHub takes the name, not the directory). */
const workflowSegment = (workflow: string): string => encodeURIComponent(workflow.replace(/^\.github\/workflows\//, ""));

function workflowRunsProblem(v: unknown): string | undefined {
  if (!isRepoInput(v)) return "owner and repo are required";
  const f = (k: string): unknown => field(v, k);
  const word = (k: string): boolean => f(k) === undefined || (typeof f(k) === "string" && RUN_WORD.test(f(k) as string));
  const stamp = (k: string): boolean => f(k) === undefined || (typeof f(k) === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(f(k) as string) && isTimestamp(f(k)));
  if (f("headSha") !== undefined && !(typeof f("headSha") === "string" && HEAD_SHA.test(f("headSha") as string))) return "headSha must be a 40-character lower-case hex commit";
  if (!stamp("createdFrom") || !stamp("createdBefore")) return "createdFrom and createdBefore must be UTC ISO 8601 times such as 2026-12-28T14:00:00Z";
  if (f("createdFrom") !== undefined && f("createdBefore") !== undefined && Date.parse(f("createdFrom") as string) >= Date.parse(f("createdBefore") as string)) return "createdFrom must be before createdBefore";
  if (!word("status") || !word("conclusion") || !word("event")) return "status, conclusion and event are lower-case words such as completed, failure, schedule";
  if (f("status") !== undefined && f("conclusion") !== undefined && f("status") !== "completed") return "conclusion is a completed run's: give it alone or with status completed";
  if (f("branch") !== undefined && !(typeof f("branch") === "string" && REF.test(f("branch") as string))) return "branch must be a branch name";
  if (f("workflow") !== undefined && !(typeof f("workflow") === "string" && (WORKFLOW_FILE.test(f("workflow") as string) || WORKFLOW_ID.test(f("workflow") as string)))) return "workflow must be a workflow id or a .yml/.yaml file name or path";
  if (f("headSha") === undefined && f("createdFrom") === undefined && f("createdBefore") === undefined) return "give headSha or a created window: an unbounded listing of a repository's runs is refused";
  if (f("waitMs") !== undefined && f("headSha") === undefined) return "waitMs waits for a head's first run, so it needs headSha";
  if (!isPageInput(v) || !isWaitInput(v)) return "perPage, maxPages, cursor, waitMs or pollMs is out of range";
  return undefined;
}

const WORKFLOW_RUNS_SCHEMA = {
  type: "object",
  required: ["owner", "repo"],
  properties: {
    ...REPO_PROPERTIES,
    headSha: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The head commit whose workflow runs are listed." },
    createdFrom: { type: "string", description: "Only runs created at or after this UTC time (2026-12-28T14:00:00Z)." },
    createdBefore: { type: "string", description: "Only runs created before this UTC time." },
    status: { type: "string", pattern: "^[a-z_]{1,40}$", description: "completed, in_progress, queued, ... (GitHub's status filter)." },
    conclusion: { type: "string", pattern: "^[a-z_]{1,40}$", description: "Only runs that concluded so (failure, timed_out, startup_failure, ...); implies completed." },
    event: { type: "string", pattern: "^[a-z_]{1,40}$", description: "push, pull_request, schedule, workflow_dispatch, ..." },
    branch: { type: "string", description: "The run's head branch." },
    workflow: { type: "string", description: "One workflow: its id, its file name or its .github/workflows/<file> path." },
    waitMs: { type: "integer", minimum: 1, maximum: MAX_RUNS_WAIT_MS, description: "When the head has no run yet (GitHub creates them a little after a push), read again until one appears or this long has passed (clamped to three quarters of the job's timeout); a head with none then answers an empty, complete list." },
    pollMs: { type: "integer", minimum: 1, maximum: MAX_RUNS_POLL_MS, description: "The pause between two reads while waiting (default 5000)." },
    ...PAGE_PROPERTIES,
  },
};

/**
 * The workflow runs of one head commit or of one created window (`GET /repos/{o}/{r}/actions/runs`, or one workflow's
 * `.../actions/workflows/{w}/runs`), each with its event, status, conclusion (`action_required`: waiting for a maintainer's
 * approval), workflow file path, head commit, attempt and times, its check suite and, when it uses reusable workflows, the commits
 * they come from (`referencedCommits`, 0.22.0). 0.17.0 filters by `createdFrom` and `createdBefore`
 * (GitHub's `created` is inclusive of both ends; the read drops a run created exactly at `createdBefore`), `status`,
 * `conclusion`, `event`, `branch` and `workflow`, so a scan reads one window of failures (docs/design-ci-failure-graph.md §5.3).
 * Paged; the page says whether the list is complete, so a caller that must see every run can refuse a partial one.
 */
export const listWorkflowRuns = defineExecutor<WorkflowRunsInput, JobOutput>({
  id: "graphloom.github/list-workflow-runs",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  inputShape: {
    schema: WORKFLOW_RUNS_SCHEMA,
    example: { ...EXAMPLE_REPO, createdFrom: "2026-12-28T14:00:00Z", createdBefore: "2026-12-28T15:00:00Z", conclusion: "failure", perPage: SNAPSHOT_PER_PAGE, maxPages: MAX_PAGES_PER_CALL },
  },
  inputProblem: (v) => jsonSchemaProblem(WORKFLOW_RUNS_SCHEMA, v) ?? workflowRunsProblem(v),
  inputSchema: (v): v is WorkflowRunsInput => workflowRunsProblem(v) === undefined,
  async execute(input, ctx) {
    const query = {
      owner: input.owner,
      repo: input.repo,
      perPage: input.perPage ?? SNAPSHOT_PER_PAGE,
      ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
      ...(input.createdFrom !== undefined ? { createdFrom: input.createdFrom } : {}),
      ...(input.createdBefore !== undefined ? { createdBefore: input.createdBefore } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.conclusion !== undefined ? { conclusion: input.conclusion } : {}),
      ...(input.event !== undefined ? { event: input.event } : {}),
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
      ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
    };
    return runRead(ctx, "list-workflow-runs", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      if (input.headSha !== undefined) params.set("head_sha", input.headSha);
      if (input.createdFrom !== undefined && input.createdBefore !== undefined) params.set("created", `${input.createdFrom}..${input.createdBefore}`);
      else if (input.createdFrom !== undefined) params.set("created", `>=${input.createdFrom}`);
      else if (input.createdBefore !== undefined) params.set("created", `<${input.createdBefore}`);
      const statusFilter = input.conclusion ?? input.status;
      if (statusFilter !== undefined) params.set("status", statusFilter);
      if (input.event !== undefined) params.set("event", input.event);
      if (input.branch !== undefined) params.set("branch", input.branch);
      const listPath = input.workflow !== undefined ? `/repos/${repoPath(input)}/actions/workflows/${workflowSegment(input.workflow)}/runs` : `/repos/${repoPath(input)}/actions/runs`;
      const list = async () => {
        let totalCount: number | null = null;
        const pages = await fetchPages<RawWorkflowRun, { total_count?: number; workflow_runs?: RawWorkflowRun[] }>(
          client,
          listPath,
          params,
          { ...input, perPage: query.perPage },
          (data) => {
            totalCount = data.total_count ?? totalCount;
            return data.workflow_runs ?? [];
          },
        );
        return { pages, totalCount };
      };
      const started = Date.now();
      let read = await list();
      let reads = 1;
      // Wait for the head's first run: one read more after it shows, so runs GitHub creates one by one are mostly all there.
      const pollMs = input.pollMs ?? DEFAULT_RUNS_POLL_MS;
      const hardDeadline = ctx.timeoutMs !== undefined ? started + Math.floor((ctx.timeoutMs * 7) / 8) - 500 : Number.POSITIVE_INFINITY;
      const deadline = started + Math.min(input.waitMs ?? 0, ctx.timeoutMs !== undefined ? Math.floor((ctx.timeoutMs * 3) / 4) : MAX_RUNS_WAIT_MS);
      if (input.waitMs !== undefined) {
        while (read.pages.items.length === 0 && Date.now() < deadline && ctx.signal?.aborted !== true) {
          await pause(Math.min(pollMs, Math.max(0, deadline - Date.now())), ctx.signal);
          read = await list();
          reads += 1;
        }
        // The settling read is a bonus: only with time left inside the job's timeout, and a failure of it keeps the runs found.
        const settle = Math.min(pollMs, SETTLE_MS);
        if (reads > 1 && read.pages.items.length > 0 && ctx.signal?.aborted !== true && Date.now() + settle < hardDeadline) {
          await pause(settle, ctx.signal);
          try {
            read = await list();
            reads += 1;
          } catch {
            // keep the read that found the runs
          }
        }
      }
      const { pages, totalCount } = read;
      // GitHub's `created` range includes its end, and `status` is the one filter for a conclusion: both are checked again here.
      const before = input.createdBefore !== undefined ? Date.parse(input.createdBefore) : undefined;
      const kept = pages.items.filter(
        (r) => (before === undefined || r.created_at === undefined || Date.parse(r.created_at) < before) && (input.conclusion === undefined || r.conclusion === input.conclusion),
      );
      const items = kept.map(workflowRunItem);
      const waiting = items.filter(awaitsApproval).length;
      return {
        summary: `listed ${items.length} workflow runs${input.headSha !== undefined ? ` of ${input.headSha.slice(0, 12)}` : ""}, ${waiting} awaiting approval; ${describeComplete(pages.page)}${input.waitMs !== undefined ? ` (${reads} read${reads === 1 ? "" : "s"}, waiting up to ${Math.round(input.waitMs / 1000)} s for the first run)` : ""}`,
        github: { items, totalCount, ...(kept.length !== pages.items.length ? { filteredOut: pages.items.length - kept.length } : {}), page: pages.page, rateLimit: pages.rateLimit, ...(input.waitMs !== undefined ? { waited: { reads, appeared: items.length > 0 } } : {}) },
      };
    });
  },
});

interface JobsInput extends RepoInput {
  runId: number;
  /** One attempt of the run; the run's latest attempts' jobs when absent. */
  attempt?: number;
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface RawJob {
  id: number;
  run_id?: number;
  run_attempt?: number;
  name?: string;
  status?: string | null;
  conclusion?: string | null;
  head_sha?: string;
  started_at?: string | null;
  completed_at?: string | null;
  runner_name?: string | null;
  html_url?: string | null;
  steps?: { name?: string; number?: number; status?: string | null; conclusion?: string | null; started_at?: string | null; completed_at?: string | null }[];
}

/** The most steps one job reports; a job that has more says `stepsTruncated`. */
const MAX_STEPS_PER_JOB = 100;

const jobItem = (j: RawJob) => {
  const steps = j.steps ?? [];
  return {
    id: j.id,
    runId: j.run_id ?? null,
    runAttempt: j.run_attempt ?? null,
    name: j.name ?? null,
    status: j.status ?? null,
    conclusion: j.conclusion ?? null,
    headSha: j.head_sha ?? null,
    startedAt: j.started_at ?? null,
    completedAt: j.completed_at ?? null,
    runnerName: j.runner_name ?? null,
    url: j.html_url ?? null,
    steps: steps.slice(0, MAX_STEPS_PER_JOB).map((st) => ({
      number: st.number ?? null,
      name: st.name ?? null,
      status: st.status ?? null,
      conclusion: st.conclusion ?? null,
      startedAt: st.started_at ?? null,
      completedAt: st.completed_at ?? null,
    })),
    stepsTruncated: steps.length > MAX_STEPS_PER_JOB,
  };
};

/**
 * The jobs of a workflow run (`GET /repos/{o}/{r}/actions/runs/{id}/jobs`, or `.../attempts/{n}/jobs` for one attempt), each
 * with its conclusion, start and completion time, runner and steps (the failed step is the first with a `failure` conclusion).
 * `completedAt` is what puts a failed job into a scan's window. Paged, with `complete` and GitHub's `totalCount`.
 */
export const listJobs = defineExecutor<JobsInput, JobOutput>({
  id: "graphloom.github/list-jobs",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["runId"],
    {
      runId: { type: "integer", minimum: 1, description: "The workflow run whose jobs are listed." },
      attempt: { type: "integer", minimum: 1, maximum: 1000, description: "One attempt of the run; the latest attempt's jobs when absent." },
      ...PAGE_PROPERTIES,
    },
    { runId: 1234567890, perPage: SNAPSHOT_PER_PAGE, maxPages: MAX_PAGES_PER_CALL },
  ),
  inputSchema: (v): v is JobsInput => isRepoInput(v) && isPositiveInt(field(v, "runId")) && (field(v, "attempt") === undefined || (isPositiveInt(field(v, "attempt")) && (field(v, "attempt") as number) <= 1000)) && isPageInput(v),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, runId: input.runId, perPage: input.perPage ?? SNAPSHOT_PER_PAGE, ...(input.attempt !== undefined ? { attempt: input.attempt } : {}) };
    return runRead(ctx, "list-jobs", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      if (input.attempt === undefined) params.set("filter", "latest");
      let totalCount: number | null = null;
      const pages = await fetchPages<RawJob, { total_count?: number; jobs?: RawJob[] }>(
        client,
        `/repos/${repoPath(input)}/actions/runs/${input.runId}/${input.attempt !== undefined ? `attempts/${input.attempt}/` : ""}jobs`,
        params,
        { ...input, perPage: query.perPage },
        (data) => {
          totalCount = data.total_count ?? totalCount;
          return data.jobs ?? [];
        },
      );
      const items = pages.items.map(jobItem);
      const failed = items.filter((j) => j.conclusion === "failure" || j.conclusion === "timed_out").length;
      return {
        summary: `listed ${items.length} jobs of run ${input.runId}${input.attempt !== undefined ? ` attempt ${input.attempt}` : ""}, ${failed} failed; ${describeComplete(pages.page)}`,
        github: { items, totalCount, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

interface JobLogInput extends RepoInput {
  jobId: number;
  /** The most bytes of log text returned (default 256 KiB, at most 1 MiB). */
  maxBytes?: number;
  /** Windows kept around error markers when the log is longer than `maxBytes` (default 5, at most 20). */
  errorWindows?: number;
  beforeLines?: number;
  afterLines?: number;
}

const inRange = (v: unknown, max: number): boolean => v === undefined || (isPositiveInt(v) && v <= max);

/**
 * One job's log (`GET /repos/{o}/{r}/actions/jobs/{id}/logs`, which redirects to the stored log), **streamed and bounded
 * here**: the whole log when it fits `maxBytes`, else its head, its tail and up to `errorWindows` windows around
 * `##[error]`, `--- FAIL:`, `[FAIL]`, `panic:` and `level=fatal` lines, with `totalBytes`, `totalLines`, `truncated` and
 * `scanTruncated` (the stream was stopped at 32 MiB). Secret shapes (tokens, credentials in URLs, authorization headers,
 * private keys, environment dump lines) are scrubbed line by line before anything is kept. A log GitHub has deleted is a
 * result (`expired: true`), not an error. Docs/design-ci-failure-graph.md §3.2 and §5.3. Reads only.
 */
export const getJobLog = defineExecutor<JobLogInput, JobOutput>({
  id: "graphloom.github/get-job-log",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["jobId"],
    {
      jobId: { type: "integer", minimum: 1, description: "The job whose log is read." },
      maxBytes: { type: "integer", minimum: 1024, maximum: MAX_LOG_BYTES, description: `The most bytes of log text returned (default ${DEFAULT_LOG_BYTES}).` },
      errorWindows: { type: "integer", minimum: 1, maximum: MAX_ERROR_WINDOWS, description: `Windows kept around error lines (default ${DEFAULT_ERROR_WINDOWS}).` },
      beforeLines: { type: "integer", minimum: 1, maximum: MAX_CONTEXT_LINES, description: `Lines kept before an error line (default ${DEFAULT_BEFORE_LINES}).` },
      afterLines: { type: "integer", minimum: 1, maximum: MAX_CONTEXT_LINES, description: `Lines kept after an error line (default ${DEFAULT_AFTER_LINES}).` },
    },
    { jobId: 1234567890, maxBytes: DEFAULT_LOG_BYTES },
  ),
  inputSchema: (v): v is JobLogInput =>
    isRepoInput(v) && isPositiveInt(field(v, "jobId")) && (field(v, "maxBytes") === undefined || (isPositiveInt(field(v, "maxBytes")) && (field(v, "maxBytes") as number) >= 1024 && (field(v, "maxBytes") as number) <= MAX_LOG_BYTES)) &&
    inRange(field(v, "errorWindows"), MAX_ERROR_WINDOWS) && inRange(field(v, "beforeLines"), MAX_CONTEXT_LINES) && inRange(field(v, "afterLines"), MAX_CONTEXT_LINES),
  async execute(input, ctx) {
    const limits = {
      maxBytes: input.maxBytes ?? DEFAULT_LOG_BYTES,
      errorWindows: input.errorWindows ?? DEFAULT_ERROR_WINDOWS,
      beforeLines: input.beforeLines ?? DEFAULT_BEFORE_LINES,
      afterLines: input.afterLines ?? DEFAULT_AFTER_LINES,
    };
    const query = { owner: input.owner, repo: input.repo, jobId: input.jobId, ...limits };
    return runRead(ctx, "get-job-log", query, async (client) => {
      const collector = new LogCollector(limits);
      const streamed = await githubStreamLines(client, `/repos/${repoPath(input)}/actions/jobs/${input.jobId}/logs`, (line, cut) => collector.push(line, cut === true), MAX_SCAN_BYTES);
      if (streamed.outcome === "expired") {
        return {
          summary: `the log of job ${input.jobId} has expired (GitHub deleted it)`,
          github: { jobId: input.jobId, expired: true, truncated: false, scanTruncated: false, rateLimit: streamed.rateLimit },
        };
      }
      const view = collector.finish();
      const truncated = !view.whole || streamed.stopped || view.linesCut > 0;
      return {
        summary: `read the log of job ${input.jobId}: ${view.totalLines} lines, ${streamed.bytesRead} bytes${view.whole ? ", whole" : `, head, tail and ${view.windows.length} error window(s)`}${streamed.stopped ? `, stopped after ${MAX_SCAN_BYTES} bytes` : ""}`,
        github: {
          jobId: input.jobId,
          expired: false,
          truncated,
          scanTruncated: streamed.stopped,
          totalBytes: streamed.bytesRead,
          totalLines: view.totalLines,
          linesCut: view.linesCut,
          whole: view.whole,
          ...(view.text !== undefined ? { text: view.text } : {}),
          head: view.head,
          tail: view.tail,
          windows: view.windows,
          markers: view.markers,
          markersWithoutWindow: view.markersWithoutWindow,
          rateLimit: streamed.rateLimit,
        },
      };
    });
  },
});

interface ListCommitsInput extends RepoInput {
  /** The branch, tag or commit whose history is listed. */
  ref: string;
  /** Only commits touching this file or directory. */
  path?: string;
  /** Only commits since this time (ISO 8601). */
  since?: string;
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

interface RawListedCommit {
  sha: string;
  commit?: { message?: string; committer?: { date?: string } | null; author?: { date?: string } | null };
}

/**
 * A ref's commits (`GET /repos/{o}/{r}/commits?sha=`), newest first, optionally only those touching a path and since a
 * time, each with its sha, committer date and subject line. Paged, with `complete`.
 */
export const listCommits = defineExecutor<ListCommitsInput, JobOutput>({
  id: "graphloom.github/list-commits",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["ref"],
    {
      ref: { type: "string", pattern: "^[A-Za-z0-9_.\\/:-]{1,255}$", description: "The branch, tag or commit whose history is listed." },
      path: { type: "string", minLength: 1, maxLength: 1_000, description: "Only commits touching this file or directory." },
      since: { type: "string", minLength: 1, maxLength: 40, description: "Only commits since this ISO 8601 time." },
      ...PAGE_PROPERTIES,
    },
    { ref: "main", path: ".github", since: "2026-12-01T00:00:00Z", perPage: SNAPSHOT_PER_PAGE },
  ),
  inputSchema: (v): v is ListCommitsInput =>
    isRepoInput(v) && isRef(field(v, "ref")) && (field(v, "path") === undefined || isFilePath(field(v, "path"))) && (field(v, "since") === undefined || isTimestamp(field(v, "since"))) && isPageInput(v),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, ref: input.ref, path: input.path ?? null, since: input.since ?? null, perPage: input.perPage ?? SNAPSHOT_PER_PAGE };
    return runRead(ctx, "list-commits", query, async (client) => {
      const params = new URLSearchParams({ sha: input.ref, per_page: String(query.perPage) });
      if (input.path !== undefined) params.set("path", input.path);
      if (input.since !== undefined) params.set("since", new Date(input.since).toISOString());
      const pages = await fetchPages<RawListedCommit>(client, `/repos/${repoPath(input)}/commits`, params, { ...input, perPage: query.perPage });
      const items = pages.items.map((c) => ({
        sha: c.sha,
        committedDate: c.commit?.committer?.date ?? c.commit?.author?.date ?? null,
        subject: (c.commit?.message ?? "").split("\n")[0]!.slice(0, 200),
      }));
      return {
        summary: `listed ${items.length} commits of ${input.ref}${input.path !== undefined ? ` touching ${input.path}` : ""}${input.since !== undefined ? ` since ${input.since}` : ""}; ${describeComplete(pages.page)}`,
        github: { items, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

interface ApproveRunInput extends RepoInput {
  runId: number;
  expectedHead: string;
  idempotencyKey: string;
}

const APPROVE_KEYS = ["owner", "repo", "runId", "expectedHead", "idempotencyKey"];

/**
 * Approve one workflow run that waits for a maintainer (`POST /repos/{o}/{r}/actions/runs/{id}/approve`), bound to the
 * head the caller judged. It reads the run first: a run of another head is `superseded` and a run no longer waiting
 * (approved already, by an earlier attempt or a person) is `reconciled`, neither written. GitHub's refusal (a 4xx, a
 * rate limit) is a definite failure, outcome `refused` (`effects: "none"`), unless a re-read shows the run no longer
 * waits (`reconciled`). After an ambiguous failure (a 5xx, a dropped connection) it re-reads the run: one no longer
 * waiting is `approved`; one still waiting is approved again once (approving cannot apply twice); still unknown is a
 * failure with the outcome `ambiguous` and no effects declaration, so it goes to recovery.
 */
export const approveWorkflowRun = defineExecutor<ApproveRunInput, JobOutput>({
  id: "graphloom.github/approve-workflow-run",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputSchema: (v): v is ApproveRunInput =>
    isRepoInput(v) &&
    isPositiveInt(field(v, "runId")) &&
    typeof field(v, "expectedHead") === "string" &&
    /^[0-9a-f]{40}$/.test(field(v, "expectedHead") as string) &&
    isIdempotencyKey(field(v, "idempotencyKey")) &&
    Object.keys(v as object).every((k) => APPROVE_KEYS.includes(k)),
  async execute(input, ctx) {
    const client = await writeClient(ctx);
    if (typeof client === "string") return failed(client);
    const target = { owner: input.owner, repo: input.repo, runId: input.runId, expectedHead: input.expectedHead };
    const runPath = `/repos/${repoPath(input)}/actions/runs/${input.runId}`;
    const result = (status: JobOutput["status"], summary: string, outcome: string, run?: RawWorkflowRun, extra: Record<string, unknown> = {}): JobOutput => ({
      status,
      summary,
      evidence: [evidence("write", { outcome, ...(run !== undefined ? { run: workflowRunItem(run) } : {}), ...extra })],
    });
    const refused = (summary: string, run?: RawWorkflowRun, extra: Record<string, unknown> = {}): JobOutput => ({ ...result("failed", summary, "refused", run, extra), effects: "none" });
    const rateLimited = (err: GitHubRateLimitError): JobOutput => ({
      ...result("failed", `${err.message}; nothing was approved`, "rate-limited", undefined, { rateLimit: err.rateLimit }),
      effects: "none",
      ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}),
    });
    const read = async (): Promise<RawWorkflowRun> => (await githubRequest<RawWorkflowRun>(client, "GET", runPath)).data;

    return runWrite("approve-workflow-run", target, input.idempotencyKey, async () => {
      // Before: the run is of the expected head and still waits for approval.
      let run: RawWorkflowRun;
      try {
        run = await read();
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return rateLimited(err);
        if (err instanceof GitHubHttpError && !err.ambiguous) return refused(`reading workflow run ${input.runId} failed: ${errorText(err)}; nothing was approved`, undefined, { error: errorText(err).slice(0, 600) });
        return definite(failed(`reading workflow run ${input.runId} before approving it failed: ${errorText(err)}; nothing was approved`));
      }
      if (run.head_sha !== input.expectedHead) {
        return result("ok", `workflow run ${input.runId} is of ${(run.head_sha ?? "no head").slice(0, 12)}, not ${input.expectedHead.slice(0, 12)}; nothing was approved`, "superseded", run);
      }
      if (!awaitsApproval(run)) {
        return result("ok", `workflow run ${input.runId} does not wait for approval (status ${run.status ?? "unknown"}, conclusion ${run.conclusion ?? "none"}): approved already`, "reconciled", run);
      }
      // After an ambiguous attempt, a later refusal settles nothing: the earlier request may still apply.
      let uncertain: string | undefined;
      for (let attempt = 1; ; attempt += 1) {
        try {
          const res = await githubRequest<unknown>(client, "POST", `${runPath}/approve`, {});
          return result("ok", `approved workflow run ${input.runId} (${run.name ?? run.path ?? "workflow"}) of ${input.expectedHead.slice(0, 12)}`, "approved", run, { rateLimit: res.rateLimit });
        } catch (err) {
          if (err instanceof GitHubRateLimitError) {
            if (uncertain === undefined) return rateLimited(err);
            return result("failed", `approval of workflow run ${input.runId} unknown: ${uncertain}, then ${err.message}; a retry reads the run first`, "ambiguous", run, { error: uncertain });
          }
          const text = errorText(err).slice(0, 600);
          // A refusal or an unknown outcome: the run's state says whether it was approved meanwhile.
          let after: RawWorkflowRun | undefined;
          try {
            after = await read();
          } catch {
            after = undefined;
          }
          if (err instanceof GitHubHttpError && !err.ambiguous) {
            if (after !== undefined && after.head_sha === input.expectedHead && !awaitsApproval(after)) {
              return result("ok", `workflow run ${input.runId} no longer waits for approval (GitHub answered: ${text})`, "reconciled", after);
            }
            if (uncertain !== undefined) return result("failed", `approval of workflow run ${input.runId} unknown: ${uncertain}, then GitHub refused the retry (${text}); a retry reads the run first`, "ambiguous", after ?? run, { error: uncertain });
            return refused(`GitHub refused approving workflow run ${input.runId}: ${text}; nothing was approved`, after ?? run, { error: text });
          }
          if (after !== undefined && !awaitsApproval(after)) {
            return result("ok", `approval of workflow run ${input.runId} confirmed by a re-read after: ${text}`, "approved", after);
          }
          if (after === undefined || attempt >= 2) {
            return result("failed", `approval of workflow run ${input.runId} unknown: ${text}; a retry reads the run first`, "ambiguous", after ?? run, { error: text });
          }
          uncertain = text;
        }
      }
    });
  },
});

interface RerunInput extends RepoInput {
  runId: number;
  expectedHead: string;
  /** The attempt the caller judged; a run already past it was rerun (by an earlier attempt of this write or a person). */
  expectedAttempt: number;
  idempotencyKey: string;
}

const RERUN_KEYS = ["owner", "repo", "runId", "expectedHead", "expectedAttempt", "idempotencyKey"];
/** Conclusions of a completed run whose failed jobs a rerun can repeat. */
const RERUNNABLE = new Set(["failure", "timed_out", "startup_failure"]);

/**
 * Rerun the failed jobs of one completed workflow run (`POST /repos/{o}/{r}/actions/runs/{id}/rerun-failed-jobs`), bound
 * to the head and the attempt the caller judged (docs/design-pr-maintain.md section 18.2). It reads the run first: a run
 * of another head is `superseded`; a run past the judged attempt is `reconciled` (already rerun); a run that is not a
 * completed failure is `not-failed`; none of these writes. GitHub's refusal is a definite failure (`refused`, effects
 * none). After an ambiguous failure it re-reads: an attempt past the judged one is `rerun`; otherwise the outcome is
 * `ambiguous` with no effects declaration, and the caller reads the run again before any retry.
 */
export const rerunFailedJobs = defineExecutor<RerunInput, JobOutput>({
  id: "graphloom.github/rerun-failed-jobs",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputSchema: (v): v is RerunInput =>
    isRepoInput(v) &&
    isPositiveInt(field(v, "runId")) &&
    typeof field(v, "expectedHead") === "string" &&
    /^[0-9a-f]{40}$/.test(field(v, "expectedHead") as string) &&
    isPositiveInt(field(v, "expectedAttempt")) &&
    isIdempotencyKey(field(v, "idempotencyKey")) &&
    Object.keys(v as object).every((k) => RERUN_KEYS.includes(k)),
  async execute(input, ctx) {
    const client = await writeClient(ctx);
    if (typeof client === "string") return failed(client);
    const target = { owner: input.owner, repo: input.repo, runId: input.runId, expectedHead: input.expectedHead, expectedAttempt: input.expectedAttempt };
    const runPath = `/repos/${repoPath(input)}/actions/runs/${input.runId}`;
    const result = (status: JobOutput["status"], summary: string, outcome: string, run?: RawWorkflowRun, extra: Record<string, unknown> = {}): JobOutput => ({
      status,
      summary,
      evidence: [evidence("write", { outcome, ...(run !== undefined ? { run: workflowRunItem(run) } : {}), ...extra })],
    });
    const read = async (): Promise<RawWorkflowRun> => (await githubRequest<RawWorkflowRun>(client, "GET", runPath)).data;
    const rateLimited = (err: GitHubRateLimitError): JobOutput => ({
      ...result("failed", `${err.message}; nothing was rerun`, "rate-limited", undefined, { rateLimit: err.rateLimit }),
      effects: "none",
      ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}),
    });

    return runWrite("rerun-failed-jobs", target, input.idempotencyKey, async () => {
      let run: RawWorkflowRun;
      try {
        run = await read();
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return rateLimited(err);
        if (err instanceof GitHubHttpError && !err.ambiguous) return { ...result("failed", `reading workflow run ${input.runId} failed: ${errorText(err)}; nothing was rerun`, "refused", undefined, { error: errorText(err).slice(0, 600) }), effects: "none" as const };
        return definite(failed(`reading workflow run ${input.runId} before rerunning it failed: ${errorText(err)}; nothing was rerun`));
      }
      if (run.head_sha !== input.expectedHead) {
        return result("ok", `workflow run ${input.runId} is of ${(run.head_sha ?? "no head").slice(0, 12)}, not ${input.expectedHead.slice(0, 12)}; nothing was rerun`, "superseded", run);
      }
      if ((run.run_attempt ?? 1) > input.expectedAttempt) {
        return result("ok", `workflow run ${input.runId} is at attempt ${run.run_attempt}, past the judged attempt ${input.expectedAttempt}: rerun already`, "reconciled", run);
      }
      if (run.status !== "completed" || !RERUNNABLE.has(String(run.conclusion))) {
        return result("ok", `workflow run ${input.runId} is not a completed failure (status ${run.status ?? "unknown"}, conclusion ${run.conclusion ?? "none"}); nothing was rerun`, "not-failed", run);
      }
      try {
        const res = await githubRequest<unknown>(client, "POST", `${runPath}/rerun-failed-jobs`, {});
        return result("ok", `reran the failed jobs of workflow run ${input.runId} (${run.name ?? run.path ?? "workflow"}) of ${input.expectedHead.slice(0, 12)}, attempt ${input.expectedAttempt}`, "rerun", run, { rateLimit: res.rateLimit });
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return rateLimited(err);
        const text = errorText(err).slice(0, 600);
        let after: RawWorkflowRun | undefined;
        try {
          after = await read();
        } catch {
          after = undefined;
        }
        if (after !== undefined && after.head_sha === input.expectedHead && (after.run_attempt ?? 1) > input.expectedAttempt) {
          return result("ok", `rerun of workflow run ${input.runId} confirmed by a re-read after: ${text}`, "rerun", after);
        }
        if (err instanceof GitHubHttpError && !err.ambiguous) {
          return { ...result("failed", `GitHub refused rerunning workflow run ${input.runId}: ${text}; nothing was rerun`, "refused", after ?? run, { error: text }), effects: "none" as const };
        }
        return result("failed", `rerun of workflow run ${input.runId} unknown: ${text}; a retry reads the run first`, "ambiguous", after ?? run, { error: text });
      }
    });
  },
});

// Review threads exist only in GraphQL (resolution and outdated state are not in REST).
// Their cursors are GraphQL's opaque ones, unlike the page numbers of the REST lists.

const THREAD_CURSOR_PATTERN = "^[A-Za-z0-9+/=_:-]{1,200}$";
const THREAD_COMMENT_FIELDS = "id databaseId author { login } body createdAt path outdated replyTo { databaseId } commit { oid } originalCommit { oid }";
const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine startLine diffSide
          resolvedBy { login }
          comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${THREAD_COMMENT_FIELDS} } }
        }
      }
    }
  }
}`;
const THREAD_COMMENTS_QUERY = `query($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${THREAD_COMMENT_FIELDS} } }
    }
  }
}`;

interface RawThreadComment {
  id: string;
  databaseId?: number | null;
  author?: { login?: string } | null;
  body?: string | null;
  createdAt?: string;
  path?: string;
  outdated?: boolean;
  replyTo?: { databaseId?: number | null } | null;
  commit?: { oid?: string } | null;
  originalCommit?: { oid?: string } | null;
}

interface RawThreadComments {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: (RawThreadComment | null)[];
}

interface RawThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path?: string | null;
  line?: number | null;
  originalLine?: number | null;
  startLine?: number | null;
  diffSide?: string | null;
  resolvedBy?: { login?: string } | null;
  comments: RawThreadComments;
}

interface RawThreadsPage {
  repository: {
    pullRequest: { reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (RawThread | null)[] } } | null;
  } | null;
}

function summarizeThreadComment(c: RawThreadComment) {
  const body = boundText(c.body);
  return {
    id: c.databaseId ?? null,
    nodeId: c.id,
    author: c.author?.login ?? null,
    body: body.text,
    bodyTruncated: body.truncated,
    bodyLength: body.length,
    path: c.path ?? null,
    outdated: c.outdated ?? false,
    inReplyTo: c.replyTo?.databaseId ?? null,
    commitId: c.commit?.oid ?? null,
    originalCommitId: c.originalCommit?.oid ?? null,
    createdAt: c.createdAt ?? null,
  };
}

function threadItem(thread: RawThread, comments: RawThreadComment[], commentsComplete: boolean) {
  return {
    id: thread.id,
    isResolved: thread.isResolved,
    isOutdated: thread.isOutdated,
    resolvedBy: thread.resolvedBy?.login ?? null,
    path: thread.path ?? null,
    line: thread.line ?? null,
    originalLine: thread.originalLine ?? null,
    startLine: thread.startLine ?? null,
    side: thread.diffSide ?? null,
    commentsComplete,
    comments: comments.map(summarizeThreadComment),
  };
}

export const listReviewThreads = defineExecutor<ThreadsInput, JobOutput>({
  id: "graphloom.github/list-review-threads",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["number"],
    {
      number: NUMBER,
      perPage: PAGE_PROPERTIES.perPage,
      maxPages: PAGE_PROPERTIES.maxPages,
      cursor: { type: "string", pattern: THREAD_CURSOR_PATTERN, description: "The nextCursor of an earlier incomplete page." },
    },
    { number: 1, perPage: 50, maxPages: MAX_PAGES_PER_CALL },
  ),
  inputSchema: (v): v is ThreadsInput =>
    isRepoInput(v) &&
    isPositiveInt(field(v, "number")) &&
    isPageInput({ perPage: field(v, "perPage"), maxPages: field(v, "maxPages") }) &&
    (field(v, "cursor") === undefined || (typeof field(v, "cursor") === "string" && new RegExp(THREAD_CURSOR_PATTERN).test(field(v, "cursor") as string))),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, number: input.number, perPage: input.perPage ?? 50 };
    return runRead(ctx, "list-review-threads", query, async (client) => {
      const maxPages = input.maxPages ?? 1;
      const items: ReturnType<typeof threadItem>[] = [];
      const incompleteThreads: string[] = [];
      let cursor: string | null = input.cursor ?? null;
      let pagesFetched = 0;
      let rateLimit: RateLimitSnapshot = {};
      let more = true;
      while (more && pagesFetched < maxPages) {
        const res = await githubGraphql<RawThreadsPage>(client, THREADS_QUERY, {
          owner: input.owner,
          name: input.repo,
          number: input.number,
          first: query.perPage,
          after: cursor,
        });
        rateLimit = res.rateLimit;
        const threads = res.data.repository?.pullRequest?.reviewThreads;
        if (threads === undefined) {
          throw new GitHubHttpError(`GitHub GraphQL returned 404: no pull request #${input.number} in ${input.owner}/${input.repo}`, 404);
        }
        for (const thread of threads.nodes) {
          if (thread === null) continue;
          const comments = thread.comments.nodes.filter((c): c is RawThreadComment => c !== null);
          let info = thread.comments.pageInfo;
          for (let extra = 0; info.hasNextPage && extra < MAX_PAGES_PER_CALL; extra += 1) {
            const next = await githubGraphql<{ node: { comments?: RawThreadComments } | null }>(client, THREAD_COMMENTS_QUERY, {
              id: thread.id,
              after: info.endCursor,
            });
            rateLimit = next.rateLimit;
            if (next.data.node?.comments === undefined) break;
            comments.push(...next.data.node.comments.nodes.filter((c): c is RawThreadComment => c !== null));
            info = next.data.node.comments.pageInfo;
          }
          if (info.hasNextPage) incompleteThreads.push(thread.id);
          items.push(threadItem(thread, comments, !info.hasNextPage));
        }
        pagesFetched += 1;
        more = threads.pageInfo.hasNextPage;
        cursor = threads.pageInfo.endCursor;
      }
      const page = {
        startCursor: input.cursor ?? "start",
        nextCursor: more ? cursor : null,
        pagesFetched,
        perPage: query.perPage,
        // Threads left to read, or a thread whose comments could not all be read, make this incomplete.
        complete: !more && incompleteThreads.length === 0,
        incompleteThreads,
      };
      return {
        summary: `listed ${items.length} review threads of #${input.number}; ${
          page.complete ? "complete" : more ? `more after cursor ${page.nextCursor}` : `incomplete: ${incompleteThreads.length} thread(s) with unread comments`
        }`,
        github: { items, page, rateLimit },
      };
    });
  },
});

interface PullStatesInput extends RepoInput {
  base?: string;
  /** Also name the workflow of each check suite that waits for approval, and read those workflow files from the base branches. */
  waitingWorkflows?: boolean;
  /** Also say when each pull request's author last commented, and of each reviewer's latest review when it was submitted and how it opens. */
  authorActivity?: boolean;
  perPage?: number;
  maxPages?: number;
  cursor?: string;
}

interface RawLatestReviews {
  nodes?: ({ submittedAt?: string | null; body?: string | null; state?: string | null; authorAssociation?: string | null; author?: { login?: string } | null; commit?: { oid?: string } | null } | null)[];
}

interface RawPullState {
  number?: number;
  title?: string;
  isDraft?: boolean;
  createdAt?: string | null;
  updatedAt?: string | null;
  author?: { login?: string } | null;
  labels?: { nodes?: ({ name?: string } | null)[] } | null;
  headRefName?: string;
  headRefOid?: string;
  headRepository?: { nameWithOwner?: string } | null;
  isCrossRepository?: boolean;
  baseRefName?: string;
  baseRefOid?: string;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  maintainerCanModify?: boolean;
  milestone?: { number?: number; title?: string } | null;
  files?: { totalCount?: number; nodes?: ({ path?: string; changeType?: string } | null)[] } | null;
  commits?: { nodes?: ({ commit?: { checkSuites?: { nodes?: ({ id?: string; status?: string | null; conclusion?: string | null; updatedAt?: string | null; app?: { slug?: string } | null; checkRuns?: { totalCount?: number } | null } | null)[] } | null; statusCheckRollup?: { state?: string | null } | null } | null } | null)[] } | null;
  isMergeQueueEnabled?: boolean;
  mergeQueueEntry?: RawQueueEntry | null;
  latestReviews?: RawLatestReviews | null;
  latestOpinionatedReviews?: RawLatestReviews | null;
  comments?: { nodes?: ({ createdAt?: string; author?: { login?: string } | null } | null)[] } | null;
  ownReviews?: { nodes?: ({ submittedAt?: string | null; author?: { login?: string } | null } | null)[] } | null;
}

interface RawPullStatesPage {
  repository: {
    pullRequests: { nodes: (RawPullState | null)[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  } | null;
}

/** What `authorActivity` adds: who wrote the newest comments and reviews (a reply in a review thread is a review too), and when. */
const AUTHOR_COMMENTED_FIELDS = `
        comments(last: 50) { nodes { createdAt author { login } } }
        ownReviews: reviews(last: 50) { nodes { submittedAt author { login } } }`;

const pullStatesQuery = (activity: boolean): string => `query($owner: String!, $name: String!, $first: Int!, $after: String, $base: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: $first, after: $after, baseRefName: $base, orderBy: { field: CREATED_AT, direction: ASC }) {
      nodes {
        number title isDraft createdAt updatedAt
        author { login }
        labels(first: 50) { nodes { name } }
        milestone { number title }
        headRefName headRefOid headRepository { nameWithOwner } isCrossRepository baseRefName baseRefOid
        mergeable mergeStateStatus maintainerCanModify
        files(first: 100) { totalCount nodes { path changeType } }
        commits(last: 1) { nodes { commit { checkSuites(first: 50) { nodes { id status conclusion updatedAt app { slug } checkRuns { totalCount } } } statusCheckRollup { state } } } }
        latestReviews(first: 20) { nodes { ${activity ? "submittedAt body " : ""}state authorAssociation author { login } commit { oid } } }
        latestOpinionatedReviews(first: 20) { nodes { state authorAssociation author { login } commit { oid } } }
        isMergeQueueEnabled mergeQueueEntry { ${QUEUE_ENTRY_FIELDS} }${activity ? AUTHOR_COMMENTED_FIELDS : ""}
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

function latestReviewItems(reviews: RawLatestReviews | null | undefined, activity = false) {
  return (reviews?.nodes ?? []).flatMap((r) =>
    r === null || r === undefined || typeof r.author?.login !== "string" ? [] : [{ user: r.author.login, state: typeof r.state === "string" ? r.state.toLowerCase() : null, commit: typeof r.commit?.oid === "string" ? r.commit.oid : null, association: typeof r.authorAssociation === "string" ? r.authorAssociation : null, ...(activity ? { submittedAt: typeof r.submittedAt === "string" ? r.submittedAt : null, opening: (r.body ?? "").slice(0, OPENING_CHARS) } : {}) }],
  );
}

/** When the pull request's author last wrote a comment: in the conversation, or in a review of their own (GitHub keeps a reply in a thread as one). Null when none is among the newest. */
function authorCommentedAt(p: RawPullState): string | null {
  const author = p.author?.login?.toLowerCase();
  if (author === undefined) return null;
  const times = [...(p.comments?.nodes ?? []).map((c) => ({ by: c?.author?.login, at: c?.createdAt })), ...(p.ownReviews?.nodes ?? []).map((r) => ({ by: r?.author?.login, at: r?.submittedAt }))];
  return times.reduce<string | null>((last, { by, at }) => (by?.toLowerCase() === author && typeof at === "string" && !Number.isNaN(Date.parse(at)) && (last === null || Date.parse(at) > Date.parse(last)) ? at : last), null);
}

/** A waiting check suite's workflow: the event its run is for, and its file's path. */
interface SuiteWorkflow {
  event: string;
  path: string;
}

/** A base branch as it is now: its head, the object at `.github`, and the workflow files the waiting suites are of. `problem`: it could not be read. */
interface WaitingBase {
  ref: string;
  sha: string | null;
  github: string | null;
  workflows: { path: string; found: boolean; text: string | null; reason?: string }[];
  problem?: string;
}

/** Base branches and workflow files one listing reads at most, suites one query names, and the characters of text in all (a loop's read is bounded). */
const MAX_WAITING_BASES = 5;
const MAX_WAITING_FILES = 20;
const SUITES_PER_QUERY = 100;
const MAX_WAITING_SUITES = 1_000;
const MAX_WAITING_TEXT = 64_000;
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/;

/**
 * Which workflow each waiting check suite is of, and those files as the base branches have them now (docs/design-pr-maintain.md §22.3).
 * Beside the listing, never instead of it: what cannot be read is left out (a suite without a workflow, a base with a `problem`), and a
 * caller then takes the suite for one that waits. Only a rate limit fails the read.
 */
async function waitingWorkflowsOf(client: GitHubClientOptions, input: RepoInput, pulls: readonly RawPullState[]): Promise<{ suites: Map<string, SuiteWorkflow>; bases: WaitingBase[] }> {
  const suites = new Map<string, SuiteWorkflow>();
  const waiting = pulls.flatMap((p) => (p.commits?.nodes?.at(-1)?.commit?.checkSuites?.nodes ?? []).flatMap((c) => (c !== null && c.conclusion === "ACTION_REQUIRED" && typeof c.id === "string" ? [{ id: c.id, base: p.baseRefName ?? "" }] : [])));
  const tolerant = async <T>(read: () => Promise<T>): Promise<T | { error: string }> => {
    try {
      return await read();
    } catch (err) {
      if (err instanceof GitHubRateLimitError) throw err;
      return { error: errorText(err).slice(0, 200) };
    }
  };
  const ids = waiting.slice(0, MAX_WAITING_SUITES).map((w) => w.id);
  for (let i = 0; i < ids.length; i += SUITES_PER_QUERY) {
    const res = await tolerant(() => githubGraphql<{ nodes?: ({ id?: string; workflowRun?: { event?: string; file?: { path?: string } | null } | null } | null)[] }>(client, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on CheckSuite { id workflowRun { event file { path } } } } }`, { ids: ids.slice(i, i + SUITES_PER_QUERY) }));
    if ("error" in res) continue;
    for (const n of res.data.nodes ?? []) if (typeof n?.id === "string" && typeof n.workflowRun?.event === "string" && typeof n.workflowRun.file?.path === "string") suites.set(n.id, { event: n.workflowRun.event, path: n.workflowRun.file.path });
  }
  const bases: WaitingBase[] = [];
  let room = MAX_WAITING_TEXT;
  for (const ref of [...new Set(waiting.map((w) => w.base))].filter(isBranchName).slice(0, MAX_WAITING_BASES)) {
    const paths = [...new Set(waiting.flatMap((w) => (w.base === ref && suites.has(w.id) ? [suites.get(w.id)!.path] : [])))].filter((p) => WORKFLOW_PATH.test(p)).sort().slice(0, MAX_WAITING_FILES);
    const res = await tolerant(async () => {
      const head = (await githubGraphql<{ repository: { head: { oid?: string } | null } | null }>(client, `query($owner: String!, $name: String!, $at: String!) { repository(owner: $owner, name: $name) { head: object(expression: $at) { oid } } }`, { owner: input.owner, name: input.repo, at: `refs/heads/${ref}` })).data.repository?.head?.oid;
      if (head === undefined) throw new Error(`no branch ${ref}`);
      // Everything of one commit; `workflows` is read too, so a file that is not there is known from a directory that is.
      const files = (await githubGraphql<{ repository: { github: { oid?: string } | null; workflows: { __typename?: string; entries?: { name: string; mode?: number }[] | null } | null } & Record<string, unknown> }>(
        client,
        `query($owner: String!, $name: String!, $github: String!, $workflows: String!${paths.map((_, k) => `, $f${k}: String!`).join("")}) { repository(owner: $owner, name: $name) { github: object(expression: $github) { oid } workflows: object(expression: $workflows) { __typename ... on Tree { entries { name mode } } }${paths.map((_, k) => ` f${k}: object(expression: $f${k}) { ${BLOB_FIELDS} }`).join("")} } }`,
        { owner: input.owner, name: input.repo, github: `${head}:.github`, workflows: `${head}:.github/workflows`, ...Object.fromEntries(paths.map((p, k) => [`f${k}`, `${head}:${p}`])) },
      )).data.repository;
      return { head, files };
    });
    if ("error" in res) { bases.push({ ref, sha: null, github: null, workflows: [], problem: res.error }); continue; }
    const listed = res.files.workflows?.__typename === "Tree" ? (res.files.workflows.entries ?? []) : [];
    bases.push({
      ref,
      sha: res.head,
      github: res.files.github?.oid ?? null,
      workflows: paths.map((path, k) => {
        const entry = listed.find((e) => `.github/workflows/${e.name}` === path);
        if (entry === undefined) return { path, found: false, text: null };
        const read = blobText(entry.mode, res.files[`f${k}`] as RawBlob | null, room);
        room -= read.text?.length ?? 0;
        return { path, found: true, ...read };
      }),
    });
  }
  return { suites, bases };
}

function pullStateItem(p: RawPullState, workflows?: ReadonlyMap<string, SuiteWorkflow>, activity = false) {
  const mergeable = p.mergeable === "MERGEABLE" ? "mergeable" : p.mergeable === "CONFLICTING" ? "conflicting" : "unknown";
  return {
    number: p.number ?? 0,
    title: p.title ?? "",
    author: p.author?.login ?? null,
    draft: p.isDraft === true,
    createdAt: p.createdAt ?? null,
    updatedAt: p.updatedAt ?? null,
    labels: (p.labels?.nodes ?? []).flatMap((l) => (l !== null && typeof l.name === "string" ? [l.name] : [])),
    headRef: p.headRefName ?? null,
    headSha: p.headRefOid ?? null,
    headRepository: p.headRepository?.nameWithOwner ?? null,
    crossRepository: p.isCrossRepository === true,
    baseRef: p.baseRefName ?? null,
    baseSha: p.baseRefOid ?? null,
    mergeable,
    mergeState: typeof p.mergeStateStatus === "string" && p.mergeStateStatus !== "" ? p.mergeStateStatus.toLowerCase() : "unknown",
    maintainerCanModify: p.maintainerCanModify === true,
    milestone: p.milestone !== null && p.milestone !== undefined && typeof p.milestone.number === "number" ? { number: p.milestone.number, title: p.milestone.title ?? "" } : null,
    // The first 100 changed files' paths and how many there are in all: more than the paths listed is never "every file".
    files: (p.files?.nodes ?? []).flatMap((f) => (f !== null && typeof f.path === "string" ? [f.path] : [])),
    fileTotal: typeof p.files?.totalCount === "number" ? p.files.totalCount : null,
    // Renames among them: GraphQL names only a rename's new path, so a caller cannot judge its old one from the listing.
    fileRenames: (p.files?.nodes ?? []).filter((f) => f !== null && f.changeType === "RENAMED").length,
    // Each reviewer's latest review of any kind (GitHub's `latestReviews`: at most one per reviewer, none for one whose review is
    // requested again): who, its state (`approved`, `changes_requested`, `commented`, `dismissed`) and the commit it was given on. A
    // comment takes the place of the reviewer's earlier approval here.
    reviews: latestReviewItems(p.latestReviews, activity),
    ...(activity ? { authorCommentedAt: authorCommentedAt(p) } : {}),
    // Each reviewer's standing decision (GitHub's `latestOpinionatedReviews`): their latest `approved` or `changes_requested`, whatever
    // they commented since; none for one whose latest decision was dismissed. Null when GitHub did not say.
    opinionatedReviews: p.latestOpinionatedReviews === undefined || p.latestOpinionatedReviews === null ? null : latestReviewItems(p.latestOpinionatedReviews),
    // The head commit's check suites, with the app each is for and how many check runs it has (null when GitHub did not say);
    // `action_required` is a workflow run waiting for a maintainer's approval.
    checkSuites: (p.commits?.nodes?.at(-1)?.commit?.checkSuites?.nodes ?? []).flatMap((c) =>
      c === null ? [] : [{ status: typeof c.status === "string" ? c.status.toLowerCase() : null, conclusion: typeof c.conclusion === "string" ? c.conclusion.toLowerCase() : null, updatedAt: typeof c.updatedAt === "string" ? c.updatedAt : null, app: typeof c.app?.slug === "string" ? c.app.slug : null, checkRuns: typeof c.checkRuns?.totalCount === "number" ? c.checkRuns.totalCount : null, ...(workflows !== undefined && c.conclusion === "ACTION_REQUIRED" ? { workflow: workflows.get(c.id ?? "") ?? null } : {}) }],
    ),
    // GitHub's rollup of the head's checks and commit statuses: `success`, `failure`, `error`, `pending` or `expected`; null when the head has none.
    ciState: typeof p.commits?.nodes?.at(-1)?.commit?.statusCheckRollup?.state === "string" ? p.commits.nodes.at(-1)!.commit!.statusCheckRollup!.state!.toLowerCase() : null,
    // Whether the base branch has a merge queue, and the pull request's entry in it; null when it is not queued. The entry does not
    // say which head was queued: `list-queue-history` does.
    mergeQueueEnabled: p.isMergeQueueEnabled === true,
    queueEntry: queueEntryItem(p.mergeQueueEntry),
  };
}

/**
 * The open pull requests of a repository, oldest first, with what decides whether a pull request needs its head brought
 * up to date: its head (branch, commit, repository, whether it comes from a fork), its base branch, and GitHub's own
 * merge state (`mergeable`: mergeable, conflicting or unknown while GitHub computes it; `mergeState`: GitHub's
 * `mergeStateStatus` lower-cased, `behind` when branch protection requires an up-to-date head it does not have, `dirty`
 * on a conflict). One GraphQL query per page of up to 100; cursors are GraphQL's opaque ones. With `waitingWorkflows` (0.22.0) a few
 * more: each check suite that waits for approval names its workflow (`workflow: { event, path }`, null when GitHub does not say), and
 * `bases` holds each of their base branches as it is now, its head, the object at `.github` and those workflow files. With
 * `authorActivity` (0.23.0) each item says when its author last commented (`authorCommentedAt`), and each of its `reviews` when it was
 * submitted and how its body opens (`submittedAt`, `opening`).
 */
export const listPullStates = defineExecutor<PullStatesInput, JobOutput>({
  id: "graphloom.github/list-pull-states",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    [],
    {
      base: { type: "string", pattern: "^[A-Za-z0-9_.\\/-]{1,255}$" },
      perPage: PAGE_PROPERTIES.perPage,
      maxPages: PAGE_PROPERTIES.maxPages,
      cursor: { type: "string", pattern: THREAD_CURSOR_PATTERN, description: "The nextCursor of an earlier incomplete page." },
      waitingWorkflows: { type: "boolean", description: "Also name the workflow and event of each check suite that waits for approval (action_required), and return those workflow files as the pull requests' base branches have them now (bases)." },
      authorActivity: { type: "boolean", description: "Also say when each pull request's author last commented (authorCommentedAt, null when not among the newest 50 comments and 50 reviews), and of each of its reviews when it was submitted and the first 300 characters of its body (submittedAt, opening)." },
    },
    { perPage: 100 },
  ),
  inputSchema: (v): v is PullStatesInput =>
    isRepoInput(v) &&
    (field(v, "base") === undefined || (typeof field(v, "base") === "string" && /^[A-Za-z0-9_.\/-]{1,255}$/.test(field(v, "base") as string) && !(field(v, "base") as string).includes(".."))) &&
    (field(v, "waitingWorkflows") === undefined || typeof field(v, "waitingWorkflows") === "boolean") &&
    (field(v, "authorActivity") === undefined || typeof field(v, "authorActivity") === "boolean") &&
    isPageInput({ perPage: field(v, "perPage"), maxPages: field(v, "maxPages") }) &&
    (field(v, "cursor") === undefined || (typeof field(v, "cursor") === "string" && new RegExp(THREAD_CURSOR_PATTERN).test(field(v, "cursor") as string))),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, perPage: input.perPage ?? 100, ...(input.base !== undefined ? { base: input.base } : {}), ...(input.waitingWorkflows === true ? { waitingWorkflows: true } : {}), ...(input.authorActivity === true ? { authorActivity: true } : {}) };
    return runRead(ctx, "list-pull-states", query, async (client) => {
      const maxPages = input.maxPages ?? 1;
      const items: ReturnType<typeof pullStateItem>[] = [];
      const raws: RawPullState[] = [];
      let cursor: string | null = input.cursor ?? null;
      let pagesFetched = 0;
      let rateLimit: RateLimitSnapshot = {};
      let more = true;
      while (more && pagesFetched < maxPages) {
        const res = await githubGraphql<RawPullStatesPage>(client, pullStatesQuery(input.authorActivity === true), {
          owner: input.owner,
          name: input.repo,
          first: query.perPage,
          after: cursor,
          base: input.base ?? null,
        });
        rateLimit = res.rateLimit;
        const pulls = res.data.repository?.pullRequests;
        if (pulls === undefined) throw new GitHubHttpError(`GitHub GraphQL returned 404: no repository ${input.owner}/${input.repo}`, 404);
        for (const p of pulls.nodes) if (p !== null && typeof p.number === "number") raws.push(p);
        pagesFetched += 1;
        more = pulls.pageInfo.hasNextPage;
        cursor = pulls.pageInfo.endCursor;
      }
      const waiting = input.waitingWorkflows === true ? await waitingWorkflowsOf(client, input, raws) : undefined;
      items.push(...raws.map((p) => pullStateItem(p, waiting?.suites, input.authorActivity === true)));
      const page = { startCursor: input.cursor ?? "start", nextCursor: more ? cursor : null, pagesFetched, perPage: query.perPage, complete: !more };
      return {
        summary: `listed ${items.length} open pull requests with their merge state; ${page.complete ? "complete" : `more after cursor ${page.nextCursor}`}`,
        github: { items, ...(waiting !== undefined ? { bases: waiting.bases } : {}), page, rateLimit },
      };
    });
  },
});


// ---------------------------------------------------------------------------
// Re-approval reads (docs/design-pr-maintain.md §14.6): why a review was dismissed, and what a head changes against its base.

interface RawDismissalEvent {
  event?: string;
  created_at?: string;
  actor?: { login?: string } | null;
  dismissed_review?: { review_id?: number; state?: string; dismissal_message?: string | null; dismissal_commit_id?: string | null } | null;
}

interface ListDismissalsInput extends NumberInput {
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

/**
 * `review_dismissed` events of a pull request's timeline: which review, who dismissed it, and what GitHub records of why. A
 * dismissal a push caused (the repository dismisses stale approvals) carries `dismissalCommitId`, the commit that did it; one
 * somebody made by hand carries a message and no commit. Read only; the rest of the timeline is not read.
 */
export const listReviewDismissals = defineExecutor<ListDismissalsInput, JobOutput>({
  id: "graphloom.github/list-review-dismissals",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...pullSnapshotShape(),
  inputSchema: isPullPageInput,
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, number: input.number, perPage: input.perPage ?? SNAPSHOT_PER_PAGE };
    return runRead(ctx, "list-review-dismissals", query, async (client) => {
      const params = new URLSearchParams({ per_page: String(query.perPage) });
      const pages = await fetchPages<RawDismissalEvent>(client, `/repos/${repoPath(input)}/issues/${input.number}/timeline`, params, { ...input, perPage: query.perPage });
      const items = pages.items.flatMap((e) =>
        e.event === "review_dismissed" && typeof e.dismissed_review?.review_id === "number"
          ? [
              {
                reviewId: e.dismissed_review.review_id,
                state: e.dismissed_review.state ?? null,
                dismissalCommitId: typeof e.dismissed_review.dismissal_commit_id === "string" && e.dismissed_review.dismissal_commit_id !== "" ? e.dismissed_review.dismissal_commit_id : null,
                message: boundText(e.dismissed_review.dismissal_message).text,
                actor: e.actor?.login ?? null,
                createdAt: e.created_at ?? null,
              },
            ]
          : [],
      );
      return {
        summary: `listed ${items.length} review dismissals of #${input.number}; ${describeComplete(pages.page)}`,
        github: { items, page: pages.page, rateLimit: pages.rateLimit },
      };
    });
  },
});

interface RawCompareFile {
  filename: string;
  status?: string;
  previous_filename?: string;
  sha?: string;
  patch?: string;
  additions?: number;
  deletions?: number;
}

interface RawCompare {
  status?: string;
  ahead_by?: number;
  behind_by?: number;
  merge_base_commit?: { sha?: string } | null;
  files?: RawCompareFile[];
}

interface CompareInput extends RepoInput {
  base: string;
  head: string;
  /** Files whose added and removed lines are returned in full (a changelog); every file always gets its content id. */
  linesOf?: string[];
  /** Also say each file's mode before and after, for a `head` that is a commit: GitHub's compare does not show a changed one. */
  modes?: boolean;
  perPage?: number;
  maxPages?: number;
}

/** Files GitHub's compare lists at most, however many pages are asked for. */
const COMPARE_FILES_LIMIT = 300;
const COMPARE_LINES_LIMIT = 2_000;

/**
 * The content id of one file's diff, in the way `git patch-id` makes one: the hunks' lines (context included) with their
 * line numbers left out (trailing whitespace only is ignored: indentation and the spaces inside a line can change what code
 * means), so the same change on a base that moved elsewhere has the same id, and any other added, removed or surrounding line
 * has another.
 */
export function patchId(patch: string): string {
  const lines = patch.replace(/\r/g, "").split("\n").map((l) => (l.startsWith("@@") ? "@@" : l.trimEnd()));
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** As `patchId`, but nothing of a line is ignored: only the hunks' positions are left out. Two diffs with the same one change the same text. */
export function exactPatchId(patch: string): string {
  return createHash("sha256").update(patch.split("\n").map((l) => (l.startsWith("@@") ? "@@" : l)).join("\n")).digest("hex");
}

/** Directories one GraphQL query lists. */
const TREES_PER_QUERY = 50;

/** The mode of each of `paths` at a commit, from the entries of the directories that hold them (GraphQL; one query per 50 directories). */
async function modesAt(client: GitHubClientOptions, input: RepoInput, commit: string, paths: readonly string[]): Promise<Map<string, string>> {
  const wanted = new Set(paths);
  const directories = [...new Set(paths.map((p) => p.split("/").slice(0, -1).join("/")))];
  const out = new Map<string, string>();
  for (let i = 0; i < directories.length; i += TREES_PER_QUERY) {
    const slice = directories.slice(i, i + TREES_PER_QUERY);
    const res = await githubGraphql<{ repository: Record<string, { entries?: { name: string; mode?: number }[] | null } | null> | null }>(
      client,
      `query($owner: String!, $name: String!${slice.map((_, k) => `, $d${k}: String!`).join("")}) { repository(owner: $owner, name: $name) {${slice.map((_, k) => ` d${k}: object(expression: $d${k}) { ... on Tree { entries { name mode } } }`).join("")} } }`,
      { owner: input.owner, name: input.repo, ...Object.fromEntries(slice.map((d, k) => [`d${k}`, `${commit}:${d}`])) },
    );
    slice.forEach((d, k) => {
      for (const e of res.data.repository?.[`d${k}`]?.entries ?? []) {
        const path = d === "" ? e.name : `${d}/${e.name}`;
        if (wanted.has(path) && typeof e.mode === "number") out.set(path, e.mode.toString(8).padStart(6, "0"));
      }
    });
  }
  return out;
}

/**
 * The change a commit makes against a base (`GET /compare/{base}...{head}`: from the merge base of the two to the head), as
 * content ids, so a caller compares two heads' changes without holding their diffs: per file its path, status, previous path,
 * the new blob's sha and the patch's id (`patchId`, and `exactPatchId`, which ignores no whitespace; null where GitHub omitted the
 * patch of a binary or very large diff, which a caller must then tell apart by the blob and the line counts, or treat as unreadable). For the paths in `linesOf` the added and removed lines are returned too. `complete` is false
 * when GitHub's file list was cut (the compare lists at most 300 files). With `modes` (0.22.0) each file has its `mode` at the head and its
 * `previousMode` at the merge base as Git writes them ("100644", "100755", "120000"), null where it is not there.
 */
export const compareCommits = defineExecutor<CompareInput, JobOutput>({
  id: "graphloom.github/compare-commits",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["base", "head"],
    { base: { type: "string", pattern: "^[A-Za-z0-9_./:-]{1,255}$" }, head: { type: "string", pattern: "^[A-Za-z0-9_./:-]{1,255}$" }, linesOf: { type: "array", maxItems: 5, items: { type: "string", minLength: 1, maxLength: 1000 } }, modes: { type: "boolean", description: "Also return each file's mode at the merge base and at head, which must then be a commit." }, perPage: PAGE_PROPERTIES.perPage, maxPages: PAGE_PROPERTIES.maxPages },
    { base: "main", head: "a".repeat(40), linesOf: ["CHANGES.md"] },
  ),
  inputSchema: (v): v is CompareInput =>
    isRepoInput(v) &&
    isRef(field(v, "base")) &&
    isRef(field(v, "head")) &&
    (field(v, "linesOf") === undefined || (Array.isArray(field(v, "linesOf")) && (field(v, "linesOf") as unknown[]).length <= 5 && (field(v, "linesOf") as unknown[]).every(isFilePath))) &&
    (field(v, "modes") === undefined || (typeof field(v, "modes") === "boolean" && (field(v, "modes") === false || SHA40.test(String(field(v, "head")))))) &&
    isPageInput(v),
  async execute(input, ctx) {
    const perPage = input.perPage ?? 100;
    const query = { owner: input.owner, repo: input.repo, base: input.base, head: input.head, perPage, ...(input.modes === true ? { modes: true } : {}) };
    return runRead(ctx, "compare-commits", query, async (client) => {
      const segment = (ref: string): string => ref.split("/").map(encodeURIComponent).join("/");
      const maxPages = input.maxPages ?? 4;
      const files: RawCompareFile[] = [];
      let first: RawCompare | undefined;
      let rateLimit: RateLimitSnapshot = {};
      let more = true;
      for (let page = 1; more && page <= maxPages; page += 1) {
        const res = await githubRequest<RawCompare>(client, "GET", `/repos/${repoPath(input)}/compare/${segment(input.base)}...${segment(input.head)}?per_page=${perPage}&page=${page}`);
        first ??= res.data;
        rateLimit = res.rateLimit;
        const got = res.data.files ?? [];
        files.push(...got);
        more = res.nextPage !== undefined && got.length > 0;
      }
      const linesOf = new Set(input.linesOf ?? []);
      const before = (f: RawCompareFile): string => f.previous_filename ?? f.filename;
      const listed = files.slice(0, COMPARE_FILES_LIMIT);
      const mergeBase = first?.merge_base_commit?.sha;
      const modes = input.modes === true ? await modesAt(client, input, input.head, listed.filter((f) => f.status !== "removed").map((f) => f.filename)) : undefined;
      const previousModes = input.modes === true && mergeBase !== undefined ? await modesAt(client, input, mergeBase, listed.filter((f) => f.status !== "added").map(before)) : undefined;
      const items = files.map((f) => {
        const lines = linesOf.has(f.filename) && f.patch !== undefined ? changedLines(f.patch) : undefined;
        return {
          path: f.filename,
          status: f.status ?? null,
          previousPath: f.previous_filename ?? null,
          blobSha: f.sha ?? null,
          patchId: f.patch !== undefined ? patchId(f.patch) : null,
          exactPatchId: f.patch !== undefined ? exactPatchId(f.patch) : null,
          patchOmitted: f.patch === undefined && (f.additions ?? 0) + (f.deletions ?? 0) > 0,
          additions: f.additions ?? null,
          deletions: f.deletions ?? null,
          ...(modes !== undefined ? { mode: modes.get(f.filename) ?? null, previousMode: previousModes?.get(before(f)) ?? null } : {}),
          ...(linesOf.has(f.filename) ? { added: lines?.added ?? null, removed: lines?.removed ?? null } : {}),
        };
      });
      const complete = !more && files.length < COMPARE_FILES_LIMIT;
      return {
        summary: `compared ${input.base}...${input.head.slice(0, 12)}: ${items.length} files${complete ? "" : " (the list is incomplete)"}`,
        github: {
          mergeBase: first?.merge_base_commit?.sha ?? null,
          status: first?.status ?? null,
          aheadBy: first?.ahead_by ?? null,
          behindBy: first?.behind_by ?? null,
          items,
          page: { complete, pagesFetched: Math.min(maxPages, Math.ceil(files.length / perPage) || 1), perPage, limitReached: files.length >= COMPARE_FILES_LIMIT },
          rateLimit,
        },
      };
    });
  },
});

// ---------------------------------------------------------------------------
// The workflow version a run uses (docs/design-pr-maintain.md §22): one commit and its workflow files, and a branch's versions by
// when they landed.

interface GetCommitInput extends RepoInput {
  /** A branch, read at its head; or `commit`. Exactly one of the two. */
  branch?: string;
  commit?: string;
  /** Also return the files directly in this directory at that commit, with their text. */
  directory?: string;
}

interface RawBlob {
  __typename?: string;
  byteSize?: number;
  isBinary?: boolean | null;
  isTruncated?: boolean;
  text?: string | null;
}

interface RawTreeEntry {
  name: string;
  type: string;
  mode?: number;
  oid: string;
  object?: RawBlob | null;
}

interface RawCommitObject {
  __typename?: string;
  oid?: string;
  committedDate?: string;
  parents?: { totalCount?: number; nodes?: ({ oid?: string } | null)[] };
}

/** Git's mode of a symbolic link, whose blob is the path it points to and not the file's text. */
const SYMLINK_MODE = 0o120000;
/** Files one `get-commit` returns of a directory, and the characters of text in all. */
const MAX_DIRECTORY_FILES = 200;
const MAX_DIRECTORY_TEXT = 2_000_000;
const BLOB_FIELDS = "... on Blob { byteSize isBinary isTruncated text }";

/** A blob's text, or why it is not returned. */
function blobText(mode: number | undefined, blob: RawBlob | null | undefined, room: number): { text: string } | { text: null; reason: string } {
  if (mode === SYMLINK_MODE) return { text: null, reason: "symbolic-link" };
  if (blob === null || blob === undefined || typeof blob.byteSize !== "number") return { text: null, reason: "not-a-file" };
  if (blob.byteSize > MAX_FILE_BYTES || blob.isTruncated === true) return { text: null, reason: "too-large" };
  if (blob.isBinary === true || typeof blob.text !== "string") return { text: null, reason: "not-text" };
  if (blob.text.length > room) return { text: null, reason: "too-large" };
  return { text: blob.text };
}

const SHA40 = /^[0-9a-f]{40}$/;
const isBranchName = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_.\/-]{1,255}$/.test(v) && !v.includes("..");

/**
 * One commit: its parents and, with `directory`, the files directly in that directory at it, each with its blob and text (`text: null`
 * and a `reason` for one that is not a readable text file). `branch` reads the branch's head, and the item says which commit that is, so
 * everything returned is of one commit. A commit, or a directory, that is not there is an answer (`found: false`, `directory.sha: null`),
 * not a failed read. GraphQL: one query, and with a directory one for its entries and one for the texts the limits allow.
 */
export const getCommit = defineExecutor<GetCommitInput, JobOutput>({
  id: "graphloom.github/get-commit",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    [],
    {
      branch: { type: "string", pattern: "^[A-Za-z0-9_.\\/-]{1,255}$", description: "The branch whose head commit is read; give this or commit." },
      commit: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The commit read; give this or branch." },
      directory: { type: "string", minLength: 1, maxLength: 1_000, description: "Also return the text files directly in this directory at that commit." },
    },
    { branch: "main", directory: ".github/workflows" },
  ),
  inputSchema: (v): v is GetCommitInput =>
    isRepoInput(v) &&
    (field(v, "branch") === undefined ? typeof field(v, "commit") === "string" && SHA40.test(field(v, "commit") as string) : field(v, "commit") === undefined && isBranchName(field(v, "branch"))) &&
    (field(v, "directory") === undefined || isFilePath(field(v, "directory"))),
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, ...(input.branch !== undefined ? { branch: input.branch } : { commit: input.commit }), ...(input.directory !== undefined ? { directory: input.directory } : {}) };
    return runRead(ctx, "get-commit", query, async (client) => {
      const at = input.branch !== undefined ? `refs/heads/${input.branch}` : input.commit!;
      const what = input.branch ?? input.commit!.slice(0, 12);
      const res = await githubGraphql<{ repository: { commit: RawCommitObject | null } | null }>(
        client,
        `query($owner: String!, $name: String!, $at: String!) { repository(owner: $owner, name: $name) { commit: object(expression: $at) { __typename oid ... on Commit { committedDate parents(first: 10) { totalCount nodes { oid } } } } } }`,
        { owner: input.owner, name: input.repo, at },
      );
      const commit = res.data.repository?.commit;
      if (commit === null || commit === undefined || commit.__typename !== "Commit" || typeof commit.oid !== "string") {
        return { summary: `${what} is not a commit of ${input.owner}/${input.repo}`, github: { item: { found: false, ...query }, rateLimit: res.rateLimit } };
      }
      const parents = (commit.parents?.nodes ?? []).flatMap((p) => (typeof p?.oid === "string" ? [p.oid] : []));
      const item = { found: true, sha: commit.oid, committedAt: commit.committedDate ?? null, parents, parentCount: commit.parents?.totalCount ?? parents.length };
      if (input.directory === undefined) return { summary: `read commit ${commit.oid.slice(0, 12)} (${parents.length} parent(s))`, github: { item, rateLimit: res.rateLimit } };
      const listed = await githubGraphql<{ repository: { tree: { __typename?: string; oid?: string; entries?: RawTreeEntry[] | null } | null } | null }>(
        client,
        `query($owner: String!, $name: String!, $tree: String!) { repository(owner: $owner, name: $name) { tree: object(expression: $tree) { __typename oid ... on Tree { entries { name type mode oid object { ... on Blob { byteSize } } } } } } }`,
        { owner: input.owner, name: input.repo, tree: `${commit.oid}:${input.directory}` },
      );
      const tree = listed.data.repository?.tree ?? null;
      const entries = tree?.__typename === "Tree" ? (tree.entries ?? []).filter((e) => e.type === "blob") : [];
      const kept = entries.slice(0, MAX_DIRECTORY_FILES);
      // Sizes first, so the texts asked for are never more than the limits allow.
      let bytes = MAX_DIRECTORY_TEXT;
      const asked = kept.map((e) => {
        const size = e.object?.byteSize;
        const fits = e.mode !== SYMLINK_MODE && typeof size === "number" && size <= MAX_FILE_BYTES && size <= bytes;
        if (fits) bytes -= size;
        return fits;
      });
      const indexes = kept.flatMap((_, k) => (asked[k] ? [k] : []));
      const texts = indexes.length === 0 ? {} : (await githubGraphql<{ repository: Record<string, RawBlob | null> | null }>(
        client,
        `query($owner: String!, $name: String!${indexes.map((k) => `, $f${k}: String!`).join("")}) { repository(owner: $owner, name: $name) {${indexes.map((k) => ` f${k}: object(expression: $f${k}) { ${BLOB_FIELDS} }`).join("")} } }`,
        { owner: input.owner, name: input.repo, ...Object.fromEntries(indexes.map((k) => [`f${k}`, `${commit.oid}:${input.directory}/${kept[k]!.name}`])) },
      )).data.repository ?? {};
      const files = kept.map((e, k) => {
        const size = e.object?.byteSize ?? null;
        const read = asked[k] ? blobText(e.mode, texts[`f${k}`], MAX_DIRECTORY_TEXT) : e.mode === SYMLINK_MODE ? { text: null, reason: "symbolic-link" } : size === null ? { text: null, reason: "not-a-file" } : { text: null, reason: "too-large" };
        return { path: `${input.directory}/${e.name}`, sha: e.oid, size, ...read };
      });
      // Nothing at the path is a directory with no file; something there that is not a directory is not one that was read.
      const complete = (tree === null || tree.__typename === "Tree") && entries.length <= MAX_DIRECTORY_FILES;
      return {
        summary: `read commit ${commit.oid.slice(0, 12)} and ${files.length} file(s) in ${input.directory}${complete ? "" : " (not all of it)"}`,
        github: { item: { ...item, directory: { path: input.directory, sha: tree?.oid ?? null, complete, files } }, rateLimit: listed.rateLimit },
      };
    });
  },
});

interface BranchVersionsInput extends RepoInput {
  branch: string;
  /** Every version the branch had at or after this time is listed. */
  since: string;
  /** Also say which object is at this path in each version. */
  path?: string;
  maxPages?: number;
}

interface RawActivity {
  before?: string;
  after?: string;
  ref?: string;
  timestamp?: string;
  activity_type?: string;
}

/** Versions one `list-branch-versions` returns at most, and how many one GraphQL query looks up. */
const MAX_BRANCH_VERSIONS = 200;
const VERSIONS_PER_QUERY = 50;
const ZERO_SHA = "0".repeat(40);

/**
 * The commits a branch pointed to from `since` until now, newest first, by when each landed on it (`GET /repos/{o}/{r}/activity?ref=`).
 * A commit's own dates do not say that: a merge queue makes the commit long before the branch moves to it. The last item is the version
 * in force at `since` (`landedAt: null` when the update that made it was not listed). With `path`, `pathSha` is the object at that path in
 * the version (null when there is none), so a caller sees which updates changed it.
 *
 * `page.complete` is true only when the list is provably whole: every update since then was read, each starts where the one before it
 * ended, the newest ends at the branch's head, and every version's commit could be read.
 */
export const listBranchVersions = defineExecutor<BranchVersionsInput, JobOutput>({
  id: "graphloom.github/list-branch-versions",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["branch", "since"],
    {
      branch: { type: "string", pattern: "^[A-Za-z0-9_.\\/-]{1,255}$" },
      since: { type: "string", minLength: 1, maxLength: 40, description: "Every version the branch had at or after this ISO 8601 time." },
      path: { type: "string", minLength: 1, maxLength: 1_000, description: "Also return the object at this path in each version." },
      maxPages: { ...PAGE_PROPERTIES.maxPages, description: "Pages of 100 updates this read fetches at most; 2 when absent." },
    },
    { branch: "main", since: "2026-12-31T08:00:00Z", path: ".github" },
  ),
  inputSchema: (v): v is BranchVersionsInput => isRepoInput(v) && isBranchName(field(v, "branch")) && isTimestamp(field(v, "since")) && (field(v, "path") === undefined || isFilePath(field(v, "path"))) && isPageInput({ maxPages: field(v, "maxPages") }),
  async execute(input, ctx) {
    const since = Date.parse(input.since);
    const query = { owner: input.owner, repo: input.repo, branch: input.branch, since: input.since, ...(input.path !== undefined ? { path: input.path } : {}) };
    return runRead(ctx, "list-branch-versions", query, async (client) => {
      // The head first: an update that lands between the two reads is then in the list and newer than this head, never missing from it.
      const headOf = await githubGraphql<{ repository: { head: { oid?: string } | null } | null }>(client, `query($owner: String!, $name: String!, $at: String!) { repository(owner: $owner, name: $name) { head: object(expression: $at) { oid } } }`, { owner: input.owner, name: input.repo, at: `refs/heads/${input.branch}` });
      const head = headOf.data.repository?.head?.oid;
      if (head === undefined) throw new GitHubHttpError(`GitHub GraphQL returned 404: no branch ${input.branch} in ${input.owner}/${input.repo}`, 404);
      const problems: string[] = [];
      const updates: { before: string; after: string; landedAt: string; type: string | null }[] = [];
      let reached = false;
      let after: string | undefined;
      let more = true;
      let pagesFetched = 0;
      for (; more && !reached && pagesFetched < (input.maxPages ?? 2); pagesFetched += 1) {
        const params = new URLSearchParams({ ref: `refs/heads/${input.branch}`, direction: "desc", per_page: "100", ...(after !== undefined ? { after } : {}) });
        const res = await githubRequest<RawActivity[]>(client, "GET", `/repos/${repoPath(input)}/activity?${params}`);
        for (const a of res.data) {
          if (typeof a.before !== "string" || typeof a.after !== "string" || !isTimestamp(a.timestamp)) { problems.push("an update could not be read"); continue; }
          updates.push({ before: a.before, after: a.after, landedAt: a.timestamp, type: a.activity_type ?? null });
          // The update in force at `since` closes the list: everything older is superseded before it.
          if (Date.parse(a.timestamp) <= since) { reached = true; break; }
        }
        after = res.nextAfter;
        more = after !== undefined;
      }
      if (!reached && more) problems.push("there are more updates than were read");
      if (updates.length === 0) problems.push("GitHub lists no update of the branch");
      if (updates.some((u, i) => i > 0 && updates[i - 1]!.before !== u.after)) problems.push("the updates do not follow one another");
      if (updates.length > 0 && !updates.some((u) => u.after === head)) problems.push("the branch's head is not among the updates");
      const versions: { commit: string; landedAt: string | null; type: string | null }[] = updates.map((u) => ({ commit: u.after, landedAt: u.landedAt, type: u.type }));
      const oldest = updates.at(-1);
      // The whole history was read and none is as old as `since`: what the oldest update replaced was in force then.
      if (!reached && !more && oldest !== undefined && oldest.before !== ZERO_SHA) versions.push({ commit: oldest.before, landedAt: null, type: null });
      if (versions.length > MAX_BRANCH_VERSIONS) problems.push(`there are more than ${MAX_BRANCH_VERSIONS} versions`);
      const kept = versions.slice(0, MAX_BRANCH_VERSIONS);
      const items: { commit: string; landedAt: string | null; type: string | null; pathSha?: string | null }[] = [];
      let rateLimit = headOf.rateLimit;
      for (let i = 0; i < kept.length; i += VERSIONS_PER_QUERY) {
        const slice = kept.slice(i, i + VERSIONS_PER_QUERY);
        if (input.path === undefined) { items.push(...slice); continue; }
        const path = input.path;
        const declared = slice.map((_, k) => `$c${k}: String!, $p${k}: String!`).join(", ");
        const fields = slice.map((_, k) => `c${k}: object(expression: $c${k}) { oid } p${k}: object(expression: $p${k}) { oid }`).join(" ");
        const res = await githubGraphql<{ repository: Record<string, { oid?: string } | null> | null }>(client, `query($owner: String!, $name: String!, ${declared}) { repository(owner: $owner, name: $name) { ${fields} } }`, {
          owner: input.owner,
          name: input.repo,
          ...Object.fromEntries(slice.flatMap((v, k) => [[`c${k}`, v.commit], [`p${k}`, `${v.commit}:${path}`]])),
        });
        rateLimit = res.rateLimit;
        slice.forEach((v, k) => {
          if (res.data.repository?.[`c${k}`]?.oid !== v.commit) problems.push(`commit ${v.commit.slice(0, 12)} could not be read`);
          items.push({ ...v, pathSha: res.data.repository?.[`p${k}`]?.oid ?? null });
        });
      }
      const complete = problems.length === 0;
      return {
        summary: `${input.branch} had ${items.length} version(s) since ${input.since}${complete ? "" : `; the list is not complete: ${problems.slice(0, 3).join("; ")}`}`,
        github: { head, items, page: { complete, pagesFetched, ...(complete ? {} : { problems: [...new Set(problems)].slice(0, 10) }) }, rateLimit },
      };
    });
  },
});

interface PullActivityInput extends RepoInput {
  numbers: number[];
  label?: string;
  authorComments?: boolean;
  events?: boolean;
}

/**
 * What happened on up to {@link MAX_ACTIVITY_PULLS} pull requests, in one GraphQL query (docs/design-executors.md). With `label`: when that
 * label was last set on each (`labeledAt`), and the reviews posted on its current head, each with the opening of its body. With
 * `authorComments`: the newest comments the pull request's own author wrote, in the conversation or in a review thread, by id and time,
 * without their text; an empty one, and one GraphLoom wrote, is left out. With `events`: the newest reviews, comments, thread comments and
 * commits of anyone, by id, account and time, with the GraphLoom markers each text carries, and no text but a review's first line. At least
 * one of the three is asked for.
 */
export const listPullActivity = defineExecutor<PullActivityInput, JobOutput>({
  id: "graphloom.github/list-pull-activity",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["numbers"],
    {
      numbers: { type: "array", minItems: 1, maxItems: MAX_ACTIVITY_PULLS, uniqueItems: true, items: NUMBER },
      label: { type: "string", minLength: 1, maxLength: 100, description: "Also say when this label was last set (labeledAt), and list the reviews posted on the current head (headReviews)." },
      authorComments: { type: "boolean", description: "Also list the newest comments of the pull request's author, without their text." },
      events: { type: "boolean", description: "Also list the newest reviews, comments, thread comments and commits of anyone: who, when and the GraphLoom markers, without the text." },
    },
    { numbers: [1, 2], label: "bug" },
  ),
  inputSchema: (v): v is PullActivityInput => {
    if (!isRepoInput(v)) return false;
    const label = field(v, "label");
    if (label !== undefined && (typeof label !== "string" || label === "" || label.length > 100)) return false;
    const comments = field(v, "authorComments");
    if (comments !== undefined && typeof comments !== "boolean") return false;
    const events = field(v, "events");
    if (events !== undefined && typeof events !== "boolean") return false;
    if (label === undefined && comments !== true && events !== true) return false;
    const numbers = field(v, "numbers");
    return Array.isArray(numbers) && numbers.length > 0 && numbers.length <= MAX_ACTIVITY_PULLS && numbers.every(isPositiveInt) && new Set(numbers).size === numbers.length;
  },
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, numbers: [...input.numbers], ...(input.label !== undefined ? { label: input.label } : {}), ...(input.authorComments === true ? { authorComments: true } : {}), ...(input.events === true ? { events: true } : {}) };
    return runRead(ctx, "list-pull-activity", query, async (client) => {
      const { items, rateLimit } = await readPullActivity(client, query);
      return { summary: `read the activity of ${items.length} pull request(s)`, github: { items, page: { pagesFetched: 1, complete: true }, rateLimit } };
    });
  },
});

interface QueueHistoryInput extends RepoInput {
  numbers: number[];
  base?: string;
  maxPages?: number;
}

/**
 * What happened to up to {@link MAX_QUEUE_PULLS} pull requests in their base branch's merge queue (docs/design-pr-maintain.md §19):
 * per pull request its state and head, its entry when it is queued now, and every addition to and removal from the queue, oldest
 * first (`added`, `removed` with GitHub's `reason` as it is spelled there and the queue's commit `beforeCommit`, whose sha is the
 * `head_sha` of the queue's workflow runs). GitHub names no head on those events, so each item carries when its current head
 * appeared (`headSince`: the earliest sign of it, `headSetAt`: when the branch last came to it): an entry added before that is of
 * an older head. A pull request's `complete` is false when older events were not read. With `base`, that branch's queue too: its
 * entries in order and who added each. One GraphQL query, and up to `maxPages` in all while a pull request has older events.
 */
export const listQueueHistory = defineExecutor<QueueHistoryInput, JobOutput>({
  id: "graphloom.github/list-queue-history",
  version: GITHUB_EXECUTOR_VERSION,
  effect: "read",
  capabilities: ["network:github"],
  ...readShape(
    ["numbers"],
    {
      numbers: { type: "array", minItems: 1, maxItems: MAX_QUEUE_PULLS, uniqueItems: true, items: NUMBER },
      base: { type: "string", pattern: "^[A-Za-z0-9_.\\/-]{1,255}$", description: "Also return this branch's merge queue." },
      maxPages: { ...PAGE_PROPERTIES.maxPages, description: "GraphQL queries this read may send; 1 when absent. A query holds the newest 100 events of each pull request, a further one the next older 100 of one of them." },
    },
    { numbers: [1, 2], base: "main" },
  ),
  inputSchema: (v): v is QueueHistoryInput => {
    if (!isRepoInput(v) || !isPageInput({ maxPages: field(v, "maxPages") })) return false;
    const base = field(v, "base");
    if (base !== undefined && (typeof base !== "string" || !/^[A-Za-z0-9_.\/-]{1,255}$/.test(base) || base.includes(".."))) return false;
    const numbers = field(v, "numbers");
    return Array.isArray(numbers) && numbers.length > 0 && numbers.length <= MAX_QUEUE_PULLS && numbers.every(isPositiveInt) && new Set(numbers).size === numbers.length;
  },
  async execute(input, ctx) {
    const query = { owner: input.owner, repo: input.repo, numbers: [...input.numbers], ...(input.base !== undefined ? { base: input.base } : {}) };
    return runRead(ctx, "list-queue-history", query, async (client) => {
      const read = await readQueuePulls(client, { ...query, maxPages: input.maxPages ?? 1 });
      const missing = read.pulls.findIndex((p) => p === null);
      if (missing >= 0) throw new GitHubHttpError(`GitHub GraphQL returned 404: no pull request #${input.numbers[missing]} in ${input.owner}/${input.repo}`, 404);
      const items = read.pulls.flatMap((p) => {
        if (p === null) return [];
        const { nodeId: _nodeId, mergeCommit: _mergeCommit, ...item } = p;
        return [item];
      });
      const complete = items.every((i) => i.complete);
      return {
        summary: `read the merge queue history of ${items.length} pull request(s)${complete ? "" : "; older events of some were not read"}${read.queue !== undefined ? `; ${read.queue.enabled ? `${read.queue.total} queued on ${read.queue.base}` : `${read.queue.base} has no merge queue`}` : ""}`,
        github: { items, ...(read.queue !== undefined ? { queue: read.queue } : {}), page: { pagesFetched: read.queries, complete }, rateLimit: read.rateLimit },
      };
    });
  },
});

/** The lines a patch adds and removes (their text without the leading sign), in order, bounded. */
function changedLines(patch: string): { added: string[]; removed: string[] } | undefined {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of patch.replace(/\r/g, "").split("\n")) {
    if (line.startsWith("@@") || line.startsWith("\\")) continue;
    if (line.startsWith("+")) added.push(line.slice(1));
    else if (line.startsWith("-")) removed.push(line.slice(1));
  }
  return added.length + removed.length > COMPARE_LINES_LIMIT ? undefined : { added, removed };
}

export const executors = [
  listIssues,
  listPulls,
  getIssue,
  getPull,
  getViewer,
  getFile,
  listIssueComments,
  listIssueTimeline,
  listIssueClosingPulls,
  listIssueRelations,
  listMilestoneOpenIssues,
  listLabels,
  listMilestones,
  listPullFiles,
  listPullCommits,
  listPullReviews,
  listPullReviewComments,
  listReviewThreads,
  listPullStates,
  listCheckRuns,
  listCheckSuites,
  listCommitStatuses,
  listWorkflowRuns,
  listJobs,
  getJobLog,
  listCommits,
  listReviewDismissals,
  compareCommits,
  getCommit,
  listBranchVersions,
  listQueueHistory,
  listPullActivity,
  createIssueComment,
  createPull,
  createPullReview,
  addLabels,
  removeLabels,
  transitionStageLabel,
  updateIssue,
  approveWorkflowRun,
  rerunFailedJobs,
];

// ---------------------------------------------------------------------------
// Execution helpers

function clientFor(ctx: ExecutorContext, token: string | undefined): GitHubClientOptions {
  return {
    baseUrl: process.env[GITHUB_API_URL_ENV] ?? DEFAULT_GITHUB_API_URL,
    ...(token !== undefined ? { token } : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  };
}

async function writeClient(ctx: ExecutorContext): Promise<GitHubClientOptions | string> {
  const token = await ctx.credentials?.get(GITHUB_CREDENTIAL);
  if (!token) return `GitHub writes require the "${GITHUB_CREDENTIAL}" credential binding`;
  return clientFor(ctx, token);
}

async function runRead(
  ctx: ExecutorContext,
  operation: string,
  query: Record<string, unknown>,
  read: (client: GitHubClientOptions) => Promise<{ summary: string; github: Record<string, unknown> }>,
): Promise<JobOutput> {
  const client = clientFor(ctx, await ctx.credentials?.get(GITHUB_CREDENTIAL));
  const retrievedAt = new Date().toISOString();
  try {
    const { summary, github } = await read(client);
    return {
      status: "ok",
      summary,
      evidence: [evidence(operation, { query, retrievedAt, ...github })],
    };
  } catch (err) {
    // A read changes nothing on GitHub, whatever went wrong.
    return definite(failure(operation, err));
  }
}

/** Every write outcome records its operation, remote target, and idempotency key. */
async function runWrite(
  operation: string,
  target: Record<string, unknown>,
  idempotencyKey: string,
  write: () => Promise<JobOutput>,
): Promise<JobOutput> {
  let out: JobOutput;
  try {
    out = await write();
  } catch (err) {
    // GitHub refused the request (a 4xx or a rate limit): nothing was written, a definite failure a graph may take back.
    out = refusedByGitHub(err) ? definite(failure(operation, err)) : failure(operation, err);
  }
  if (!out.evidence) return out;
  return {
    ...out,
    evidence: out.evidence.map((e) => ({
      ...e,
      payload: { github: { ...e.payload.github, operation, target, idempotencyKey } },
    })),
  };
}

function failure(operation: string, err: unknown): JobOutput {
  if (err instanceof GitHubRateLimitError) {
    return {
      status: "failed",
      summary: err.message,
      evidence: [evidence(operation, { outcome: "rate-limited", rateLimit: err.rateLimit })],
      ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}),
    };
  }
  return failed(errorText(err));
}

function created(summary: string, github: Record<string, unknown>): JobOutput {
  return { status: "ok", summary, evidence: [evidence("write", { outcome: "created", ...github })] };
}

function reconciled(summary: string, github: Record<string, unknown>): JobOutput {
  return { status: "ok", summary, evidence: [evidence("write", { outcome: "reconciled", ...github })] };
}

function updated(summary: string, github: Record<string, unknown>): JobOutput {
  return { status: "ok", summary, evidence: [evidence("write", { outcome: "updated", ...github })] };
}

function ambiguous(summary: string): JobOutput {
  return { status: "failed", summary, evidence: [evidence("write", { outcome: "ambiguous" })] };
}

function failed(summary: string): JobOutput {
  return { status: "failed", summary };
}

/** GitHub answered the request and refused it (a 4xx or a rate limit): nothing it asked for was applied. */
function refusedByGitHub(err: unknown): boolean {
  return err instanceof GitHubRateLimitError || (err instanceof GitHubHttpError && err.status < 500);
}

/** A failure the executor knows changed nothing on GitHub (see JobOutput `effects`). */
function definite(out: JobOutput): JobOutput {
  return out.status === "ok" ? out : { ...out, effects: "none" };
}

function evidence(
  operation: string,
  github: Record<string, unknown>,
): { kind: "other"; payload: { github: Record<string, unknown> } } {
  return { kind: "other", payload: { github: { operation, executor: packageIdentity, ...github } } };
}

function operationMarker(ctx: ExecutorContext, idempotencyKey: string): string {
  return `<!-- graphloom-op: ${ctx.runId}/${idempotencyKey} -->`;
}

type MarkedLookup<T> =
  | { kind: "found"; item: T }
  | { kind: "absent" }
  | { kind: "unknown"; reason: string };

async function findMarked<T>(
  client: GitHubClientOptions,
  listPath: string,
  marker: string,
  bodyOf: (item: T) => string | null | undefined,
): Promise<MarkedLookup<T>> {
  let page: number | undefined = 1;
  for (let fetched = 0; page !== undefined; fetched += 1) {
    if (fetched >= MAX_RECONCILE_PAGES) {
      return {
        kind: "unknown",
        reason: `cannot reconcile: more than ${MAX_RECONCILE_PAGES} pages to scan for the idempotency marker`,
      };
    }
    const res: Awaited<ReturnType<typeof githubRequest<T[]>>> = await githubRequest<T[]>(
      client,
      "GET",
      `${listPath}?per_page=100&page=${page}`,
    );
    const hit = res.data.find((item) => (bodyOf(item) ?? "").includes(marker));
    if (hit) return { kind: "found", item: hit };
    page = res.nextPage;
  }
  return { kind: "absent" };
}

interface PageInput {
  perPage?: number;
  cursor?: string;
  maxPages?: number;
}

async function fetchPages<T, R = T[]>(
  client: GitHubClientOptions,
  listPath: string,
  params: URLSearchParams,
  input: PageInput,
  /** Pick the items out of a response that wraps them (check runs). */
  pick: (data: R) => T[] = (data) => data as unknown as T[],
): Promise<{
  items: T[];
  rateLimit: RateLimitSnapshot;
  page: {
    startCursor: string;
    nextCursor: string | null;
    pagesFetched: number;
    perPage: number;
    complete: boolean;
  };
}> {
  const startPage = input.cursor !== undefined ? Number.parseInt(input.cursor, 10) : 1;
  const maxPages = input.maxPages ?? 1;
  const items: T[] = [];
  let page: number | undefined = startPage;
  let pagesFetched = 0;
  let rateLimit: RateLimitSnapshot = {};
  while (page !== undefined && pagesFetched < maxPages) {
    params.set("page", String(page));
    const res: Awaited<ReturnType<typeof githubRequest<R>>> = await githubRequest<R>(
      client,
      "GET",
      `${listPath}?${params.toString()}`,
    );
    items.push(...pick(res.data));
    rateLimit = res.rateLimit;
    pagesFetched += 1;
    page = res.nextPage;
  }
  return {
    items,
    rateLimit,
    page: {
      startCursor: String(startPage),
      nextCursor: page !== undefined ? String(page) : null,
      pagesFetched,
      perPage: input.perPage ?? 30,
      complete: page === undefined,
    },
  };
}

function summarizeIssue(issue: RawIssue) {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    url: issue.html_url,
    author: issue.user?.login ?? null,
    labels: labelNames(issue),
    milestone: issue.milestone ? { number: issue.milestone.number, title: issue.milestone.title } : null,
    comments: issue.comments ?? 0,
    createdAt: issue.created_at ?? null,
    updatedAt: issue.updated_at ?? null,
    closedAt: issue.closed_at ?? null,
  };
}

function summarizePull(pull: RawPull) {
  return {
    ...summarizeIssue(pull),
    draft: pull.draft ?? false,
    merged: pull.merged_at !== undefined && pull.merged_at !== null,
    // `repository`: the head's or the base's `owner/name`; a head whose fork was deleted has none.
    head: { ref: pull.head?.ref ?? null, sha: pull.head?.sha ?? null, label: pull.head?.label ?? null, repository: pull.head?.repo?.full_name ?? null },
    base: { ref: pull.base?.ref ?? null, sha: pull.base?.sha ?? null, label: pull.base?.label ?? null, repository: pull.base?.repo?.full_name ?? null },
  };
}

/**
 * A `cross-referenced` or `closed` event, bounded to the fields a caller decides on; undefined for any other event.
 * A cross-reference from a pull request names it (number, state, merged, repository, and the head ref when the API
 * exposes it: the timeline's source issue carries none today, so `headRef` is then null), its title (bounded), and
 * `closes`: the issues its title and body close with GitHub's closing keywords (`closingReferences`), read from the
 * whole text, so a mention alone closes nothing; one from a plain issue is reported with `pullRequest: null`.
 * A bare `#N` resolves against the pull request's repository (its URL's when the API names none), never the timeline's.
 */
function summarizeTimelineEvent(e: RawTimelineEvent) {
  if (e.event === "closed") {
    return {
      event: "closed",
      createdAt: e.created_at ?? null,
      actor: e.actor?.login ?? null,
      commitId: e.commit_id ?? null,
      stateReason: e.state_reason ?? null,
    };
  }
  if (e.event === "cross-referenced") {
    const source = e.source?.issue;
    const pull = source?.pull_request;
    return {
      event: "cross-referenced",
      createdAt: e.created_at ?? null,
      actor: e.actor?.login ?? null,
      source:
        source === undefined || source === null || typeof source.number !== "number"
          ? null
          : {
              number: source.number,
              repository: source.repository?.full_name ?? null,
              url: source.html_url ?? null,
              state: source.state ?? null,
              pullRequest:
                pull === undefined || pull === null
                  ? null
                  : {
                      merged: pull.merged_at !== undefined && pull.merged_at !== null,
                      headRef: source.head?.ref ?? null,
                      title: boundTitle(source.title),
                      titleTruncated: (source.title ?? "").length > MAX_TIMELINE_TITLE_CHARS,
                      closes: closingReferences(`${source.title ?? ""}\n${source.body ?? ""}`, source.repository?.full_name ?? repositoryOf(source.html_url), webHost(source.html_url)),
                    },
            },
    };
  }
  return undefined;
}

function labelNames(issue: RawIssue): string[] {
  return (issue.labels ?? [])
    .map((l) => (typeof l === "string" ? l : l.name))
    .filter((n): n is string => typeof n === "string");
}

async function labelExists(client: GitHubClientOptions, input: RepoInput, name: string): Promise<boolean> {
  try {
    await githubRequest<RawLabel>(client, "GET", `/repos/${repoPath(input)}/labels/${encodeURIComponent(name)}`);
    return true;
  } catch (err) {
    if ((err as { status?: unknown }).status === 404) return false;
    throw err;
  }
}

/** Create a repository label; false when a concurrent writer created it first. */
async function createLabel(client: GitHubClientOptions, input: RepoInput, name: string): Promise<boolean> {
  try {
    await githubRequest<RawLabel>(client, "POST", `/repos/${repoPath(input)}/labels`, { name });
    return true;
  } catch (err) {
    if ((err as { status?: unknown }).status === 422 && (await labelExists(client, input, name))) return false;
    throw err;
  }
}

function summarizeReview(review: RawReview) {
  return {
    id: review.id,
    state: review.state ?? null,
    url: review.html_url ?? null,
    commitId: review.commit_id ?? null,
    author: review.user?.login ?? null,
  };
}

function toApiReviewComment(c: ReviewComment) {
  const side = c.side ?? "RIGHT";
  return {
    path: c.path,
    line: c.line,
    side,
    ...(c.startLine !== undefined ? { start_line: c.startLine, start_side: side } : {}),
    body: c.body,
  };
}

/** GitHub stores bodies with CRLF line endings when edited in the browser. */
function normalizeBody(body: string | null | undefined): string {
  return (body ?? "").replace(/\r\n/g, "\n");
}

/** The `owner/repo` a pull request's URL (`https://<host>/<owner>/<repo>/pull/<n>`) names, or undefined. */
function repositoryOf(url: string | null | undefined): string | undefined {
  try {
    const parts = url ? new URL(url).pathname.split("/").filter((p) => p !== "") : [];
    return parts.length >= 4 && (parts[2] === "pull" || parts[2] === "issues") ? `${parts[0]}/${parts[1]}` : undefined;
  } catch {
    return undefined;
  }
}

/** The GitHub web host a pull request's URL is on (`github.com` when it has none): where its issue URLs close issues. */
function webHost(url: string | null | undefined): string {
  try {
    return url ? new URL(url).host : "github.com";
  } catch {
    return "github.com";
  }
}

/** A pull request's title as a timeline event reports it: at most {@link MAX_TIMELINE_TITLE_CHARS} characters. */
function boundTitle(title: string | null | undefined): string | null {
  if (title === null || title === undefined) return null;
  return title.length > MAX_TIMELINE_TITLE_CHARS ? `${title.slice(0, MAX_TIMELINE_TITLE_CHARS)}…` : title;
}

/**
 * Bound a free-text field to {@link MAX_BODY_CHARS} and say so when it was cut, with the original length in characters,
 * so a caller never mistakes a prefix for the whole. A cut never splits a surrogate pair.
 */
function boundText(text: string | null | undefined): { text: string | null; truncated: boolean; length: number } {
  if (text === null || text === undefined) return { text: null, truncated: false, length: 0 };
  if (text.length <= MAX_BODY_CHARS) return { text, truncated: false, length: text.length };
  let end = MAX_BODY_CHARS;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: `${text.slice(0, end)}…`, truncated: true, length: text.length };
}

/** An issue's, pull request's or comment's body as a read reports it: the text, whether it was cut and its whole length. */
function bodyFields(body: string | null | undefined): { body: string | null; bodyTruncated: boolean; bodyLength: number } {
  const bounded = boundText(body);
  return { body: bounded.text, bodyTruncated: bounded.truncated, bodyLength: bounded.length };
}

function repoPath(input: RepoInput): string {
  return `${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readPackageIdentity(): { package: string; version: string } {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { name?: string; version?: string };
    return { package: pkg.name ?? "@graphloom/executor-github", version: pkg.version ?? "unknown" };
  } catch {
    return { package: "@graphloom/executor-github", version: "unknown" };
  }
}

// ---------------------------------------------------------------------------
// Input guards

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

const REF = /^[A-Za-z0-9_.\/:-]{1,255}$/;
const KEY = /^[A-Za-z0-9._:-]{1,100}$/;

function field(v: unknown, key: string): unknown {
  return (v as Record<string, unknown>)[key];
}

function isRepoInput(v: unknown): v is RepoInput {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    typeof field(v, "owner") === "string" &&
    NAME.test(field(v, "owner") as string) &&
    typeof field(v, "repo") === "string" &&
    NAME.test(field(v, "repo") as string)
  );
}

function isWaitInput(v: unknown): boolean {
  const waitMs = field(v, "waitMs");
  const pollMs = field(v, "pollMs");
  return (waitMs === undefined || (isPositiveInt(waitMs) && waitMs <= MAX_RUNS_WAIT_MS)) && (pollMs === undefined || (isPositiveInt(pollMs) && pollMs <= MAX_RUNS_POLL_MS));
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted === true) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

function isPageInput(v: unknown): boolean {
  const perPage = field(v, "perPage");
  const maxPages = field(v, "maxPages");
  const cursor = field(v, "cursor");
  return (
    (perPage === undefined || (isPositiveInt(perPage) && perPage <= 100)) &&
    (maxPages === undefined || (isPositiveInt(maxPages) && maxPages <= MAX_PAGES_PER_CALL)) &&
    (cursor === undefined || (typeof cursor === "string" && /^[1-9][0-9]{0,6}$/.test(cursor)))
  );
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= 65_000;
}

/** A repository-relative file path: no leading slash, and no empty, `.` or `..` segment. */
function isFilePath(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 1_000 && !v.includes("\u0000") && v.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isRef(v: unknown): v is string {
  return typeof v === "string" && REF.test(v);
}

function isIdempotencyKey(v: unknown): v is string {
  return typeof v === "string" && KEY.test(v);
}

function optionalEnum(v: unknown, key: string, allowed: string[]): boolean {
  const value = field(v, key);
  return value === undefined || (typeof value === "string" && allowed.includes(value));
}

function optionalStringArray(v: unknown, key: string): boolean {
  const value = field(v, key);
  return (
    value === undefined ||
    (Array.isArray(value) && value.length <= 20 && value.every((s) => typeof s === "string" && s.length <= 100))
  );
}

function optionalAssignee(v: unknown): boolean {
  const value = field(v, "assignee");
  return value === undefined || (typeof value === "string" && new RegExp(ASSIGNEE_PATTERN).test(value));
}
function optionalRef(v: unknown, key: string): boolean {
  const value = field(v, key);
  return value === undefined || isRef(value);
}

function optionalString(v: unknown, key: string): boolean {
  const value = field(v, key);
  return value === undefined || (typeof value === "string" && value.length <= 65_000);
}

function optionalBoolean(v: unknown, key: string): boolean {
  const value = field(v, key);
  return value === undefined || typeof value === "boolean";
}

function isTitle(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= 256;
}

function isSha(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-f]{7,64}$/.test(v);
}

function isTimestamp(v: unknown): v is string {
  return typeof v === "string" && !Number.isNaN(Date.parse(v));
}

function isLabelList(v: unknown): v is string[] {
  return (
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= 20 &&
    v.every((l) => typeof l === "string" && l.trim().length > 0 && l.length <= 50 && !/[\u0000-\u001f,]/.test(l))
  );
}

function isReviewComments(v: unknown): boolean {
  if (v === undefined) return true;
  return (
    Array.isArray(v) &&
    v.length <= 50 &&
    v.every((c) => {
      if (typeof c !== "object" || c === null) return false;
      const path = field(c, "path");
      const line = field(c, "line");
      const startLine = field(c, "startLine");
      const side = field(c, "side");
      return (
        typeof path === "string" &&
        path.length > 0 &&
        path.length <= 1_000 &&
        !path.startsWith("/") &&
        isPositiveInt(line) &&
        (startLine === undefined || (isPositiveInt(startLine) && startLine < line)) &&
        (side === undefined || side === "LEFT" || side === "RIGHT") &&
        isNonEmptyString(field(c, "body"))
      );
    })
  );
}
