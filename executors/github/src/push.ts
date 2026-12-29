// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * `graphloom.github/push-branch` (docs/design-executors.md, "the push package"): the one executor that pushes. It moves a
 * pull request's own head branch, on the pull request's head repository, to a commit the run already holds, with
 * `--force-with-lease` on the head the caller started from, and nothing else: it refuses a closed or merged pull request,
 * a head branch other than the one the pull request names, the head repository's default branch, the pull request's
 * base branch, and a protected branch. The package is unrestricted (it runs `git`), so it is its own package beside the
 * sandboxed reads and writes, served only with its own credential (`github-push`, the runner config's
 * `github.pushTokenEnv`). The token travels to git through a credential helper that reads it from the child's
 * environment, never through argv or a URL.
 *
 * Reconciliation: the remote head is read before the push (already at the commit: done; moved off the lease: lost, never
 * a push) and again after a failed push, so an unknown outcome is settled by what the remote holds before any retry. A
 * lost lease is a settled outcome, not a failure: nothing changed on the remote, so the job reports `ok` with the outcome
 * `lease-lost` and the head it found, and the graph decides (pr-maintain ends the run superseded). A refused, rejected or
 * unknown push fails.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineExecutor, jsonSchemaProblem, type ExecutorContext } from "@graphloom/sdk";
import { GITHUB_GIT_URL_ENV, GITHUB_PUSH_CREDENTIAL } from "./package.js";
import { DEFAULT_GITHUB_API_URL, GITHUB_API_URL_ENV, GitHubHttpError, GitHubRateLimitError, githubRequest, type GitHubClientOptions } from "./client.js";
import { updatePullBranch } from "./update.js";

export const GITHUB_PUSH_EXECUTOR_VERSION = "1";
/** Longest a single git command may take. */
const GIT_TIMEOUT_MS = 120_000;

interface PushInput {
  owner: string;
  repo: string;
  number: number;
  headRef: string;
  expectedHead: string;
  commit: string;
  idempotencyKey: string;
}

type Outcome = "pushed" | "reconciled" | "lease-lost" | "refused" | "rejected" | "ambiguous";

type JobOutput = {
  status: "ok" | "failed" | "conflict";
  summary: string;
  /** `none` on a failure that changed nothing on the remote (a refusal, a rejected push): the caller's `onFailure: "return"` takes it as definite. */
  effects?: "none";
  evidence?: { kind: "other"; payload: { github: Record<string, unknown> } }[];
  retryAfterMs?: number;
};

const NAME = "^[A-Za-z0-9_.-]{1,100}$";
const SHA = "^[0-9a-f]{40}$";
/** A plain branch name: no leading `-`, no `..`, no `@{`, no trailing `/` or `.lock`. */
const BRANCH = "^[A-Za-z0-9_][A-Za-z0-9_./-]{0,254}$";
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["owner", "repo", "number", "headRef", "expectedHead", "commit", "idempotencyKey"],
  properties: {
    owner: { type: "string", pattern: NAME },
    repo: { type: "string", pattern: NAME },
    number: { type: "integer", minimum: 1 },
    headRef: { type: "string", pattern: BRANCH, description: "The pull request's head branch; the only branch this pushes to." },
    expectedHead: { type: "string", pattern: SHA, description: "The head commit the caller started from: the lease." },
    commit: { type: "string", pattern: SHA, description: "The commit, in the run's repository, the head branch is moved to." },
    idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$" },
  },
};

const KEYS = new Set(Object.keys(SCHEMA.properties));
const extraKey = (v: unknown): string | undefined => (v !== null && typeof v === "object" ? Object.keys(v).find((k) => !KEYS.has(k)) : undefined);

const isBranch = (v: string): boolean => new RegExp(BRANCH).test(v) && !v.includes("..") && !v.includes("@{") && !v.endsWith("/") && !v.endsWith(".lock") && !v.includes("//");

const packageIdentity = readPackageIdentity();

export const pushBranch = defineExecutor<PushInput, JobOutput>({
  id: "graphloom.github/push-branch",
  version: GITHUB_PUSH_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write", "git:push"],
  inputShape: {
    schema: SCHEMA,
    example: { owner: "octo", repo: "demo", number: 7, headRef: "fix/7", expectedHead: "a".repeat(40), commit: "b".repeat(40), idempotencyKey: "push-7" },
  },
  inputProblem: (v) => jsonSchemaProblem(SCHEMA, v) ?? (extraKey(v) !== undefined ? `${extraKey(v)} is not an input of push-branch` : undefined) ?? (isBranch(String((v as { headRef?: unknown }).headRef)) ? undefined : "headRef is not a plain branch name"),
  inputSchema: (v): v is PushInput => jsonSchemaProblem(SCHEMA, v) === undefined && extraKey(v) === undefined && isBranch((v as PushInput).headRef),
  async execute(input, ctx) {
    const target = { pull: { owner: input.owner, repo: input.repo, number: input.number }, headRef: input.headRef, expectedHead: input.expectedHead, commit: input.commit, idempotencyKey: input.idempotencyKey };
    const token = await ctx.credentials?.get(GITHUB_PUSH_CREDENTIAL);
    if (!token) return { status: "failed", summary: `pushing requires the ${GITHUB_PUSH_CREDENTIAL} credential: set the runner config's github.pushTokenEnv` };
    const client: GitHubClientOptions = { baseUrl: apiUrl(), token, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) };
    const refuse = (why: string, extra: Record<string, unknown> = {}): JobOutput => out("failed", `push refused: ${why}; nothing was pushed`, "refused", { ...target, ...extra });

    // b. The pull request names this branch, on its head repository, and the branch is not one this may never move.
    let headRepository: string;
    try {
      const pull = (await githubRequest<RawPull>(client, "GET", `/repos/${input.owner}/${input.repo}/pulls/${input.number}`)).data;
      if (pull.state !== "open") return refuse(`pull request #${input.number} is ${pull.state ?? "not open"}`);
      if (pull.merged_at !== undefined && pull.merged_at !== null) return refuse(`pull request #${input.number} is merged`);
      const head = pull.head?.repo?.full_name;
      if (typeof head !== "string" || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(head)) return refuse(`pull request #${input.number} has no head repository (its fork was deleted)`);
      headRepository = head;
      if (pull.head?.ref !== input.headRef) return refuse(`pull request #${input.number}'s head branch is ${JSON.stringify(pull.head?.ref ?? null)}, not ${JSON.stringify(input.headRef)}`, { headRepository });
      const base = pull.base?.repo?.full_name ?? `${input.owner}/${input.repo}`;
      if (head.toLowerCase() === base.toLowerCase() && input.headRef === pull.base?.ref) return refuse(`${input.headRef} is the pull request's base branch`, { headRepository });
      const repository = (await githubRequest<{ default_branch?: string }>(client, "GET", `/repos/${head}`)).data;
      if (repository.default_branch === input.headRef) return refuse(`${input.headRef} is ${head}'s default branch`, { headRepository });
      const branch = (await githubRequest<{ protected?: boolean }>(client, "GET", `/repos/${head}/branches/${encodeURIComponent(input.headRef)}`)).data;
      if (branch.protected === true) return refuse(`${input.headRef} is a protected branch of ${head}`, { headRepository });
    } catch (err) {
      if (err instanceof GitHubRateLimitError) {
        return { ...out("failed", err.message, "refused", target), ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}) };
      }
      if (err instanceof GitHubHttpError && err.status === 404) return refuse(`reading the pull request or its head branch: ${err.message}`);
      return { status: "failed", summary: `reading pull request #${input.number} before the push failed: ${message(err)}; nothing was pushed` };
    }
    const full = { ...target, headRepository };

    // c. The commit is the run's.
    const timeoutMs = Math.min(GIT_TIMEOUT_MS, ctx.timeoutMs !== undefined ? Math.floor((ctx.timeoutMs * 3) / 4) : GIT_TIMEOUT_MS);
    const git = (args: string[]) => runGit(ctx, args, token, timeoutMs);
    const present = await git(["cat-file", "-e", `${input.commit}^{commit}`]);
    if (present.code !== 0) return refuse(`commit ${input.commit} is not in the run's repository`, { headRepository });

    // d, f. Read the remote head first.
    const url = `${gitUrl()}/${headRepository}.git`;
    const before = await remoteHead(git, url, input.headRef);
    if ("error" in before) return out("failed", `reading ${headRepository}:${input.headRef} before the push failed: ${before.error}; nothing was pushed`, "refused", { ...full, gitError: before.error });
    if (before.sha === undefined) return refuse(`${headRepository} has no branch ${input.headRef} (branch gone)`, { headRepository });
    if (before.sha === input.commit) return out("ok", `${headRepository}:${input.headRef} is already at ${short(input.commit)}`, "reconciled", { ...full, remoteHead: before.sha });
    if (before.sha !== input.expectedHead) {
      return out("ok", `lease lost: ${headRepository}:${input.headRef} is at ${short(before.sha)}, not ${short(input.expectedHead)} the run started from; nothing was pushed`, "lease-lost", { ...full, remoteHead: before.sha });
    }

    // e. The push, with the lease on the head the run started from.
    const pushed = await git(["push", "--no-verify", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=refs/heads/${input.headRef}:${input.expectedHead}`, url, `${input.commit}:refs/heads/${input.headRef}`]);
    if (pushed.code === 0) return out("ok", `pushed ${short(input.commit)} to ${headRepository}:${input.headRef} (was ${short(input.expectedHead)})`, "pushed", { ...full, remoteHead: input.commit });
    const gitError = clip(pushed.stderr || pushed.stdout || `git push exited ${pushed.code}`);
    const after = await remoteHead(git, url, input.headRef);
    if ("error" in after) return out("failed", `push outcome unknown: ${gitError}; reading the remote head failed (${after.error}); a retry reads the remote head first`, "ambiguous", { ...full, gitError });
    if (after.sha === input.commit) return out("ok", `pushed ${short(input.commit)} to ${headRepository}:${input.headRef} (confirmed by reading the remote head after git reported: ${gitError})`, "reconciled", { ...full, remoteHead: after.sha });
    if (after.sha !== input.expectedHead) {
      return out("ok", `lease lost: ${headRepository}:${input.headRef} moved to ${after.sha === undefined ? "nothing (branch deleted)" : short(after.sha)} during the push; nothing of the run was pushed`, "lease-lost", { ...full, ...(after.sha !== undefined ? { remoteHead: after.sha } : {}), gitError });
    }
    return out("failed", `push rejected: ${gitError}; ${headRepository}:${input.headRef} is still at ${short(input.expectedHead)}`, "rejected", { ...full, remoteHead: after.sha, gitError });
  },
});

interface PublishInput {
  owner: string;
  repo: string;
  branch: string;
  commit: string;
  replaces?: string;
  idempotencyKey: string;
}

type PublishOutcome = Outcome | "created" | "replaced";

const PUBLISH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["owner", "repo", "branch", "commit", "idempotencyKey"],
  properties: {
    owner: { type: "string", pattern: NAME, description: "The owner of the repository the branch is pushed to (the project's, or a fork's)." },
    repo: { type: "string", pattern: NAME },
    branch: { type: "string", pattern: BRANCH, description: "The branch to create; the only ref this pushes." },
    commit: { type: "string", pattern: SHA, description: "The commit, in the run's repository, the branch is set to." },
    replaces: { type: "string", pattern: SHA, description: "The commit the run itself left on the branch earlier: the branch may move only while it stands there." },
    idempotencyKey: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,100}$" },
  },
};
const PUBLISH_KEYS = new Set(Object.keys(PUBLISH_SCHEMA.properties));
const publishExtraKey = (v: unknown): string | undefined => (v !== null && typeof v === "object" ? Object.keys(v).find((k) => !PUBLISH_KEYS.has(k)) : undefined);

/**
 * `graphloom.github/publish-branch`: puts a branch the run made on a repository where none stands, for a pull request the
 * graph then opens. It sets `branch` to `commit` in two cases only: the branch does not exist (the push's lease says so:
 * `--force-with-lease=refs/heads/<branch>:`, an empty expectation), or it stands at `replaces`, the commit this run left
 * there earlier (a delivery made again), which is the push's lease. Every other state is refused and nothing is pushed:
 * a branch that exists and holds anything else, the repository's default branch, a protected branch. It is the push
 * package's sibling: the same unrestricted package, the same `github-push` credential and git runner, and the same
 * reconciliation (the remote is read before the push and again after a failed one, so an unknown outcome is settled by
 * what the remote holds, never by a blind retry).
 */
export const publishBranch = defineExecutor<PublishInput, JobOutput>({
  id: "graphloom.github/publish-branch",
  version: GITHUB_PUSH_EXECUTOR_VERSION,
  effect: "write",
  capabilities: ["network:github", "github:write", "git:push"],
  inputShape: {
    schema: PUBLISH_SCHEMA,
    example: { owner: "octo", repo: "demo", branch: "fix/7", commit: "b".repeat(40), idempotencyKey: "publish-7" },
  },
  inputProblem: (v) => jsonSchemaProblem(PUBLISH_SCHEMA, v) ?? (publishExtraKey(v) !== undefined ? `${publishExtraKey(v)} is not an input of publish-branch` : undefined) ?? (isBranch(String((v as { branch?: unknown }).branch)) ? undefined : "branch is not a plain branch name"),
  inputSchema: (v): v is PublishInput => jsonSchemaProblem(PUBLISH_SCHEMA, v) === undefined && publishExtraKey(v) === undefined && isBranch((v as PublishInput).branch),
  async execute(input, ctx) {
    const repository = `${input.owner}/${input.repo}`;
    const target = { repository, branch: input.branch, commit: input.commit, ...(input.replaces !== undefined ? { replaces: input.replaces } : {}), idempotencyKey: input.idempotencyKey };
    const result = (status: JobOutput["status"], summary: string, outcome: PublishOutcome, extra: Record<string, unknown> = {}): JobOutput =>
      ({ status, summary, evidence: [{ kind: "other", payload: { github: { operation: "publish-branch", executor: packageIdentity, outcome, ...target, ...extra } } }] });
    const refuse = (why: string, extra: Record<string, unknown> = {}): JobOutput => ({ ...result("failed", `publish refused: ${why}; nothing was pushed`, "refused", extra), effects: "none" });
    const token = await ctx.credentials?.get(GITHUB_PUSH_CREDENTIAL);
    if (!token) return { status: "failed", summary: `pushing requires the ${GITHUB_PUSH_CREDENTIAL} credential: set the runner config's github.pushTokenEnv` };
    const client: GitHubClientOptions = { baseUrl: apiUrl(), token, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) };

    // The branch is not one this may never create or move.
    try {
      const info = (await githubRequest<{ default_branch?: string }>(client, "GET", `/repos/${repository}`)).data;
      if (info.default_branch === input.branch) return refuse(`${input.branch} is ${repository}'s default branch`);
      let protectedBranch = false;
      try {
        protectedBranch = (await githubRequest<{ protected?: boolean }>(client, "GET", `/repos/${repository}/branches/${encodeURIComponent(input.branch)}`)).data.protected === true;
      } catch (err) {
        // A branch that does not exist yet is not protected by name (GitHub's own rules still apply to the push).
        if (!(err instanceof GitHubHttpError && err.status === 404)) throw err;
      }
      if (protectedBranch) return refuse(`${input.branch} is a protected branch of ${repository}`);
    } catch (err) {
      if (err instanceof GitHubRateLimitError) {
        // A limit is transient, not a refusal: the graph retries it.
        return { ...result("failed", err.message, "ambiguous"), effects: "none" as const, ...(err.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: err.rateLimit.retryAfterMs } : {}) };
      }
      if (err instanceof GitHubHttpError && err.status === 404) return refuse(`reading ${repository}: ${err.message}`);
      return { status: "failed", summary: `reading ${repository} before the push failed: ${message(err)}; nothing was pushed`, effects: "none" };
    }

    const timeoutMs = Math.min(GIT_TIMEOUT_MS, ctx.timeoutMs !== undefined ? Math.floor((ctx.timeoutMs * 3) / 4) : GIT_TIMEOUT_MS);
    const git = (args: string[]) => runGit(ctx, args, token, timeoutMs);
    const present = await git(["cat-file", "-e", `${input.commit}^{commit}`]);
    if (present.code !== 0) return refuse(`commit ${input.commit} is not in the run's repository`);

    const url = `${gitUrl()}/${repository}.git`;
    const before = await remoteHead(git, url, input.branch);
    // An unreadable remote is no refusal (a reset or a timeout is transient): nothing was pushed, and a retry reads it again.
    if ("error" in before) return { ...result("failed", `reading ${repository}:${input.branch} before the push failed: ${before.error}; nothing was pushed`, "ambiguous", { gitError: before.error }), effects: "none" };
    if (before.sha === input.commit) return result("ok", `${repository}:${input.branch} is already at ${short(input.commit)}`, "reconciled", { remoteHead: before.sha });
    // The lease: absent for a new branch, or the commit the run left there. Anything else is someone else's branch.
    const lease = before.sha === undefined ? "" : before.sha === input.replaces ? before.sha : undefined;
    if (lease === undefined) {
      return refuse(`${repository}:${input.branch} exists at ${short(before.sha!)} and is not the run's own earlier delivery${input.replaces !== undefined ? ` (${short(input.replaces)})` : ""}`, { remoteHead: before.sha });
    }
    const pushed = await git(["push", "--no-verify", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=refs/heads/${input.branch}:${lease}`, url, `${input.commit}:refs/heads/${input.branch}`]);
    const done = lease === "" ? "created" : "replaced";
    const where = lease === "" ? "a new branch" : `was ${short(lease)}`;
    if (pushed.code === 0) return result("ok", `pushed ${short(input.commit)} to ${repository}:${input.branch} (${where})`, done, { remoteHead: input.commit });
    const gitError = clip(pushed.stderr || pushed.stdout || `git push exited ${pushed.code}`);
    const after = await remoteHead(git, url, input.branch);
    if ("error" in after) return result("failed", `push outcome unknown: ${gitError}; reading the remote head failed (${after.error}); a retry reads the remote head first`, "ambiguous", { gitError });
    if (after.sha === input.commit) return result("ok", `pushed ${short(input.commit)} to ${repository}:${input.branch} (confirmed by reading the remote head after git reported: ${gitError})`, "reconciled", { remoteHead: after.sha });
    if (after.sha !== (lease === "" ? undefined : lease)) {
      return { ...result("failed", `publish refused: ${repository}:${input.branch} moved to ${after.sha === undefined ? "nothing (branch deleted)" : short(after.sha)} during the push; nothing of the run was pushed`, "refused", { ...(after.sha !== undefined ? { remoteHead: after.sha } : {}), gitError }), effects: "none" };
    }
    return { ...result("failed", `push rejected: ${gitError}; ${repository}:${input.branch} is unchanged`, "rejected", { ...(after.sha !== undefined ? { remoteHead: after.sha } : {}), gitError }), effects: "none" };
  },
});

export const executors = [pushBranch, publishBranch, updatePullBranch];

// ---------------------------------------------------------------------------

interface RawPull {
  state?: string;
  merged_at?: string | null;
  head?: { ref?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; repo?: { full_name?: string } | null };
}

function out(status: JobOutput["status"], summary: string, outcome: Outcome, github: Record<string, unknown>): JobOutput {
  return { status, summary, evidence: [{ kind: "other", payload: { github: { operation: "push-branch", executor: packageIdentity, outcome, ...github } } }] };
}

function apiUrl(): string {
  return process.env[GITHUB_API_URL_ENV] ?? DEFAULT_GITHUB_API_URL;
}

/** Where git pushes: `GRAPHLOOM_GITHUB_GIT_URL`, else the web host of the API URL (api.github.com → github.com, `<host>/api/v3` → `<host>`). */
export function gitUrl(env: NodeJS.ProcessEnv = process.env): string {
  const set = env[GITHUB_GIT_URL_ENV];
  if (set !== undefined && set !== "") return set.replace(/\/+$/, "");
  const api = (env[GITHUB_API_URL_ENV] ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, "");
  if (/^https:\/\/api\.github\.com$/i.test(api)) return "https://github.com";
  return api.replace(/\/api\/v3$/i, "");
}

/** The variables that would point git at another repository, configuration or prompt. */
const STRIPPED = /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_COMMON_DIR|GIT_CONFIG.*|GIT_ASKPASS|SSH_ASKPASS|GIT_NAMESPACE|GIT_PREFIX|GITHUB_TOKEN|GH_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/;

/** Reads the token from the child's environment only; git asks it with `get`. */
const CREDENTIAL_HELPER = '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GRAPHLOOM_PUSH_TOKEN"; }; f';

function runGit(ctx: ExecutorContext, args: string[], token: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!STRIPPED.test(k)) env[k] = v;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GRAPHLOOM_PUSH_TOKEN = token;
  const argv = ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", `credential.helper=${CREDENTIAL_HELPER}`, ...args];
  return new Promise((resolve) => {
    execFile("git", argv, { cwd: ctx.worktreePath, env, timeout: timeoutMs, maxBuffer: 1024 * 1024, ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) }, (err, stdout, stderr) => {
      if (err === null) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
      const e = err as { code?: unknown; killed?: boolean; message: string };
      const code = typeof e.code === "number" ? e.code : 1;
      const why = e.killed === true ? `git timed out or was stopped (limit ${timeoutMs} ms). ` : typeof e.code === "number" ? "" : `${e.message}. `;
      resolve({ code, stdout: String(stdout), stderr: `${why}${String(stderr)}` });
    });
  });
}

async function remoteHead(git: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>, url: string, branch: string): Promise<{ sha?: string } | { error: string }> {
  const r = await git(["ls-remote", url, `refs/heads/${branch}`]);
  if (r.code !== 0) return { error: clip(r.stderr || `git ls-remote exited ${r.code}`) };
  const line = r.stdout.split("\n").find((l) => l.endsWith(`\trefs/heads/${branch}`));
  const sha = line?.split("\t")[0];
  return sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? { sha } : {};
}

const short = (sha: string): string => sha.slice(0, 12);
const clip = (text: string): string => {
  const t = text.trim().replace(/\s+\n/g, "\n");
  return t.length <= 600 ? t : `${t.slice(0, 599)}…`;
};
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function readPackageIdentity(): { package: string; version: string } {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name?: string; version?: string };
    return { package: pkg.name ?? "@graphloom/executor-github", version: pkg.version ?? "unknown" };
  } catch {
    return { package: "@graphloom/executor-github", version: "unknown" };
  }
}
