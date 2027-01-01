// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom.github/update-pull-branch` (docs/design-executors.md, "the push package"; docs/design-pr-maintain.md §13.4):
 * GitHub's own "Update branch" of a pull request, which brings its head up to date with its base branch on GitHub's
 * side: no code of the pull request runs here, and the author's history is kept. A merge uses
 * `PUT /repos/{o}/{r}/pulls/{n}/update-branch` with `expected_head_sha`; a rebase uses the GraphQL mutation
 * `updatePullRequestBranch` with `expectedHeadOid` and `updateMethod: REBASE` (the REST call has no method). It moves a
 * branch of the head repository, which may be the author's fork, so it is the push package's, on the push token
 * (`github-push`), never the read or write token.
 *
 * Before writing it reads the pull request: not open is `refused`; a head other than `expectedHead` is judged, and
 * nothing is written: an earlier attempt's update (it holds the base's head, and for a merge `expectedHead` too) is
 * `updated`, any other head `superseded`; a head that already contains the base's head is `reconciled`. GitHub applies
 * the write asynchronously (202), so it reads the head again, bounded at 60 s: the update's new head is `updated`; any
 * other new head is `superseded`; no change within the bound is `requested`. A conflict (422), a head that no longer
 * matches (422) and a refusal (403, 404, any other 422; for GraphQL, a permission error) are settled outcomes (status
 * `ok`), never retried. An ambiguous failure (a timeout, a 5xx, a dropped connection, any other GraphQL error) re-reads
 * the head first: a moved head is judged as above, an unchanged one is retried once with the same expected head, which
 * cannot apply twice; still unknown after that, or a moved head that cannot be compared, fails with the outcome
 * `ambiguous`.
 */
import { readFileSync } from "node:fs";
import { defineExecutor, jsonSchemaProblem } from "@graphloom/sdk";
import { GITHUB_PUSH_CREDENTIAL } from "./package.js";
import { DEFAULT_GITHUB_API_URL, GITHUB_API_URL_ENV, GitHubHttpError, GitHubRateLimitError, githubGraphql, githubRequest, isAmbiguous, type GitHubClientOptions } from "./client.js";

export const GITHUB_UPDATE_EXECUTOR_VERSION = "1";
/** Longest the executor waits for GitHub to move the head after accepting the update. */
export const UPDATE_WAIT_MS = 60_000;
/** Between two reads of the head while waiting. */
const POLL_MS = 2_000;

export interface UpdateInput {
  owner: string;
  repo: string;
  number: number;
  expectedHead: string;
  method: "merge" | "rebase";
  idempotencyKey: string;
}

export type UpdateOutcome = "updated" | "requested" | "reconciled" | "superseded" | "conflict" | "refused" | "ambiguous" | "rate-limited";

export type UpdateJobOutput = {
  status: "ok" | "failed" | "conflict";
  summary: string;
  evidence?: { kind: "other"; payload: { github: Record<string, unknown> } }[];
  retryAfterMs?: number;
};

const NAME = "^[A-Za-z0-9_.-]{1,100}$";
const SHA = "^[0-9a-f]{40}$";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["owner", "repo", "number", "expectedHead", "method", "idempotencyKey"],
  properties: {
    owner: { type: "string", pattern: NAME },
    repo: { type: "string", pattern: NAME },
    number: { type: "integer", minimum: 1 },
    expectedHead: { type: "string", pattern: SHA, description: "The head commit the caller read: GitHub updates only a pull request still at it." },
    method: { type: "string", enum: ["merge", "rebase"], description: "merge: a merge commit of the base onto the head; rebase: the head's commits rebased onto the base." },
    idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$" },
  },
};
const KEYS = new Set(Object.keys(SCHEMA.properties));
const extraKey = (v: unknown): string | undefined => (v !== null && typeof v === "object" ? Object.keys(v).find((k) => !KEYS.has(k)) : undefined);

const UPDATE_MUTATION = `mutation($id: ID!, $oid: GitObjectID!) {
  updatePullRequestBranch(input: { pullRequestId: $id, expectedHeadOid: $oid, updateMethod: REBASE }) {
    pullRequest { headRefOid }
  }
}`;

interface RawPull {
  node_id?: string;
  state?: string;
  merged_at?: string | null;
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; repo?: { full_name?: string } | null };
}

const packageIdentity = readPackageIdentity();

export const updatePullBranch = defineExecutor<UpdateInput, UpdateJobOutput>({
  id: "graphloom.github/update-pull-branch",
  version: GITHUB_UPDATE_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputShape: {
    schema: SCHEMA,
    example: { owner: "octo", repo: "demo", number: 7, expectedHead: "a".repeat(40), method: "merge", idempotencyKey: "update-7" },
  },
  inputProblem: (v) => jsonSchemaProblem(SCHEMA, v) ?? (extraKey(v) !== undefined ? `${extraKey(v)} is not an input of update-pull-branch` : undefined),
  inputSchema: (v): v is UpdateInput => jsonSchemaProblem(SCHEMA, v) === undefined && extraKey(v) === undefined,
  async execute(input, ctx) {
    const target = { pull: { owner: input.owner, repo: input.repo, number: input.number }, method: input.method, expectedHead: input.expectedHead, idempotencyKey: input.idempotencyKey };
    const out = (status: UpdateJobOutput["status"], summary: string, outcome: UpdateOutcome, extra: Record<string, unknown> = {}): UpdateJobOutput => ({
      status,
      summary,
      evidence: [{ kind: "other", payload: { github: { operation: "update-pull-branch", executor: packageIdentity, outcome, ...target, ...extra } } }],
    });
    const token = await ctx.credentials?.get(GITHUB_PUSH_CREDENTIAL);
    if (!token) return { status: "failed", summary: `updating a pull request's branch requires the ${GITHUB_PUSH_CREDENTIAL} credential: set the runner config's github.pushTokenEnv` };
    const client: GitHubClientOptions = { baseUrl: process.env[GITHUB_API_URL_ENV] ?? DEFAULT_GITHUB_API_URL, token, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) };
    const repo = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
    const pullPath = `${repo}/pulls/${input.number}`;
    const read = async (): Promise<RawPull> => (await githubRequest<RawPull>(client, "GET", pullPath)).data;
    /** Whether `head`'s history contains `base` (a branch name or a commit): GitHub's compare has nothing of `base` missing. */
    const contains = async (base: string, head: string): Promise<boolean> => {
      const ref = base.split("/").map(encodeURIComponent).join("/");
      const res = await githubRequest<{ behind_by?: number; status?: string }>(client, "GET", `${repo}/compare/${ref}...${head}`);
      return res.data.behind_by === 0 || res.data.status === "ahead" || res.data.status === "identical";
    };

    // Before: the pull request is open, still at the head the caller read, and behind its base.
    let pull: RawPull;
    try {
      pull = await read();
    } catch (err) {
      if (err instanceof GitHubRateLimitError) return { ...out("failed", `${err.message}; nothing was written`, "rate-limited"), ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}) };
      if (err instanceof GitHubHttpError && (err.status === 403 || err.status === 404)) return out("ok", `update refused: reading pull request #${input.number}: ${err.message}; nothing was written`, "refused");
      return { status: "failed", summary: `reading pull request #${input.number} before updating its branch failed: ${message(err)}; nothing was written` };
    }
    if (pull.state !== "open" || (pull.merged_at !== undefined && pull.merged_at !== null)) {
      return out("ok", `update refused: pull request #${input.number} is ${pull.merged_at ? "merged" : (pull.state ?? "not open")}; nothing was written`, "refused");
    }
    const baseRef = pull.base?.ref ?? "";
    /**
     * A head other than `expectedHead`: this update's, or somebody else's. The update's holds the base's head, and for a
     * merge also `expectedHead` (a rebase rewrites the commits); a head that cannot be compared stays unknown. `sent` (0.22.0): GitHub
     * accepted this very job's request; without it an update that looks the same may be an earlier attempt's or another person's.
     */
    const judge = async (newHead: string, how: string, sent = false): Promise<UpdateJobOutput> => {
      let ours: boolean;
      try {
        ours = baseRef !== "" && (await contains(baseRef, newHead)) && (input.method !== "merge" || (await contains(input.expectedHead, newHead)));
      } catch (err) {
        return out("failed", `pull request #${input.number} moved to ${short(newHead)}, and comparing it failed (${clip(message(err))}), so whether it is this update is unknown${how}; a retry reads the head first`, "ambiguous", { newHead });
      }
      return ours
        ? out("ok", `updated pull request #${input.number} with ${baseRef} by ${input.method}: ${short(input.expectedHead)} → ${short(newHead)}${how}`, "updated", { newHead, sent })
        : out("ok", `pull request #${input.number} moved to ${short(newHead)}, which is not this update of ${short(input.expectedHead)}${how}; nothing was written`, "superseded", { newHead });
    };

    // A moved head: an earlier attempt's update that went through (a retry), or somebody else's push; nothing is written.
    if (pull.head?.sha !== input.expectedHead) {
      if (typeof pull.head?.sha !== "string") return out("ok", `pull request #${input.number} has no head commit any more; nothing was written`, "superseded");
      return judge(pull.head.sha, ` (found before writing)`);
    }
    try {
      if (baseRef !== "" && (await contains(baseRef, input.expectedHead))) {
        return out("ok", `pull request #${input.number} at ${short(input.expectedHead)} already contains ${baseRef}'s head; nothing to update`, "reconciled", { newHead: input.expectedHead });
      }
    } catch (err) {
      if (err instanceof GitHubRateLimitError) return { ...out("failed", `${err.message}; nothing was written`, "rate-limited"), ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}) };
      return { status: "failed", summary: `comparing pull request #${input.number} with ${baseRef} failed: ${message(err)}; nothing was written` };
    }

    const deadline = Date.now() + Math.min(UPDATE_WAIT_MS, ctx.timeoutMs !== undefined ? Math.floor((ctx.timeoutMs * 3) / 4) : UPDATE_WAIT_MS);
    const settle = async (immediate?: string): Promise<UpdateJobOutput> => {
      if (immediate !== undefined && immediate !== input.expectedHead) return judge(immediate, "", true);
      for (let first = true; first || Date.now() < deadline; first = false) {
        if (!first) await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), ctx.signal);
        let head: string | undefined;
        try {
          head = (await read()).head?.sha;
        } catch {
          head = undefined;
        }
        if (head !== undefined && head !== input.expectedHead) return judge(head, "", true);
      }
      return out("ok", `GitHub accepted the update of pull request #${input.number} by ${input.method}; its new head was not seen within ${Math.round(UPDATE_WAIT_MS / 1000)} s`, "requested");
    };

    for (let attempt = 1; ; attempt += 1) {
      try {
        if (input.method === "merge") {
          await githubRequest<unknown>(client, "PUT", `${pullPath}/update-branch`, { expected_head_sha: input.expectedHead });
          return await settle();
        }
        if (typeof pull.node_id !== "string" || pull.node_id === "") return out("ok", `update refused: pull request #${input.number} has no node id for GitHub's GraphQL update`, "refused");
        const res = await githubGraphql<{ updatePullRequestBranch?: { pullRequest?: { headRefOid?: string } | null } | null }>(client, UPDATE_MUTATION, { id: pull.node_id, oid: input.expectedHead });
        return await settle(res.data.updatePullRequestBranch?.pullRequest?.headRefOid);
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return { ...out("failed", `${err.message}; nothing was written`, "rate-limited"), ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}) };
        const text = message(err);
        // GraphQL reports every failure as a 400 (a 404 for a missing object): only a conflict, a head mismatch or a
        // permission is definite there; any other GraphQL error may be transient, so it is judged by the head like a 5xx.
        const graphqlUnsettled = input.method === "rebase" && err instanceof GitHubHttpError && err.status === 400 && !/conflict|expected head|head oid|headoid|forbidden|not accessible|permission|must have|not authorized|does not have/i.test(text);
        if (err instanceof GitHubHttpError && !isAmbiguous(err) && !graphqlUnsettled) {
          if (/merge conflict|conflicts?\b/i.test(text)) return out("ok", `update refused by a conflict: ${clip(text)}; nothing was written`, "conflict", { error: clip(text) });
          if (/expected head|head sha|head oid|headoid/i.test(text)) return out("ok", `pull request #${input.number} is no longer at ${short(input.expectedHead)}: ${clip(text)}; nothing was written`, "superseded", { error: clip(text) });
          return out("ok", `update refused: ${clip(text)}; nothing was written`, "refused", { error: clip(text) });
        }
        if (!isAmbiguous(err) && !graphqlUnsettled) return { status: "failed", summary: `updating pull request #${input.number} failed: ${clip(text)}` };
        // Unknown whether GitHub took it: the head decides before anything is sent again.
        let head: string | undefined;
        try {
          head = (await read()).head?.sha;
        } catch {
          head = undefined;
        }
        if (head !== undefined && head !== input.expectedHead) return judge(head, ` (read after: ${clip(text)})`);
        if (attempt >= 2 || head === undefined) return out("failed", `update outcome unknown: ${clip(text)}; a retry reads the head first`, "ambiguous", { error: clip(text) });
      }
    }
  },
});

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted === true) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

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
