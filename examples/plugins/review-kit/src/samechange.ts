// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Whether a pull request's head that moved while a review ran is still the same change (docs/design-pr-triage-loop.md §6.1). An
 * author who merges the base branch into the pull request moves the head without touching the change: the files the pull request
 * changes hold the same added and removed lines. Such a move must not make the review stale (the trigger label would stay and the
 * loop would review the same change again); a real push must.
 *
 * The identity is the pull request's own diff, as GitHub serves it for each head: for every changed file its path, previous path,
 * status and its added and removed lines in order, with no context line, hunk header or line number (a base merge shifts those).
 * Two heads are the same change when the two file lists are equal under that identity. It FAILS CLOSED: a patch GitHub omitted
 * (binary, too large), a list that was not read whole, a head that moved again while the files were read, or any read that failed
 * says "changed", never "same". A rebase or force-push whose diff carries the same lines is the same change too (the identity is
 * content, not ancestry); one that edits a line is not.
 *
 * The head check itself, at the last step before Publish, is catchup.ts's: it reads where the head stands and uses this comparison.
 */
import type { PullFile } from "./snapshot.js";

/** One file of a pull request's diff reduced to what the change is: path, rename, status and the added and removed lines. */
export function identityOf(f: PullFile): string | undefined {
  // No patch, or one GitHub cut: the lines are not known, so nothing can be said of the file.
  if (f.patch === null || f.patchOmitted) return undefined;
  const lines = f.parsed.lines.filter((l) => l.kind !== "ctx").map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`);
  return JSON.stringify([f.path, f.previousPath, f.status, lines]);
}

/** Whether `live` (the files of the pull request at its current head) are the change `reviewed` (at the reviewed head) was. */
export function sameChange(reviewed: readonly PullFile[], live: readonly PullFile[]): { same: boolean; reason: string } {
  if (reviewed.length === 0 || live.length === 0) return { same: false, reason: "a file list is empty, so there is nothing to compare" };
  if (reviewed.length !== live.length) return { same: false, reason: `the pull request changes ${live.length} files now and changed ${reviewed.length} when it was reviewed` };
  const ids = (files: readonly PullFile[]): string[] | undefined => {
    const out: string[] = [];
    for (const f of files) {
      const id = identityOf(f);
      if (id === undefined) return undefined;
      out.push(id);
    }
    return out.sort();
  };
  const a = ids(reviewed);
  const b = ids(live);
  if (a === undefined || b === undefined) return { same: false, reason: "GitHub gave no patch for a changed file, so its lines cannot be compared" };
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return { same: false, reason: "the added and removed lines of the changed files differ" };
  return { same: true, reason: "every changed file holds the same added and removed lines" };
}
