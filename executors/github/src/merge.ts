// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom.github/merge-pull-request` (docs/design-pr-maintain.md §14): squash-merges a pull request with the commit
 * message the caller composed. Its own package on its own credential (`github-merge`, the runner config's
 * `github.mergeTokenEnv`), never the read, write or push token: merging is the one irreversible write the graphs make.
 *
 * Before writing it reads the pull request: already merged is `reconciled` (an earlier attempt's merge, or somebody's);
 * closed unmerged or a draft is `refused`; a head other than `expectedHead` is `superseded`. `PUT .../merge` carries
 * `sha: expectedHead`, so GitHub itself refuses (409) a head that moved after the read. 405 (not mergeable: a conflict,
 * checks or reviews GitHub requires) and 422 are settled outcomes (`refused`/`superseded`), never retried. An ambiguous
 * failure (a timeout, a 5xx, a dropped connection) re-reads the pull request: merged is `merged`; still open is retried
 * once, which cannot apply twice (the `sha` guards it); still unknown fails with the outcome `ambiguous`.
 */
import { readFileSync } from "node:fs";
import { defineExecutor, jsonSchemaProblem } from "@graphloom/sdk";
import { enqueuePullRequest } from "./enqueue.js";
import { GITHUB_MERGE_CREDENTIAL } from "./package.js";
import { DEFAULT_GITHUB_API_URL, GITHUB_API_URL_ENV, GitHubHttpError, GitHubRateLimitError, githubRequest, isAmbiguous, type GitHubClientOptions } from "./client.js";

export const GITHUB_MERGE_EXECUTOR_VERSION = "1";
/** GitHub's own bounds on a commit message. */
export const MAX_COMMIT_TITLE = 250;
export const MAX_COMMIT_MESSAGE = 60_000;

export interface MergeInput {
  owner: string;
  repo: string;
  number: number;
  expectedHead: string;
  commitTitle: string;
  commitMessage: string;
  idempotencyKey: string;
}

export type MergeOutcome = "merged" | "reconciled" | "superseded" | "refused" | "ambiguous" | "rate-limited";

export type MergeJobOutput = {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: "other"; payload: { github: Record<string, unknown> } }[];
  retryAfterMs?: number;
};

const NAME = "^[A-Za-z0-9_.-]{1,100}$";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["owner", "repo", "number", "expectedHead", "commitTitle", "commitMessage", "idempotencyKey"],
  properties: {
    owner: { type: "string", pattern: NAME },
    repo: { type: "string", pattern: NAME },
    number: { type: "integer", minimum: 1 },
    expectedHead: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The head commit the caller read and judged merge-ready: GitHub merges only a pull request still at it." },
    commitTitle: { type: "string", minLength: 1, maxLength: MAX_COMMIT_TITLE },
    commitMessage: { type: "string", maxLength: MAX_COMMIT_MESSAGE, description: "The squash commit's body; may be empty." },
    idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$" },
  },
};
const KEYS = new Set(Object.keys(SCHEMA.properties));
const extraKey = (v: unknown): string | undefined => (v !== null && typeof v === "object" ? Object.keys(v).find((k) => !KEYS.has(k)) : undefined);

interface RawPull {
  state?: string;
  draft?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  head?: { sha?: string };
}

const packageIdentity = readPackageIdentity();

export const mergePullRequest = defineExecutor<MergeInput, MergeJobOutput>({
  id: "graphloom.github/merge-pull-request",
  version: GITHUB_MERGE_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputShape: {
    schema: SCHEMA,
    example: { owner: "octo", repo: "demo", number: 7, expectedHead: "a".repeat(40), commitTitle: "fix: x (#7)", commitMessage: "Why and what.", idempotencyKey: "merge-7" },
  },
  inputProblem: (v) => jsonSchemaProblem(SCHEMA, v) ?? (extraKey(v) !== undefined ? `${extraKey(v)} is not an input of merge-pull-request` : undefined),
  inputSchema: (v): v is MergeInput => jsonSchemaProblem(SCHEMA, v) === undefined && extraKey(v) === undefined,
  async execute(input, ctx) {
    const target = { pull: { owner: input.owner, repo: input.repo, number: input.number }, method: "squash", expectedHead: input.expectedHead, idempotencyKey: input.idempotencyKey };
    const out = (status: MergeJobOutput["status"], summary: string, outcome: MergeOutcome, extra: Record<string, unknown> = {}): MergeJobOutput => ({
      status,
      summary,
      evidence: [{ kind: "other", payload: { github: { operation: "merge-pull-request", executor: packageIdentity, outcome, ...target, ...extra } } }],
    });
    const token = await ctx.credentials?.get(GITHUB_MERGE_CREDENTIAL);
    if (!token) return { status: "failed", summary: `merging a pull request requires the ${GITHUB_MERGE_CREDENTIAL} credential: set the runner config's github.mergeTokenEnv` };
    const client: GitHubClientOptions = { baseUrl: process.env[GITHUB_API_URL_ENV] ?? DEFAULT_GITHUB_API_URL, token, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) };
    const pullPath = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}`;
    const read = async (): Promise<RawPull> => (await githubRequest<RawPull>(client, "GET", pullPath)).data;
    const rateLimited = (err: GitHubRateLimitError): MergeJobOutput => ({ ...out("failed", `${err.message}; nothing was written`, "rate-limited"), ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}) });

    let pull: RawPull;
    try {
      pull = await read();
    } catch (err) {
      if (err instanceof GitHubRateLimitError) return rateLimited(err);
      if (err instanceof GitHubHttpError && (err.status === 403 || err.status === 404)) return out("ok", `merge refused: reading pull request #${input.number}: ${err.message}; nothing was written`, "refused");
      return { status: "failed", summary: `reading pull request #${input.number} before merging failed: ${message(err)}; nothing was written` };
    }
    if (pull.merged_at !== undefined && pull.merged_at !== null) {
      return out("ok", `pull request #${input.number} is already merged${pull.merge_commit_sha ? ` as ${short(pull.merge_commit_sha)}` : ""}; nothing was written`, "reconciled", { mergeCommit: pull.merge_commit_sha ?? null });
    }
    if (pull.state !== "open") return out("ok", `merge refused: pull request #${input.number} is ${pull.state ?? "not open"}; nothing was written`, "refused");
    if (pull.draft === true) return out("ok", `merge refused: pull request #${input.number} is a draft; nothing was written`, "refused");
    if (pull.head?.sha !== input.expectedHead) {
      return out("ok", `pull request #${input.number} is at ${short(pull.head?.sha ?? "")}, not the ${short(input.expectedHead)} that was judged merge-ready; nothing was written`, "superseded", { head: pull.head?.sha ?? null });
    }

    for (let attempt = 1; ; attempt += 1) {
      try {
        const res = await githubRequest<{ sha?: string; merged?: boolean; message?: string }>(client, "PUT", `${pullPath}/merge`, {
          merge_method: "squash",
          sha: input.expectedHead,
          commit_title: input.commitTitle,
          commit_message: input.commitMessage,
        });
        if (res.data.merged === false) return out("ok", `merge refused: ${clip(res.data.message ?? "GitHub did not merge it")}; nothing was written`, "refused");
        return out("ok", `squash-merged pull request #${input.number} at ${short(input.expectedHead)}${res.data.sha ? ` as ${short(res.data.sha)}` : ""}`, "merged", { mergeCommit: res.data.sha ?? null });
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return rateLimited(err);
        const text = message(err);
        if (err instanceof GitHubHttpError && !isAmbiguous(err)) {
          // 409: the head moved after the read; 405/422/403/404: GitHub will not merge it as it stands.
          if (err.status === 409 || /head branch was modified|sha/i.test(text)) return out("ok", `pull request #${input.number} moved after it was read: ${clip(text)}; nothing was written`, "superseded", { error: clip(text) });
          return out("ok", `merge refused: ${clip(text)}; nothing was written`, "refused", { error: clip(text), status: err.status });
        }
        // Unknown whether GitHub merged it: the pull request decides before anything is sent again.
        let again: RawPull | undefined;
        try {
          again = await read();
        } catch {
          again = undefined;
        }
        if (again?.merged_at !== undefined && again.merged_at !== null) return out("ok", `squash-merged pull request #${input.number} at ${short(input.expectedHead)} (read after: ${clip(text)})`, "merged", { mergeCommit: again.merge_commit_sha ?? null });
        if (attempt >= 2 || again === undefined) return out("failed", `merge outcome unknown: ${clip(text)}; a retry reads the pull request first`, "ambiguous", { error: clip(text) });
      }
    }
  },
});

/** The merge package's executors: this module is its entry, so the queue's (`enqueue.ts`) is served here too. */
export const executors = [mergePullRequest, enqueuePullRequest];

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
