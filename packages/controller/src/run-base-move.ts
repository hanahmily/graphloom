// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Refreshing a run's base (docs/design-typescript-core.md §21): where the base's source stands now, read in the trusted
 * controller process (`readBaseHead`), and, when the graph asks, moving the run onto it. The move carries the run's
 * workspace change over with a three-way merge (`git merge-tree`, the old base as the merge base), points the run's
 * own branch at the new base and writes the merged files into the worktree, the change left uncommitted as before. A
 * file the merge cannot carry over keeps both sides between conflict markers. Nothing here touches the operator's
 * clone's working tree, index or branches: the run's branch and worktree are the run's, and the fetch only adds
 * objects and moves the remote-tracking ref.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { BASE_REFRESH_SCHEMA, type BaseRefreshConflict, type BaseRefreshRecord, type RefreshBaseSpec, type RunBase } from "@graphloom/sdk";
import { gitEnv, QUIET_GIT, readBaseHead, type ResolveBaseOptions } from "./run-base.js";
import type { DurableRunState, PendingBaseMove } from "./state.js";
import { CHECKOUT_UMASK } from "./tree-modes.js";
import { candidateChange } from "./worktree.js";

const execFileAsync = promisify(execFile);

/** The most incoming commits a refresh record lists, and the most conflicted files it carries diffs for. */
export const MAX_INCOMING_LISTED = 50;
export const MAX_CONFLICTS_LISTED = 32;
/** The most characters of each side's diff a conflict carries. */
export const MAX_CONFLICT_DIFF_CHARS = 6_000;

/** The run's current base commit: where the last move put it, else the commit pinned at intake. */
export function runBaseCommit(state: Pick<DurableRunState, "runBase" | "intake">): string {
  return state.runBase?.commit ?? state.intake.pinnedHead;
}

/**
 * The run's workspace change, measured from its current base. Once the base has moved, the candidate's identity names
 * the base too: the same bytes on another base are another candidate, so every check bound to the old one is earned
 * again (a clash with what the new base added shows only there). A run whose base never moved keeps the digest it
 * always had.
 */
export function runCandidateChange(state: Pick<DurableRunState, "runBase" | "intake" | "worktreePath">): Promise<{ digest: string; fingerprints: Map<string, string> }> {
  const base = runBaseCommit(state);
  return candidateChange(state.worktreePath, base, base !== state.intake.pinnedHead ? base : undefined);
}

interface GitResult {
  stdout: string;
  code: number;
}

/** One git command in the run's worktree: hooks, fsmonitor and gc off, no prompt, the location variables cleared. */
async function git(cwd: string, args: string[], options: { env?: Record<string, string>; umask?: boolean; codes?: number[] } = {}): Promise<GitResult> {
  const argv = [...QUIET_GIT, ...args];
  const [file, fileArgs] = options.umask === true
    ? ["sh", ["-c", `umask ${CHECKOUT_UMASK.toString(8).padStart(3, "0")} && exec git "$@"`, "git", ...argv]]
    : ["git", argv];
  try {
    const { stdout } = await execFileAsync(file, fileArgs as string[], { cwd, env: { ...gitEnv(process.env), ...options.env }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { stdout, code: 0 };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string; stderr?: string; message?: string };
    if (typeof failure.code === "number" && (options.codes ?? []).includes(failure.code)) return { stdout: failure.stdout ?? "", code: failure.code };
    const text = (failure.stderr ?? "").trim() || (failure.message ?? String(error));
    throw new Error(`git ${args[0]} failed: ${text.replace(/\s+/g, " ").slice(0, 600)}`);
  }
}

const out = async (cwd: string, args: string[], env?: Record<string, string>) => (await git(cwd, args, env !== undefined ? { env } : {})).stdout.trim();

/** A commit object only (never on a branch): git needs an identity for it, which need not be the operator's. */
const OBJECT_IDENTITY = {
  GIT_AUTHOR_NAME: "GraphLoom", GIT_AUTHOR_EMAIL: "graphloom@localhost", GIT_COMMITTER_NAME: "GraphLoom", GIT_COMMITTER_EMAIL: "graphloom@localhost",
  GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z", GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
};

/** The worktree's whole state as a tree object (tracked and untracked files Git does not ignore), built in a private index. */
async function worktreeTree(worktreePath: string, tip: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "graphloom-base-move-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(dir, "index") };
    await git(worktreePath, ["read-tree", tip], { env });
    await git(worktreePath, ["add", "-A", "--", "."], { env });
    return await out(worktreePath, ["write-tree"], env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}\n... (${text.length - max} more characters)`);

/** The move of the change from `from` onto `to`, computed without touching the worktree. */
export interface BaseMovePlan {
  branchTip: string;
  fromTree: string;
  mergedTree: string;
  conflicts: BaseRefreshConflict[];
  conflictTotal: number;
}

/**
 * Plans the move: the worktree's state as a commit on `from`, merged three-way with `to` (`git merge-tree
 * --write-tree --merge-base=<from>`). The merged tree holds conflict markers in every file listed as conflicted.
 */
export async function planBaseMove(worktreePath: string, from: string, to: string): Promise<BaseMovePlan> {
  const branchTip = await out(worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const fromTree = await out(worktreePath, ["rev-parse", "--verify", `${branchTip}^{tree}`]);
  const changeTree = await worktreeTree(worktreePath, branchTip);
  const changeCommit = await out(worktreePath, ["commit-tree", changeTree, "-p", from, "-m", "GraphLoom: the run's change"], OBJECT_IDENTITY);
  const merged = await git(worktreePath, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", `--merge-base=${from}`, to, changeCommit], { codes: [1] });
  const [mergedTree, ...paths] = merged.stdout.split("\0").map((p) => p.trim()).filter((p) => p !== "");
  if (mergedTree === undefined || !/^[0-9a-f]{40,64}$/.test(mergedTree)) throw new Error(`git merge-tree wrote no tree: ${merged.stdout.slice(0, 200)}`);
  const conflicted = merged.code === 1 ? [...new Set(paths)].sort() : [];
  const conflicts: BaseRefreshConflict[] = [];
  for (const file of conflicted.slice(0, MAX_CONFLICTS_LISTED)) {
    const ours = await out(worktreePath, ["diff", "--no-color", "--no-ext-diff", from, changeCommit, "--", file]).catch(() => "");
    const theirs = await out(worktreePath, ["diff", "--no-color", "--no-ext-diff", from, to, "--", file]).catch(() => "");
    conflicts.push({ path: file, ours: clip(ours, MAX_CONFLICT_DIFF_CHARS), theirs: clip(theirs, MAX_CONFLICT_DIFF_CHARS) });
  }
  return { branchTip, fromTree, mergedTree, conflicts, conflictTotal: conflicted.length };
}

/**
 * Applies a planned move to the worktree; idempotent, so a move a crash interrupted is finished by running it again.
 * The run's branch moves from its old tip to the new base (refused when something else moved it); the index is reset
 * to the old tree and then to the merged one with `read-tree --reset -u`, which writes every file the merge changed
 * and removes what it dropped; finally the index is reset to the new base, so the change stays uncommitted. Ignored
 * files (dependencies, build output) are left alone.
 */
export async function applyBaseMove(worktreePath: string, branch: string, pending: Pick<PendingBaseMove, "branchTip" | "to" | "fromTree" | "mergedTree">): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const tip = await out(worktreePath, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (tip === pending.branchTip) {
    await git(worktreePath, ["update-ref", "-m", "graphloom: refresh the run's base", ref, pending.to, pending.branchTip]);
  } else if (tip !== pending.to) {
    throw new Error(`the run's branch ${branch} is at ${tip}, neither its tip before the base move (${pending.branchTip}) nor the new base (${pending.to}); reconcile the worktree by hand`);
  }
  await git(worktreePath, ["read-tree", pending.fromTree]);
  await git(worktreePath, ["read-tree", "--reset", "-u", pending.mergedTree], { umask: true });
  await git(worktreePath, ["reset", "-q", "--mixed", pending.to]);
}

/** Commits from `from` to `to`, newest first, bounded, and how many there are. */
async function incomingCommits(worktreePath: string, from: string, to: string): Promise<{ incoming: BaseRefreshRecord["incoming"]; incomingTotal: number; fastForward: boolean }> {
  if (from === to) return { incoming: [], incomingTotal: 0, fastForward: true };
  const fastForward = (await git(worktreePath, ["merge-base", "--is-ancestor", from, to], { codes: [1] })).code === 0;
  const incomingTotal = Number(await out(worktreePath, ["rev-list", "--count", `${from}..${to}`]));
  const log = await out(worktreePath, ["log", "--no-color", `--max-count=${MAX_INCOMING_LISTED}`, "--format=%H%x09%s", `${from}..${to}`]);
  const incoming = log.split("\n").filter((l) => l !== "").map((line) => {
    const tab = line.indexOf("\t");
    return { commit: line.slice(0, tab), subject: line.slice(tab + 1).slice(0, 200) };
  });
  return { incoming, incomingTotal, fastForward };
}

/** What a refresh did: the record to keep, and the move to journal and apply when the base moves. */
export interface BaseRefreshOutcome {
  record: BaseRefreshRecord;
  move?: Omit<PendingBaseMove, "record">;
}

/**
 * Reads where the base's source stands and, with `rebase`, plans the move onto it. Nothing in the worktree changes
 * here: the caller journals the move, applies it (`applyBaseMove`), then records. A fetch that fails, or a source that
 * cannot move (a task's pinned base), is a record with `moved: false` and a `note` or `error` the graph acts on.
 */
export async function planRefresh(
  state: Pick<DurableRunState, "runBase" | "intake" | "worktreePath">,
  spec: RefreshBaseSpec,
  options: ResolveBaseOptions = {},
): Promise<BaseRefreshOutcome> {
  const previous = runBaseCommit(state);
  const recorded: RunBase | undefined = state.intake.base;
  const common = { schema: BASE_REFRESH_SCHEMA, stageId: spec.stageId, previous, rebase: spec.rebase === true } as const;
  let read;
  try {
    read = await readBaseHead(state.intake.repoPath, recorded, { ...options, ...(spec.branch !== undefined ? { branch: spec.branch } : {}), ...(spec.ref !== undefined ? { ref: spec.ref } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      record: {
        ...common, source: recorded?.source ?? "local", head: previous, base: previous, moved: false, behind: false, fastForward: true,
        incoming: [], incomingTotal: 0, conflicts: [], conflictTotal: 0,
        ...(recorded?.remote !== undefined ? { remote: recorded.remote } : {}),
        ...(spec.ref !== undefined ? { ref: spec.ref } : (spec.branch ?? recorded?.branch) !== undefined ? { branch: (spec.branch ?? recorded?.branch)! } : {}),
        error: message.slice(0, 2_000),
      },
    };
  }
  const where = { source: read.source, ...(read.remote !== undefined ? { remote: read.remote } : {}), ...(read.branch !== undefined ? { branch: read.branch } : {}), ...(read.ref !== undefined ? { ref: read.ref } : {}), ...(read.fetchedAt !== undefined ? { fetchedAt: read.fetchedAt } : {}), ...(read.note !== undefined ? { note: read.note } : {}) };
  const { incoming, incomingTotal, fastForward } = await incomingCommits(state.worktreePath, previous, read.head);
  const unchanged = { ...common, ...where, head: read.head, incoming, incomingTotal, fastForward, conflicts: [], conflictTotal: 0 };
  if (read.head === previous || spec.rebase !== true) {
    return { record: { ...unchanged, base: previous, moved: false, behind: read.head !== previous } };
  }
  const plan = await planBaseMove(state.worktreePath, previous, read.head);
  return {
    record: { ...unchanged, base: read.head, moved: true, behind: false, conflicts: plan.conflicts, conflictTotal: plan.conflictTotal },
    move: { from: previous, to: read.head, branchTip: plan.branchTip, fromTree: plan.fromTree, mergedTree: plan.mergedTree },
  };
}
