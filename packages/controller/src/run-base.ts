// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * A run's base commit (docs/design-run-hub.md §3.5): the remote's default branch
 * at its current head, fetched at intake, or the clone's checked-out `HEAD`.
 *
 * The fetch runs in the process that intakes the task (the hub for a hub
 * submission or a loop's start, the CLI for `graphloom run`), never in a
 * confined job, with the operator's own git configuration and credentials as
 * that process has them. It only adds objects and moves the remote-tracking ref
 * `refs/remotes/<remote>/<branch>`: the clone's working tree, index and local
 * branches are never touched, and nothing is pushed. Hooks, fsmonitor and
 * automatic gc are off, and git never prompts.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RunBase } from "@graphloom/sdk";
import { IntakeError } from "./intake-error.js";

const execFileAsync = promisify(execFile);

/** Where a task's base comes from when it names no `base:`: `remote` fetches, `local` takes the clone's `HEAD`. */
export type BaseSource = "remote" | "local";

/** How long one git network command (the fetch, an `ls-remote`) may take. */
export const BASE_FETCH_TIMEOUT_MS = 120_000;

/** Git configuration for every command here: no hook, fsmonitor, gc, maintenance or submodule fetch runs in the operator's clone. */
export const QUIET_GIT = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
  "-c", "fetch.recurseSubmodules=false",
];

/** Variables that would point git at another repository, index or object store than the clone's. */
const LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];

export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of LOCATION_VARIABLES) delete out[name];
  return out;
}

export interface GitRunner {
  (repoPath: string, args: string[], options?: { timeoutMs?: number }): Promise<string>;
}

const defaultGit = (env: NodeJS.ProcessEnv): GitRunner => async (repoPath, args, options) => {
  const { stdout } = await execFileAsync("git", [...QUIET_GIT, ...args], {
    cwd: repoPath, env: gitEnv(env), encoding: "utf8", maxBuffer: 1024 * 1024,
    ...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs, killSignal: "SIGKILL" as const } : {}),
  });
  return stdout;
};

/** git's own words for a failure, on one bounded line. */
function gitError(error: unknown): string {
  const failure = error as { stderr?: string; message?: string; killed?: boolean; signal?: string };
  if (failure.killed === true || failure.signal === "SIGKILL") return `git did not finish within ${BASE_FETCH_TIMEOUT_MS / 1000}s`;
  const text = (failure.stderr ?? "").trim() || (failure.message ?? String(error));
  return text.replace(/\s+/g, " ").trim().slice(0, 600);
}

async function quiet(git: GitRunner, repoPath: string, args: string[]): Promise<string | undefined> {
  try { return (await git(repoPath, args)).trim(); } catch { return undefined; }
}

/**
 * The remote a base is fetched from: the remote the checked-out branch tracks,
 * else `origin`, else the only remote. Undefined when the clone has no remote.
 */
async function defaultRemote(git: GitRunner, repoPath: string): Promise<string | undefined> {
  const remotes = (await quiet(git, repoPath, ["remote"]) ?? "").split("\n").map((r) => r.trim()).filter((r) => r !== "");
  if (remotes.length === 0) return undefined;
  const branch = await quiet(git, repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch !== undefined && branch !== "") {
    const tracked = await quiet(git, repoPath, ["config", "--get", `branch.${branch}.remote`]);
    if (tracked !== undefined && remotes.includes(tracked)) return tracked;
  }
  if (remotes.includes("origin")) return "origin";
  if (remotes.length === 1) return remotes[0];
  throw new IntakeError(`cannot tell which remote of ${repoPath} to start the run from: its checked-out branch tracks none and it has no origin (remotes: ${remotes.join(", ")}); set the branch's upstream, or write baseSource: local (or base: <commit>) in the task`);
}

/** The remote's default branch: its `refs/remotes/<remote>/HEAD`, else what the remote itself says its `HEAD` is. */
async function defaultBranch(git: GitRunner, repoPath: string, remote: string): Promise<string> {
  const local = await quiet(git, repoPath, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
  const prefix = `refs/remotes/${remote}/`;
  if (local !== undefined && local.startsWith(prefix) && local.length > prefix.length) return local.slice(prefix.length);
  let listed: string;
  try {
    listed = await git(repoPath, ["ls-remote", "--symref", "--", remote, "HEAD"], { timeoutMs: BASE_FETCH_TIMEOUT_MS });
  } catch (error) {
    throw new IntakeError(`cannot ask remote ${remote} of ${repoPath} for its default branch: ${gitError(error)}; fix the remote or its credentials, or write baseSource: local in the task to start from the clone's HEAD`);
  }
  const symref = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(listed);
  if (symref === null) throw new IntakeError(`remote ${remote} of ${repoPath} names no default branch; run git remote set-head ${remote} <branch> in the clone, or write baseSource: local in the task`);
  return symref[1]!;
}

/** Fetches into the same clone are one at a time in this process: two at once would race for the ref lock. */
const fetching = new Map<string, Promise<unknown>>();
async function serialized<T>(repoPath: string, work: () => Promise<T>): Promise<T> {
  const before = fetching.get(repoPath) ?? Promise.resolve();
  const next = before.catch(() => undefined).then(work);
  fetching.set(repoPath, next);
  try { return await next; } finally { if (fetching.get(repoPath) === next) fetching.delete(repoPath); }
}

export interface ResolveBaseOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Test seam: runs one git command in the clone. */
  git?: GitRunner;
}

/**
 * The commit a run starts from when its task names no `base:`. `local`: the
 * clone's `HEAD`. `remote`: fetch the remote's default branch now and pin its
 * head; a fetch that fails refuses the intake, naming the remote and git's
 * error, and never falls back to the local branch. A clone with no remote
 * starts from its `HEAD`, and the base says so.
 */
export async function resolveRunBase(repoPath: string, source: BaseSource, options: ResolveBaseOptions = {}): Promise<RunBase> {
  const git = options.git ?? defaultGit(options.env ?? process.env);
  const head = async () => (await git(repoPath, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (source === "local") return { source: "local", commit: await head() };
  const remote = await defaultRemote(git, repoPath);
  if (remote === undefined) return { source: "local", commit: await head(), note: "the repository has no remote, so the run starts from its checked-out HEAD" };
  if (remote.startsWith("-")) throw new IntakeError(`remote ${JSON.stringify(remote)} of ${repoPath} is not a name git can fetch safely`);
  const branch = await defaultBranch(git, repoPath, remote);
  try {
    await git(repoPath, ["check-ref-format", "--branch", branch]);
  } catch {
    throw new IntakeError(`remote ${remote} of ${repoPath} names default branch ${JSON.stringify(branch)}, which is not a branch name`);
  }
  const { commit, fetchedAt } = await fetchBaseBranch(git, repoPath, remote, branch, options.now);
  return { source: "remote", commit, remote, branch, fetchedAt };
}

/**
 * Fetches `branch` of `remote` into its remote-tracking ref `refs/remotes/<remote>/<branch>` and returns that ref's
 * commit: the one network read of a base, at intake and when a graph refreshes its base. Adds objects and moves that
 * one ref, nothing else; one fetch per clone at a time in this process, with one retry when another fetch holds the
 * ref lock. Throws an `IntakeError` naming the remote, the branch and git's own error.
 */
async function fetchBaseBranch(git: GitRunner, repoPath: string, remote: string, branch: string, now?: () => Date): Promise<{ commit: string; fetchedAt: string }> {
  return fetchRemoteRef(git, repoPath, remote, branch, `refs/heads/${branch}`, `refs/remotes/${remote}/${branch}`, now);
}

/**
 * The tracking ref `fetchBaseRef` keeps `ref` of `remote` in: controller-owned (nothing else writes under
 * `refs/graphloom/fetched/`), apart from the remote-tracking refs of branches and from the clone's own refs.
 */
export function fetchedRefName(remote: string, ref: string): string {
  return `refs/graphloom/fetched/${remote}/${ref.replace(/^refs\//, "")}`;
}

/** Fetches any `refs/...` name of `remote` (`refs/pull/12/head` of a forge that serves a pull request there) into `fetchedRefName` and returns its commit. */
async function fetchBaseRef(git: GitRunner, repoPath: string, remote: string, ref: string, now?: () => Date): Promise<{ commit: string; fetchedAt: string }> {
  return fetchRemoteRef(git, repoPath, remote, ref, ref, fetchedRefName(remote, ref), now);
}

async function fetchRemoteRef(git: GitRunner, repoPath: string, remote: string, label: string, source: string, tracking: string, now?: () => Date): Promise<{ commit: string; fetchedAt: string }> {
  const branch = label;
  await serialized(repoPath, async () => {
    const fetch = () => git(repoPath, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", remote, `+${source}:${tracking}`], { timeoutMs: BASE_FETCH_TIMEOUT_MS });
    try {
      await fetch();
    } catch (first) {
      // Another fetch in the clone (the operator's own) may hold the ref lock for a moment: one more try, then refuse.
      if (!/lock/i.test(gitError(first))) throw new IntakeError(fetchRefusal(repoPath, remote, branch, first));
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      try { await fetch(); } catch (second) { throw new IntakeError(fetchRefusal(repoPath, remote, branch, second)); }
    }
  });
  const fetchedAt = (now ?? (() => new Date()))().toISOString();
  try {
    return { commit: (await git(repoPath, ["rev-parse", "--verify", `${tracking}^{commit}`])).trim(), fetchedAt };
  } catch (error) {
    throw new IntakeError(`fetched ${remote} ${branch} into ${repoPath} but ${tracking} names no commit: ${gitError(error)}`);
  }
}

/** Where a run's base source stands now (`readBaseHead`). */
export interface BaseHead {
  source: RunBase["source"];
  /** The commit the source stands at: the fetched remote-tracking ref, the clone's `HEAD`, or a task's pinned base. */
  head: string;
  remote?: string;
  branch?: string;
  /** The `refs/...` name that was fetched, when the read named one instead of a branch. */
  ref?: string;
  fetchedAt?: string;
  /** Why the head is the base itself (a task's pinned base) or not fetched (a repository with no remote). */
  note?: string;
}

/**
 * Where a run's base source stands now (docs/design-typescript-core.md §21), read in the trusted process like the base
 * at intake: a `remote` base fetches its remote and branch again (or `branch` of that remote, when named); a `local`
 * base, and a run saved before bases were recorded, reads the clone's checked-out `HEAD`; a `task` base names one
 * commit, which does not move. `branch` needs a remote: the base's, else the clone's default one. A fetch that fails
 * throws, naming the remote and git's error; nothing falls back to a stale ref.
 */
export async function readBaseHead(repoPath: string, recorded: RunBase | undefined, options: ResolveBaseOptions & { branch?: string; ref?: string } = {}): Promise<BaseHead> {
  const git = options.git ?? defaultGit(options.env ?? process.env);
  const fetchFrom = async (remote: string, branch: string): Promise<BaseHead> => {
    if (remote.startsWith("-")) throw new IntakeError(`remote ${JSON.stringify(remote)} of ${repoPath} is not a name git can fetch safely`);
    try {
      await git(repoPath, ["check-ref-format", "--branch", branch]);
    } catch {
      throw new IntakeError(`${JSON.stringify(branch)} is not a branch name git can fetch from remote ${remote}`);
    }
    const { commit, fetchedAt } = await fetchBaseBranch(git, repoPath, remote, branch, options.now);
    return { source: "remote", head: commit, remote, branch, fetchedAt };
  };
  if (options.ref !== undefined) {
    const remote = recorded?.source === "remote" && recorded.remote !== undefined ? recorded.remote : await defaultRemote(git, repoPath);
    if (remote === undefined) throw new IntakeError(`cannot fetch ${options.ref}: ${repoPath} has no remote`);
    if (remote.startsWith("-")) throw new IntakeError(`remote ${JSON.stringify(remote)} of ${repoPath} is not a name git can fetch safely`);
    try {
      await git(repoPath, ["check-ref-format", options.ref]);
    } catch {
      throw new IntakeError(`${JSON.stringify(options.ref)} is not a ref name git can fetch from remote ${remote}`);
    }
    const { commit, fetchedAt } = await fetchBaseRef(git, repoPath, remote, options.ref, options.now);
    return { source: "remote", head: commit, remote, ref: options.ref, fetchedAt };
  }
  if (options.branch !== undefined) {
    const remote = recorded?.source === "remote" && recorded.remote !== undefined ? recorded.remote : await defaultRemote(git, repoPath);
    if (remote === undefined) throw new IntakeError(`cannot fetch branch ${options.branch}: ${repoPath} has no remote`);
    return fetchFrom(remote, options.branch);
  }
  if (recorded?.source === "remote" && recorded.remote !== undefined && recorded.branch !== undefined) return fetchFrom(recorded.remote, recorded.branch);
  if (recorded?.source === "task") return { source: "task", head: recorded.commit, note: `the task pins its base (${recorded.requested ?? recorded.commit}), which does not move` };
  const head = (await git(repoPath, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  return { source: "local", head, ...(recorded?.note !== undefined ? { note: recorded.note } : {}) };
}

function fetchRefusal(repoPath: string, remote: string, branch: string, error: unknown): string {
  return `cannot fetch ${branch} from remote ${remote} of ${repoPath}, so the run would start from a stale local branch: ${gitError(error)}; fix the remote or its credentials (the fetch uses the clone's own git configuration), or write baseSource: local in the task to start from the clone's HEAD`;
}
