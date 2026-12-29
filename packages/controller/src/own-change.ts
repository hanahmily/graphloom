// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitEnv, QUIET_GIT } from "./run-base.js";
import { runCandidateChange } from "./run-base-move.js";
import type { DurableRunState } from "./state.js";

const execFileAsync = promisify(execFile);

/** Settings a repository or its user may have that keep `git status` from naming a change. */
const TELL_ALL = ["-c", "core.fileMode=true", "-c", "core.untrackedCache=false", "-c", "core.quotePath=false"];

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("git", [...QUIET_GIT, ...TELL_ALL, ...args], { cwd, env: gitEnv(process.env), maxBuffer: 64 * 1024 * 1024 })).stdout;
}

/**
 * Why the uncommitted changes in a finished run's worktree may be somebody's work, worded to follow "uncommitted changes"; undefined
 * when they are the run's own and may go with the worktree (docs/design-run-hub.md §4.3): the run succeeded, and the digest of its
 * change is still the one it recorded, so nobody has edited a file since. The digest is a list of files with their content, so
 * whatever could hold work outside that list is a reason too, as is anything in doubt. Files Git ignores are the one exception.
 */
export async function notTheRunsOwn(state: DurableRunState): Promise<string | undefined> {
  if (state.status !== "succeeded") return " and the run did not succeed";
  if (typeof state.candidateDigest !== "string") return " and the run recorded no digest of its own";
  const { worktreePath } = state;
  try {
    const head = (await git(worktreePath, "rev-parse", "--symbolic-full-name", "HEAD")).trim();
    const files = (await git(worktreePath, "ls-files", "-v", "-z")).split("\0");
    const changed = (await git(worktreePath, "status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--ignore-submodules=none"))
      .split("\0").filter((entry) => entry !== "").map((entry) => ({ code: entry.slice(0, 2), name: entry.slice(3) }));
    // Last, so that it reads what is about to go.
    const live = await runCandidateChange(state);
    if (live.digest !== state.candidateDigest) return " other than the ones the run recorded";
    // Commits that only this worktree's HEAD names would go with it. Those on the run's branch are the caller's to refuse.
    if (head !== `refs/heads/${state.worktreeBranch}`) return " and is no longer on the run's branch";
    // Assume-unchanged (a lower-case letter) and skip-worktree (S) hide a file's edits from Git, and so from the digest.
    if (files.some((line) => /^[a-zS]/.test(line))) return " and files whose edits Git is told to hide";
    // Two letters: the index holds content that neither the commit nor the file has.
    if (changed.some(({ code }) => /^[^ ?][^ ?]$/.test(code))) return " with staged content that is not in the files";
    // In the digest by name alone, or not at all: a nested repository, a submodule, a special file, a file whose name is not
    // valid text, which was looked for under another name, and a link to such a name.
    const unseen = ({ code, name }: { code: string; name: string }): boolean => {
      const print = live.fingerprints.get(name);
      return print === undefined || print === "other" || (print === "missing" && !code.includes("D")) || (name + print).includes("\uFFFD");
    };
    if (changed.some(unseen)) return " that the run's digest does not cover";
    return undefined;
  } catch {
    return " whose digest cannot be computed";
  }
}
