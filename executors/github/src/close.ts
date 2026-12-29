// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom.github/close-pull` (docs/design-pr-intake-review.md §9): closes one pull request (`PATCH /pulls/{n}` with
 * `state: closed`), the intake review's last step for a pull request the maintainer judged invalid. Its own package on its own
 * credential (`github-close`, the runner config's `github.closeTokenEnv`), never the read, write, push, merge or approve token:
 * closing is the one write that ends a contributor's pull request.
 *
 * Before writing it reads the pull request. A merged one is `refused` (there is nothing to close, and a merge is never undone
 * here); one already closed is `reconciled`, nothing written, which makes the call idempotent. No head is compared: the caller's
 * judgment is about the change's purpose, so a pull request whose head moved since is closed all the same. 4xx answers are
 * settled (`refused`, with GitHub's words); an ambiguous failure reads the pull request again, and one found closed there is
 * `closed`, never written a second time.
 */
import { readFileSync } from "node:fs";
import { defineExecutor, jsonSchemaProblem } from "@graphloom/sdk";
import { GITHUB_CLOSE_CREDENTIAL } from "./package.js";
import { DEFAULT_GITHUB_API_URL, GITHUB_API_URL_ENV, GitHubHttpError, GitHubRateLimitError, githubRequest, isAmbiguous, type GitHubClientOptions } from "./client.js";

export const GITHUB_CLOSE_EXECUTOR_VERSION = "1";

export interface ClosePullInput {
  owner: string;
  repo: string;
  number: number;
  idempotencyKey: string;
}

export type CloseOutcome = "closed" | "reconciled" | "refused" | "ambiguous" | "rate-limited";

export type CloseJobOutput = {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: "other"; payload: { github: Record<string, unknown> } }[];
  retryAfterMs?: number;
  /** A failure that wrote nothing, so the graph may try again without recovery. */
  effects?: "none";
};

const NAME = "^[A-Za-z0-9_.-]{1,100}$";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["owner", "repo", "number", "idempotencyKey"],
  properties: {
    owner: { type: "string", pattern: NAME },
    repo: { type: "string", pattern: NAME },
    number: { type: "integer", minimum: 1 },
    idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$" },
  },
};
const KEYS = new Set(Object.keys(SCHEMA.properties));
const extraKey = (v: unknown): string | undefined => (v !== null && typeof v === "object" ? Object.keys(v).find((k) => !KEYS.has(k)) : undefined);

interface RawPull {
  state?: string;
  merged_at?: string | null;
  html_url?: string;
  head?: { sha?: string };
}

const packageIdentity = readPackageIdentity();

export const closePull = defineExecutor<ClosePullInput, CloseJobOutput>({
  id: "graphloom.github/close-pull",
  version: GITHUB_CLOSE_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputShape: {
    schema: SCHEMA,
    example: { owner: "octo", repo: "demo", number: 7, idempotencyKey: "pr-intake-review-octo-demo-7-close" },
  },
  inputProblem: (v) => jsonSchemaProblem(SCHEMA, v) ?? (extraKey(v) !== undefined ? `${extraKey(v)} is not an input of close-pull` : undefined),
  inputSchema: (v): v is ClosePullInput => jsonSchemaProblem(SCHEMA, v) === undefined && extraKey(v) === undefined,
  async execute(input, ctx) {
    const target = { pull: { owner: input.owner, repo: input.repo, number: input.number }, idempotencyKey: input.idempotencyKey };
    const out = (status: CloseJobOutput["status"], summary: string, outcome: CloseOutcome, extra: Record<string, unknown> = {}): CloseJobOutput => ({
      status,
      summary,
      evidence: [{ kind: "other", payload: { github: { operation: "close-pull", executor: packageIdentity, outcome, ...target, ...extra } } }],
    });
    const token = await ctx.credentials?.get(GITHUB_CLOSE_CREDENTIAL);
    if (!token) return { status: "failed", summary: `closing a pull request requires the ${GITHUB_CLOSE_CREDENTIAL} credential: set the runner config's github.closeTokenEnv`, effects: "none" };
    const client: GitHubClientOptions = { baseUrl: process.env[GITHUB_API_URL_ENV] ?? DEFAULT_GITHUB_API_URL, token, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) };
    const pullPath = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}`;
    const rateLimited = (err: GitHubRateLimitError): CloseJobOutput => ({ ...out("failed", `${err.message}; nothing was written`, "rate-limited"), effects: "none", ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}) });
    const read = async (): Promise<RawPull> => (await githubRequest<RawPull>(client, "GET", pullPath)).data;
    const seen = (p: RawPull): Record<string, unknown> => ({ state: p.state ?? null, url: p.html_url ?? null, head: p.head?.sha ?? null });

    for (let attempt = 1; ; attempt += 1) {
      let pull: RawPull;
      try {
        pull = await read();
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return rateLimited(err);
        if (err instanceof GitHubHttpError && (err.status === 403 || err.status === 404)) return out("ok", `closing refused: reading pull request #${input.number}: ${clip(message(err))}; nothing was written`, "refused", { error: clip(message(err)), status: err.status });
        return { status: "failed", summary: `reading pull request #${input.number} before closing it failed: ${clip(message(err))}; nothing was written`, effects: "none" };
      }
      if (pull.merged_at !== undefined && pull.merged_at !== null) return out("ok", `closing refused: pull request #${input.number} is merged; nothing was written`, "refused", { error: "the pull request is merged", ...seen(pull) });
      if (pull.state === "closed") return out("ok", `pull request #${input.number} is already closed; nothing was written`, "reconciled", seen(pull));
      try {
        const res = await githubRequest<RawPull>(client, "PATCH", pullPath, { state: "closed" });
        return out("ok", `closed pull request #${input.number} (${res.data.html_url ?? "closed"})`, "closed", seen(res.data));
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return rateLimited(err);
        const text = message(err);
        // GitHub answered and refused (permission, a locked or protected pull request): settled, never retried.
        if (err instanceof GitHubHttpError && !isAmbiguous(err)) return out("ok", `closing refused: ${clip(text)}; nothing was written`, "refused", { error: clip(text), status: err.status });
        // Unknown whether GitHub took it: the pull request decides before anything is sent again.
        let again: RawPull | undefined;
        let known = true;
        try {
          again = await read();
        } catch {
          known = false;
        }
        if (again?.state === "closed") return out("ok", `closed pull request #${input.number} (read after: ${clip(text)})`, "closed", seen(again));
        if (attempt >= 2 || !known) return out("failed", `closing outcome unknown: ${clip(text)}; a retry reads the pull request first`, "ambiguous", { error: clip(text) });
      }
    }
  },
});

export const executors = [closePull];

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
