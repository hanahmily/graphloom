// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom.github/enqueue-pull-request` (docs/design-pr-maintain.md §19): adds a pull request at a judged head to its base
 * branch's merge queue, with GraphQL's `enqueuePullRequest` and `expectedHeadOid`, so GitHub itself refuses a head that moved. The
 * queue then tests and merges it; this job waits for neither. It lands a pull request as a merge does, so it is the merge
 * package's, on the merge token (`github-merge`), never the read, write or push token. It never jumps the queue.
 *
 * Before writing it reads the pull request and its queue history: already merged, or queued at that head, is `reconciled`; another
 * head is `superseded`; queued at an older head is `stale-entry` (a push does not take an entry out, and GitHub merges the head
 * that was queued); closed or a draft is `refused`; a base with no queue is `no-queue`, never a direct merge. `lastAddition` binds
 * the write to the history the caller judged: when the pull request was added since, it is `superseded`, so an entry the queue
 * removed meanwhile is judged again and not simply put back. It is compared right before the write, not by GitHub in it: only the
 * head is (`expectedHeadOid`).
 *
 * All of those, and GitHub's own refusals (a typed GraphQL error, a 403), are settled outcomes (status `ok`), never retried. An
 * ambiguous failure (a timeout, a 5xx, a dropped connection, an untyped GraphQL error) re-reads the history: queued at the head, or
 * added and since removed, closed or pushed over, is `enqueued`; untouched is retried once, which cannot add it twice (GitHub refuses a second
 * entry); still unknown fails with the outcome `ambiguous`.
 */
import { readFileSync } from "node:fs";
import { defineExecutor, jsonSchemaProblem } from "@graphloom/sdk";
import { DEFAULT_GITHUB_API_URL, GITHUB_API_URL_ENV, GitHubHttpError, GitHubRateLimitError, githubGraphql, isAmbiguous, type GitHubClientOptions } from "./client.js";
import { GITHUB_MERGE_CREDENTIAL } from "./package.js";
import { QUEUE_ENTRY_FIELDS, queueEntryItem, readQueuePulls, type QueueEntry, type QueuePull, type RawQueueEntry } from "./queue.js";

export const GITHUB_ENQUEUE_EXECUTOR_VERSION = "1";

export interface EnqueueInput {
  owner: string;
  repo: string;
  number: number;
  expectedHead: string;
  /** The id of the newest `added` event the caller read (`list-queue-history`); null when there was none. */
  lastAddition: string | null;
  idempotencyKey: string;
}

export type EnqueueOutcome = "enqueued" | "reconciled" | "superseded" | "stale-entry" | "no-queue" | "refused" | "ambiguous" | "rate-limited";

export type EnqueueJobOutput = {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: "other"; payload: { github: Record<string, unknown> } }[];
  retryAfterMs?: number;
  /** The executor knows it changed nothing on GitHub. */
  effects?: "none";
};

const NAME = "^[A-Za-z0-9_.-]{1,100}$";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["owner", "repo", "number", "expectedHead", "lastAddition", "idempotencyKey"],
  properties: {
    owner: { type: "string", pattern: NAME },
    repo: { type: "string", pattern: NAME },
    number: { type: "integer", minimum: 1 },
    expectedHead: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The head commit the caller read and judged ready: GitHub queues only a pull request still at it." },
    lastAddition: { type: ["string", "null"], minLength: 1, maxLength: 200, description: "The id of the newest `added` event the caller read with list-queue-history, null when there was none: a pull request added to the queue since is left alone." },
    idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$" },
  },
};
const KEYS = new Set(Object.keys(SCHEMA.properties));
/** Why `v` is not this executor's input. The schema check knows no type union, so `lastAddition`'s is checked here. */
function problemOf(v: unknown): string | undefined {
  const problem = jsonSchemaProblem(SCHEMA, v);
  if (problem !== undefined || v === null || typeof v !== "object") return problem;
  const extra = Object.keys(v).find((k) => !KEYS.has(k));
  if (extra !== undefined) return `${extra} is not an input of enqueue-pull-request`;
  const { lastAddition } = v as { lastAddition?: unknown };
  return lastAddition === null || typeof lastAddition === "string" ? undefined : "lastAddition: must be a string or null";
}

const ENQUEUE_MUTATION = `mutation($id: ID!, $oid: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $oid }) {
    mergeQueueEntry { ${QUEUE_ENTRY_FIELDS} }
  }
}`;

/** GraphQL error types that say the token may not do it, and those by which GitHub refuses the request as it stands. */
const PERMISSION_TYPES = new Set(["FORBIDDEN", "INSUFFICIENT_SCOPES", "UNAUTHORIZED", "NOT_FOUND"]);
const REFUSAL_TYPES = new Set([...PERMISSION_TYPES, "UNPROCESSABLE", "STALE_DATA"]);
const PERMISSION_NOTE = "the token of the runner config's github.mergeTokenEnv may lack the permission: GitHub documents that adding to a merge queue needs write access to the repository, and not which token permission enqueuePullRequest needs";

const packageIdentity = readPackageIdentity();

export const enqueuePullRequest = defineExecutor<EnqueueInput, EnqueueJobOutput>({
  id: "graphloom.github/enqueue-pull-request",
  version: GITHUB_ENQUEUE_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputShape: {
    schema: SCHEMA,
    example: { owner: "octo", repo: "demo", number: 7, expectedHead: "a".repeat(40), lastAddition: null, idempotencyKey: "enqueue-7" },
  },
  inputProblem: problemOf,
  inputSchema: (v): v is EnqueueInput => problemOf(v) === undefined,
  async execute(input, ctx) {
    const pullName = `pull request #${input.number}`;
    const target = { pull: { owner: input.owner, repo: input.repo, number: input.number }, expectedHead: input.expectedHead, lastAddition: input.lastAddition, idempotencyKey: input.idempotencyKey };
    const out = (status: EnqueueJobOutput["status"], summary: string, outcome: EnqueueOutcome, extra: Record<string, unknown> = {}): EnqueueJobOutput => ({
      status,
      summary,
      evidence: [{ kind: "other", payload: { github: { operation: "enqueue-pull-request", executor: packageIdentity, outcome, ...target, ...extra } } }],
    });
    const token = await ctx.credentials?.get(GITHUB_MERGE_CREDENTIAL);
    if (!token) return { status: "failed", summary: `adding a pull request to the merge queue requires the ${GITHUB_MERGE_CREDENTIAL} credential: set the runner config's github.mergeTokenEnv`, effects: "none" };
    const client: GitHubClientOptions = { baseUrl: process.env[GITHUB_API_URL_ENV] ?? DEFAULT_GITHUB_API_URL, token, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) };
    const read = async (): Promise<QueuePull | null> => (await readQueuePulls(client, { owner: input.owner, repo: input.repo, numbers: [input.number], maxPages: 1 })).pulls[0] ?? null;
    const rateLimited = (err: GitHubRateLimitError): EnqueueJobOutput => ({ ...out("failed", `${err.message}; nothing was written`, "rate-limited"), ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}), effects: "none" });
    const refused = (err: unknown, what: string): EnqueueJobOutput => {
      const permission = mayNot(err);
      return out("ok", `${what}: ${clip(message(err))}; nothing was written${permission ? `; ${PERMISSION_NOTE}` : ""}`, "refused", { error: clip(message(err)), ...(permission ? { permission: true } : {}) });
    };

    let pull: QueuePull | null;
    try {
      pull = await read();
    } catch (err) {
      if (err instanceof GitHubRateLimitError) return rateLimited(err);
      if (mayNot(err)) return refused(err, `not queued: reading ${pullName}`);
      return { status: "failed", summary: `reading ${pullName} before adding it to the merge queue failed: ${message(err)}; nothing was written`, effects: "none" };
    }

    /** What the pull request's state already settles, with nothing (more) to write; undefined when it can be added. `none`: whether this job wrote. */
    const settled = (p: QueuePull, none = "; nothing was written"): EnqueueJobOutput | undefined => {
      const entry = p.queueEntry;
      if (p.state === "merged") return out("ok", `${pullName} is already merged${p.mergeCommit !== null ? ` as ${short(p.mergeCommit)}` : ""}${none}`, "reconciled", { merged: true, mergeCommit: p.mergeCommit });
      if (p.state !== "open") return out("ok", `not queued: ${pullName} is closed${none}`, "refused");
      if (p.headSha !== input.expectedHead) return out("ok", `${pullName} is at ${short(p.headSha ?? "")}, not the ${short(input.expectedHead)} that was judged${none}`, "superseded", { head: p.headSha, entry });
      if (entry !== null && entry.atHead === true) return out("ok", `${pullName} is already in the merge queue at ${short(input.expectedHead)}${place(entry)}${none}`, "reconciled", { merged: false, entry });
      if (entry !== null) return out("ok", `${pullName} is in the merge queue${place(entry)}, ${entry.atHead === false ? `with a head older than ${short(input.expectedHead)}: GitHub merges the head that was queued` : `and GitHub does not say whether at ${short(input.expectedHead)}`}${none}`, "stale-entry", { entry });
      if (p.draft) return out("ok", `not queued: ${pullName} is a draft${none}`, "refused");
      if (!p.mergeQueueEnabled) return out("ok", `not queued: ${p.baseRef ?? "its base branch"} has no merge queue${none}`, "no-queue", { base: p.baseRef });
      if (lastAdded(p) !== input.lastAddition) return out("ok", `${pullName} was added to the merge queue and removed again since its queue history was judged${none}`, "superseded", { head: p.headSha, newestAddition: lastAdded(p) });
      return undefined;
    };

    if (pull === null) return out("ok", `not queued: there is no ${pullName} in ${input.owner}/${input.repo}; nothing was written`, "refused");
    const before = settled(pull);
    if (before !== undefined) return before;
    if (pull.nodeId === null) return out("ok", `not queued: ${pullName} has no node id for GitHub's GraphQL; nothing was written`, "refused");

    const enqueued = (entry: QueueEntry | null, note = ""): EnqueueJobOutput => out("ok", `added ${pullName} at ${short(input.expectedHead)} to the merge queue of ${pull.baseRef ?? "its base branch"}${place(entry)}${note}`, "enqueued", { base: pull.baseRef, entry });
    /** The state read after a write whose answer did not settle it; undefined when the pull request is untouched, so not added. */
    const after = (p: QueuePull, why: string): EnqueueJobOutput | undefined => {
      const added = p.events.filter((e) => e.event === "added").at(-1);
      const entry = p.queueEntry !== null && p.queueEntry.atHead !== false ? p.queueEntry : null;
      const here = p.headSha === input.expectedHead;
      // An addition since the one judged is this write's, whatever happened to the pull request after it, unless it is known to be of a later head.
      const mine = added !== undefined && added.id !== input.lastAddition && (here || p.headSetAt === null || added.createdAt === null || Date.parse(added.createdAt) < Date.parse(p.headSetAt));
      if (mine || (here && p.state === "open" && entry !== null)) {
        const since = p.state !== "open" ? `; the pull request is ${p.state} now` : !here ? `; it is at ${short(p.headSha ?? "")} now` : entry === null ? "; the queue has removed it again" : "";
        return enqueued(p.queueEntry, `${since} (read after: ${why})`);
      }
      return settled(p, `; whether this job had added it is not recorded (${why})`);
    };

    for (let attempt = 1; ; attempt += 1) {
      let failure: unknown;
      try {
        const res = await githubGraphql<{ enqueuePullRequest?: { mergeQueueEntry?: RawQueueEntry | null } | null }>(client, ENQUEUE_MUTATION, { id: pull.nodeId, oid: input.expectedHead });
        const entry = queueEntryItem(res.data.enqueuePullRequest?.mergeQueueEntry);
        if (entry !== null) return enqueued(entry);
        failure = new Error("GitHub accepted the request and named no queue entry");
      } catch (err) {
        failure = err;
      }
      // A first attempt GitHub refused outright wrote nothing; after an unknown one, the re-read below found the pull request untouched.
      if (failure instanceof GitHubRateLimitError) return attempt === 1 ? rateLimited(failure) : { ...out("failed", `${failure.message}; an earlier attempt's outcome is unknown: a retry reads the merge queue first`, "ambiguous"), ...(failure.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: failure.rateLimit.retryAfterMs } : {}) };
      if (mayNot(failure)) return refused(failure, `not queued: GitHub refused adding ${pullName}`);
      const why = clip(message(failure));
      let now: QueuePull | null = null;
      try {
        now = await read();
      } catch {
        now = null;
      }
      const settledNow = now === null ? undefined : definite(failure) && attempt === 1 ? settled(now) : after(now, why);
      if (settledNow !== undefined) return settledNow;
      if (definite(failure) && (attempt === 1 || now !== null)) return refused(failure, `not queued: GitHub refused adding ${pullName}`);
      if (attempt >= 2 || now === null) return out("failed", `whether ${pullName} was added to the merge queue is unknown: ${why}; a retry reads the queue first`, "ambiguous", { error: why });
    }
  },
});

/** GitHub answered that it will not do this: nothing was applied. */
function definite(err: unknown): boolean {
  if (!(err instanceof GitHubHttpError) || isAmbiguous(err)) return false;
  return err.graphqlTypes === undefined ? true : err.graphqlTypes.some((t) => REFUSAL_TYPES.has(t));
}

/** A definite refusal about who asks, not about the pull request's state. */
function mayNot(err: unknown): boolean {
  if (!definite(err)) return false;
  const { status, graphqlTypes } = err as GitHubHttpError;
  return graphqlTypes === undefined ? status === 401 || status === 403 || status === 404 : graphqlTypes.some((t) => PERMISSION_TYPES.has(t));
}

const lastAdded = (p: QueuePull): string | null => p.events.filter((e) => e.event === "added").at(-1)?.id ?? null;
const place = (e: QueueEntry | null): string => (e === null || e.position === null ? "" : ` (position ${e.position}${e.state !== null ? `, ${e.state}` : ""})`);
const short = (sha: string): string => sha.slice(0, 12);
const clip = (text: string): string => (text.length <= 600 ? text : `${text.slice(0, 599)}…`);
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function readPackageIdentity(): { package: string; version: string } {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name?: string; version?: string };
    return { package: pkg.name ?? "@graphloom/executor-github", version: pkg.version ?? "unknown" };
  } catch {
    return { package: "@graphloom/executor-github", version: "unknown" };
  }
}
