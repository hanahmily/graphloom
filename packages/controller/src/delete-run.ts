// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { readManagedBinding, type ManagedRunBinding } from "./managed.js";
import { makeWritable, removeTree } from "./remove-tree.js";
import { assertSafeRunId } from "./ids.js";
import { withDirectoryLock } from "./lock.js";
import { isClaimStale, readOwnerClaim } from "./owner.js";
import { loadRunState, saveRunState } from "./state.js";
import { describeTeardownFailure, runTeardown, teardownOwed } from "./teardown.js";
import type { Runner } from "@graphloom/runner";
import { isRehearsalRunId } from "@graphloom/sdk";
import { runStateDirKey, workspaceChangeManifest } from "./worktree.js";
import { PRIVATE_REPOSITORY_DIRECTORY, isPrivateRepository } from "./private-repository.js";
import { notTheRunsOwn } from "./own-change.js";
import { runBaseCommit } from "./run-base-move.js";

const execFileAsync = promisify(execFile);

export interface DeleteReport {
  runId: string;
  stateDir: string;
  worktreePath: string;
  branch: string;
}

/**
 * Delete a run that no controller is driving: its worktree, its branch, then
 * its state directory, with `state.json` last, so a failure partway leaves a
 * run that can be deleted again. Paths come from the run's own naming, and the
 * repository must record this state directory as the branch's owner.
 */
export interface DeleteOptions {
  /** Discard uncommitted worktree changes and branch commits beyond the pinned head. */
  force?: boolean;
  /**
   * The hub purging its own archived submission's run (docs/design-run-hub.md §4.3):
   * a managed run is deleted only for the hub and submission its binding names. The
   * hub has drained the run, so a `running` label a killed controller left is no refusal. Uncommitted changes that a
   * succeeded run recorded as its own are no refusal either.
   */
  managed?: { hubStateDir: string; submissionId: string };
  /**
   * Run every check a delete makes (the managed binding, a live controller, uncommitted changes, extra branch
   * commits) and remove nothing: it throws what those checks would throw and returns the report of what it would
   * remove. Failures AFTER the checks (removing the worktree, an `update-ref` race, permissions while removing the
   * tree) cannot be previewed. A hub's purge preview uses it, so a preview does not promise a purge the hub would refuse.
   */
  dryRun?: boolean;
  /**
   * The run-end teardown a delete owes (docs/design-typescript-core.md §20): the runner that runs it, after the
   * checks and before anything is removed, or `skip` (a rehearsal, whose run tore down on stand-ins). Absent: a delete
   * that owes one refuses unless `force`. A teardown that fails refuses the delete unless `force`.
   */
  teardown?: { runner: Runner } | "skip";
}

export async function deleteRun(stateDir: string, options: DeleteOptions = {}): Promise<DeleteReport> {
  const report = await withDirectoryLock(stateDir, "run.exec.lock", async () => {
    assertManagedDeletion(await readManagedBinding(stateDir), options.managed);
    const state = await loadRunState(stateDir);
    const refuse = (why: string) => new Error(`cannot delete run ${state.runId}: ${why}`);
    const owner = await readOwnerClaim(stateDir);
    if (owner && !isClaimStale(owner)) throw refuse(`it is owned by live controller pid ${owner.controllerPid}; stop it first`);
    if (state.status === "running" && options.managed === undefined) throw refuse("it is running; stop it first");

    const runId = assertSafeRunId(state.runId);
    if (path.basename(stateDir) !== runId) throw refuse(`its state directory ${stateDir} is not named for it`);
    const repo = state.intake.repoPath;
    const worktreePath = path.join(repo, "graphloom", runId);
    const branch = `graphloom/${runId}`;
    if (state.worktreePath !== worktreePath) throw refuse(`its worktree ${state.worktreePath} is not ${worktreePath}`);
    if (state.worktreeBranch !== branch) throw refuse(`its branch ${state.worktreeBranch} is not ${branch}`);

    // A run of a graph that works without a repository keeps a private one in its state directory. If an
    // interrupted delete took it before `state.json`, there is nothing to unregister, and taking the lock
    // would recreate it as an empty directory that `git worktree prune` then fails in: skip the git steps.
    // §20: the teardown runs once, after every check and before the first removal.
    let tornDown = false;
    const teardownStep = async () => {
      if (tornDown || options.dryRun === true) return;
      tornDown = true;
      // A rehearsal's run tore down on its stand-ins; a delete never runs its teardown on the host.
      if (!teardownOwed(state) || options.teardown === "skip" || isRehearsalRunId(state.runId)) return;
      if (options.teardown === undefined) {
        if (options.force === true) return;
        throw refuse("it owes its run-end teardown and no runner was given to run it; pass force to delete it without one");
      }
      const record = await runTeardown(state, options.teardown.runner, "deleted");
      await saveRunState({ ...state, stateDir, teardown: record });
      if (record.status === "failed" && options.force !== true) throw refuse(`its run-end teardown failed (${describeTeardownFailure(record)}); pass force to delete it anyway`);
    };
    const isPrivate = path.resolve(repo) === path.join(path.resolve(stateDir), PRIVATE_REPOSITORY_DIRECTORY);
    // Only a private repository that is still whole (GraphLoom's marker and its fixed commit) is asked about branches and
    // worktrees; one a crash left half-removed has no owner record to read, and everything in it goes with the state directory.
    // A repository directory that no longer exists (a task repository under /tmp after a reboot) has nothing to unregister either,
    // and the lock must not create it: the git steps are skipped, for a dry run and a real delete alike.
    const gitSteps = isPrivate ? await isGitRepository(repo) && await isPrivateRepository(repo) : existsSync(path.join(repo, ".git"));
    if (gitSteps) await withDirectoryLock(repo, ".graphloom-repo.lock", async () => {
      const hasWorktree = existsSync(worktreePath);
      const tip = await git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(() => undefined);
      if (hasWorktree || tip !== undefined) {
        const recorded = await git(repo, "config", "--get", runStateDirKey(branch)).catch(() => undefined);
        if (recorded === undefined) throw refuse(`${repo} does not record which run owns branch ${branch}; remove it with git`);
        if ((await canonical(recorded)) !== (await canonical(stateDir))) {
          throw refuse(`branch ${branch} in ${repo} belongs to the run at ${recorded}`);
        }
      }
      let ownChange = false;
      if (options.force !== true) {
        if (hasWorktree) {
          const changed = await workspaceChangeManifest(worktreePath);
          if (changed.length > 0) {
            const why = options.managed === undefined ? "" : await notTheRunsOwn(state);
            if (why !== undefined) throw refuse(`its worktree has uncommitted changes${why} (${listed(changed)}); pass force to discard them`);
            ownChange = true;
          }
        }
        if (tip !== undefined) {
          const ahead = Number(await git(repo, "rev-list", "--count", `${runBaseCommit(state)}..${tip}`));
          if (ahead > 0) throw refuse(`branch ${branch} has ${ahead} commit(s) beyond the pinned head; pass force to discard them`);
        }
      }
      if (options.dryRun === true) return;
      await teardownStep();
      // The checks and the teardown take time: somebody may have edited a file since.
      if (ownChange) {
        const why = await notTheRunsOwn(state);
        if (why !== undefined) throw refuse(`its worktree has uncommitted changes${why}; pass force to discard them`);
      }
      // git refuses a path that is not one of this repo's worktrees, so nothing else is removed.
      if (hasWorktree) await removeWorktree(repo, worktreePath);
      await git(repo, "worktree", "prune");
      if (tip !== undefined) {
        // Only the tip checked above, so a commit made since is never discarded.
        await git(repo, "update-ref", "-d", `refs/heads/${branch}`, tip).catch(() => {
          throw refuse(`branch ${branch} moved while it was being deleted; run delete again`);
        });
      }
      await git(repo, "config", "--unset", runStateDirKey(branch)).catch(() => undefined);
    });

    if (options.dryRun === true) return { runId, stateDir, worktreePath, branch };
    await teardownStep();
    // The private repository goes last, just before `state.json`: until then it is whole for a retry.
    for (const entry of await readdir(stateDir)) {
      if (entry !== "state.json" && entry !== "run.exec.lock" && entry !== PRIVATE_REPOSITORY_DIRECTORY) await removeTree(path.join(stateDir, entry));
    }
    await removeTree(path.join(stateDir, PRIVATE_REPOSITORY_DIRECTORY));
    await removeTree(path.join(stateDir, "state.json"));
    return { runId, stateDir, worktreePath, branch };
  });
  if (options.dryRun !== true) await removeTree(stateDir);
  return report;
}

/**
 * Deletes a hub's archived run (docs/design-run-hub.md §4.3), also one a failed or
 * interrupted delete left without `state.json`: `deleteRun` removes that file only
 * after the worktree and branch, so what remains is the state directory alone,
 * unless the run never saved state; then a worktree or branch the repository
 * records for this state directory is removed only with `force`. Returns undefined
 * when the state directory is already gone.
 */
export async function deleteManagedRun(stateDir: string, options: { hubStateDir: string; submissionId: string; runId: string; repoPath: string; force?: boolean; dryRun?: boolean; teardown?: DeleteOptions["teardown"] }): Promise<DeleteReport | undefined> {
  const runId = assertSafeRunId(options.runId);
  if (path.basename(stateDir) !== runId) throw new Error(`cannot delete run ${runId}: its state directory ${stateDir} is not named for it`);
  if (!existsSync(stateDir)) return undefined;
  const managed = { hubStateDir: options.hubStateDir, submissionId: options.submissionId };
  if (existsSync(path.join(stateDir, "state.json"))) return deleteRun(stateDir, { managed, ...(options.force === true ? { force: true } : {}), ...(options.dryRun === true ? { dryRun: true } : {}), ...(options.teardown !== undefined ? { teardown: options.teardown } : {}) });
  // A run of a graph that works without a repository keeps a private one inside its state directory.
  const privateRepository = path.join(stateDir, PRIVATE_REPOSITORY_DIRECTORY);
  const repo = existsSync(path.join(privateRepository, ".git")) ? privateRepository : options.repoPath;
  const worktreePath = path.join(repo, "graphloom", runId);
  const branch = `graphloom/${runId}`;
  await withDirectoryLock(stateDir, "run.exec.lock", async () => {
    assertManagedDeletion(await readManagedBinding(stateDir), managed);
    if (existsSync(path.join(stateDir, "state.json"))) throw new Error(`cannot delete run ${runId}: its state appeared while it was being deleted; try again`);
    const owner = await readOwnerClaim(stateDir);
    if (owner && !isClaimStale(owner)) throw new Error(`cannot delete run ${runId}: it is owned by live controller pid ${owner.controllerPid}`);
    if (existsSync(repo)) {
      await withDirectoryLock(repo, ".graphloom-repo.lock", async () => {
        const recorded = await git(repo, "config", "--get", runStateDirKey(branch)).catch(() => undefined);
        if (recorded === undefined || (await canonical(recorded)) !== (await canonical(stateDir))) return;
        const hasWorktree = existsSync(worktreePath);
        const tip = await git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(() => undefined);
        if ((hasWorktree || tip !== undefined) && options.force !== true) {
          throw new Error(`cannot delete run ${runId}: it has no saved state but ${repo} still has its ${hasWorktree ? "worktree" : "branch"}; pass force to discard it`);
        }
        if (options.dryRun === true) return;
        if (hasWorktree) await removeWorktree(repo, worktreePath);
        await git(repo, "worktree", "prune");
        if (tip !== undefined) await git(repo, "update-ref", "-d", `refs/heads/${branch}`, tip);
        await git(repo, "config", "--unset", runStateDirKey(branch)).catch(() => undefined);
      });
    }
    if (options.dryRun === true) return;
    for (const entry of await readdir(stateDir)) if (entry !== "run.exec.lock") await removeTree(path.join(stateDir, entry));
  });
  if (options.dryRun !== true) await removeTree(stateDir);
  return { runId, stateDir, worktreePath, branch };
}

function assertManagedDeletion(binding: ManagedRunBinding | undefined, managed: DeleteOptions["managed"]): void {
  if (binding === undefined) return;
  if (managed === undefined) throw new Error("cannot delete a hub-managed run; archive it through the hub, then remove its files with graphloom hub purge");
  if (path.resolve(binding.hubStateDir) !== path.resolve(managed.hubStateDir) || binding.submissionId !== managed.submissionId) {
    throw new Error(`cannot delete run ${binding.runId}: it belongs to hub submission ${binding.submissionId} of the hub at ${binding.hubStateDir}`);
  }
}

/**
 * `git worktree remove`. When git fails on the worktree's files (read-only directories
 * of a Go module cache) it may already have unregistered the worktree; the directory is
 * then made writable and removed here. A path git never knew as a worktree is refused.
 */
async function removeWorktree(repo: string, worktreePath: string): Promise<void> {
  try { await git(repo, "worktree", "remove", "--force", worktreePath); }
  catch (error) {
    if (/is not a working tree/.test(String((error as { stderr?: unknown }).stderr ?? error))) throw error;
    await makeWritable(worktreePath);
    if (await isRegisteredWorktree(repo, worktreePath)) await git(repo, "worktree", "remove", "--force", worktreePath);
    else await removeTree(worktreePath);
  }
}

async function isRegisteredWorktree(repo: string, worktreePath: string): Promise<boolean> {
  const listed = (await git(repo, "worktree", "list", "--porcelain")).split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length));
  const wanted = await canonical(worktreePath);
  for (const item of listed) if (item === worktreePath || await canonical(item) === wanted) return true;
  return false;
}

/** Whether `dir` is itself a git repository (not a directory inside one, nor an empty one). */
async function isGitRepository(dir: string): Promise<boolean> {
  if (!existsSync(path.join(dir, ".git"))) return false;
  return git(dir, "rev-parse", "--git-dir").then((out) => out === ".git", () => false);
}

async function canonical(dir: string): Promise<string> {
  return realpath(dir).catch(() => path.resolve(dir));
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

function listed(paths: string[]): string {
  return paths.length <= 5 ? paths.join(", ") : `${paths.slice(0, 5).join(", ")}, and ${paths.length - 5} more`;
}
