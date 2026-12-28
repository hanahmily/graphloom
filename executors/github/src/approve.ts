// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom.github/approve-pull` (docs/design-pr-maintain.md §14.6): submits an `APPROVE` review bound to one commit, the
 * automatic re-approval of a pull request whose standing approval a push dismissed. Its own package on its own credential
 * (`github-approve`, the runner config's `github.approveTokenEnv`), never the read, write, push or merge token: an approval
 * is what lets a pull request merge.
 *
 * Before writing it reads the pull request and its reviews. A pull request that is not open is `refused`; a head other than
 * `expectedHead` is `stale` and nothing is written (the caller compared that commit's content; an approval of another one
 * would say more than it verified); an `APPROVED` review already on `expectedHead` that carries this re-approval's marker (and,
 * when the token's account can be read, was given by it) is `reconciled`. The review carries `commit_id: expectedHead`. 4xx
 * answers are settled (`refused`, with GitHub's words); an ambiguous failure reads the reviews again, and a review found
 * there is `approved`, never submitted a second time.
 */
import { readFileSync } from "node:fs";
import { defineExecutor, jsonSchemaProblem } from "@graphloom/sdk";
import { GITHUB_APPROVE_CREDENTIAL } from "./package.js";
import { DEFAULT_GITHUB_API_URL, GITHUB_API_URL_ENV, GitHubHttpError, GitHubRateLimitError, githubRequest, isAmbiguous, type GitHubClientOptions } from "./client.js";

export const GITHUB_APPROVE_EXECUTOR_VERSION = "1";
/** GitHub's own bound on a review's body. */
export const MAX_APPROVE_BODY = 65_536;
/** What every automatic re-approval's body carries, followed by the commit of the approval it re-states: `<!-- graphloom:reapproval of <sha> -->`. */
export const REAPPROVAL_MARKER_PREFIX = "<!-- graphloom:reapproval of ";
const MAX_REVIEW_PAGES = 10;

export interface ApproveInput {
  owner: string;
  repo: string;
  number: number;
  /** The head the caller compared and judged unchanged: the review is given on it, and a pull request at another head is left alone. */
  expectedHead: string;
  /** The commit of the person's approval this one re-states; named in the marker. */
  anchor: string;
  /** What the review says (the comparison made); the marker is added to it. */
  body: string;
  idempotencyKey: string;
}

export type ApproveOutcome = "approved" | "reconciled" | "stale" | "refused" | "ambiguous" | "rate-limited";

export type ApproveJobOutput = {
  status: "ok" | "failed";
  summary: string;
  evidence?: { kind: "other"; payload: { github: Record<string, unknown> } }[];
  retryAfterMs?: number;
};

const NAME = "^[A-Za-z0-9_.-]{1,100}$";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["owner", "repo", "number", "expectedHead", "anchor", "body", "idempotencyKey"],
  properties: {
    owner: { type: "string", pattern: NAME },
    repo: { type: "string", pattern: NAME },
    number: { type: "integer", minimum: 1 },
    expectedHead: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The head commit whose content the caller compared: the approval is given on it, and only a pull request still at it is approved." },
    anchor: { type: "string", pattern: "^[0-9a-f]{40}$", description: "The commit of the person's approval this one re-states." },
    body: { type: "string", minLength: 1, maxLength: 60_000, description: "What the re-approval says; the marker is appended." },
    idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$" },
  },
};
const KEYS = new Set(Object.keys(SCHEMA.properties));
const extraKey = (v: unknown): string | undefined => (v !== null && typeof v === "object" ? Object.keys(v).find((k) => !KEYS.has(k)) : undefined);

interface RawPull {
  state?: string;
  draft?: boolean;
  merged_at?: string | null;
  head?: { sha?: string };
}
interface RawReview {
  id: number;
  state?: string;
  commit_id?: string;
  body?: string | null;
  html_url?: string;
  user?: { login?: string } | null;
}

const packageIdentity = readPackageIdentity();

export const approvePull = defineExecutor<ApproveInput, ApproveJobOutput>({
  id: "graphloom.github/approve-pull",
  version: GITHUB_APPROVE_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write"],
  inputShape: {
    schema: SCHEMA,
    example: { owner: "octo", repo: "demo", number: 7, expectedHead: "b".repeat(40), anchor: "a".repeat(40), body: "Automatic re-approval: the change is the one approved.", idempotencyKey: "reapprove-7" },
  },
  inputProblem: (v) => jsonSchemaProblem(SCHEMA, v) ?? (extraKey(v) !== undefined ? `${extraKey(v)} is not an input of approve-pull` : undefined),
  inputSchema: (v): v is ApproveInput => jsonSchemaProblem(SCHEMA, v) === undefined && extraKey(v) === undefined,
  async execute(input, ctx) {
    const marker = `${REAPPROVAL_MARKER_PREFIX}${input.anchor} -->`;
    const target = { pull: { owner: input.owner, repo: input.repo, number: input.number }, event: "APPROVE", expectedHead: input.expectedHead, anchor: input.anchor, idempotencyKey: input.idempotencyKey };
    const out = (status: ApproveJobOutput["status"], summary: string, outcome: ApproveOutcome, extra: Record<string, unknown> = {}): ApproveJobOutput => ({
      status,
      summary,
      evidence: [{ kind: "other", payload: { github: { operation: "approve-pull", executor: packageIdentity, outcome, ...target, ...extra } } }],
    });
    const token = await ctx.credentials?.get(GITHUB_APPROVE_CREDENTIAL);
    if (!token) return { status: "failed", summary: `approving a pull request requires the ${GITHUB_APPROVE_CREDENTIAL} credential: set the runner config's github.approveTokenEnv` };
    const client: GitHubClientOptions = { baseUrl: process.env[GITHUB_API_URL_ENV] ?? DEFAULT_GITHUB_API_URL, token, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) };
    const pullPath = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls/${input.number}`;
    const rateLimited = (err: GitHubRateLimitError): ApproveJobOutput => ({ ...out("failed", `${err.message}; nothing was written`, "rate-limited"), ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}) });

    // The token's own account, so a marked approval of somebody else's is not taken for this one's; unknown (an app's token) matches on the marker alone.
    let viewer: string | undefined;
    try {
      viewer = (await githubRequest<{ login?: string }>(client, "GET", "/user")).data.login;
    } catch (err) {
      if (err instanceof GitHubRateLimitError) return rateLimited(err);
      viewer = undefined;
    }
    const ours = (r: RawReview): boolean => r.state === "APPROVED" && r.commit_id === input.expectedHead && (r.body ?? "").includes(marker) && (viewer === undefined || (r.user?.login ?? "").toLowerCase() === viewer.toLowerCase());
    const all = async (): Promise<RawReview[]> => {
      const found: RawReview[] = [];
      for (let page = 1, more = true; more; page += 1) {
        if (page > MAX_REVIEW_PAGES) throw new Error(`more than ${MAX_REVIEW_PAGES} pages of reviews to scan`);
        const res = await githubRequest<RawReview[]>(client, "GET", `${pullPath}/reviews?per_page=100&page=${page}`);
        found.push(...res.data);
        more = res.nextPage !== undefined;
      }
      return found;
    };
    const find = async (): Promise<RawReview | undefined> => (await all()).find(ours);
    /** The reviewers whose latest decision (an approval, a request for changes or a dismissal; comments are not decisions) is a request for changes. */
    const blockers = (reviews: readonly RawReview[]): string[] => {
      const latest = new Map<string, string | undefined>();
      for (const r of reviews) {
        if (r.state !== "APPROVED" && r.state !== "CHANGES_REQUESTED" && r.state !== "DISMISSED") continue;
        latest.set(r.user?.login ?? "?", r.state);
      }
      return [...latest].filter(([, state]) => state === "CHANGES_REQUESTED").map(([login]) => login);
    };
    const review = (r: RawReview): Record<string, unknown> => ({ review: { id: r.id, state: r.state ?? null, url: r.html_url ?? null, commitId: r.commit_id ?? null, author: r.user?.login ?? null } });

    for (let attempt = 1; ; attempt += 1) {
      let pull: RawPull;
      let existing: RawReview | undefined;
      let blocking: string[];
      try {
        pull = (await githubRequest<RawPull>(client, "GET", pullPath)).data;
        const reviews = await all();
        existing = reviews.find(ours);
        blocking = blockers(reviews);
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return rateLimited(err);
        if (err instanceof GitHubHttpError && (err.status === 403 || err.status === 404)) return out("ok", `approval refused: reading pull request #${input.number}: ${clip(message(err))}; nothing was written`, "refused", { error: clip(message(err)), status: err.status });
        return { status: "failed", summary: `reading pull request #${input.number} before approving failed: ${clip(message(err))}; nothing was written` };
      }
      if (existing !== undefined) return out("ok", `pull request #${input.number} already carries this re-approval on ${short(input.expectedHead)}; nothing was written`, "reconciled", review(existing));
      if (pull.merged_at !== undefined && pull.merged_at !== null) return out("ok", `approval refused: pull request #${input.number} is merged; nothing was written`, "refused");
      if (pull.state !== "open") return out("ok", `approval refused: pull request #${input.number} is ${pull.state ?? "not open"}; nothing was written`, "refused");
      if (blocking.length > 0) return out("ok", `approval refused: ${blocking.slice(0, 3).join(", ")} requested changes after the decision this was based on; nothing was written`, "refused");
      if (pull.head?.sha !== input.expectedHead) {
        return out("ok", `pull request #${input.number} is at ${short(pull.head?.sha ?? "")}, not the ${short(input.expectedHead)} whose content was compared; nothing was written`, "stale", { head: pull.head?.sha ?? null });
      }
      try {
        const res = await githubRequest<RawReview>(client, "POST", `${pullPath}/reviews`, { event: "APPROVE", commit_id: input.expectedHead, body: `${input.body}\n\n${marker}` });
        return out("ok", `approved pull request #${input.number} at ${short(input.expectedHead)} (${res.data.html_url ?? "review submitted"})`, "approved", review(res.data));
      } catch (err) {
        if (err instanceof GitHubRateLimitError) return rateLimited(err);
        const text = message(err);
        // GitHub answered and refused (own pull request, protection, a stale commit, missing permission): settled, never retried.
        if (err instanceof GitHubHttpError && !isAmbiguous(err)) return out("ok", `approval refused: ${clip(text)}; nothing was written`, "refused", { error: clip(text), status: err.status });
        // Unknown whether GitHub took it: the reviews decide before anything is sent again.
        let again: RawReview | undefined;
        let known = true;
        try {
          again = await find();
        } catch {
          known = false;
        }
        if (again !== undefined) return out("ok", `approved pull request #${input.number} at ${short(input.expectedHead)} (read after: ${clip(text)})`, "approved", review(again));
        if (attempt >= 2 || !known) return out("failed", `approval outcome unknown: ${clip(text)}; a retry reads the reviews first`, "ambiguous", { error: clip(text) });
      }
    }
  },
});

export const executors = [approvePull];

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
