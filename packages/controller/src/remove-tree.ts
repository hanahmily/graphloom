// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { chmod, lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";

const REMOVE_ATTEMPTS = 4;

/**
 * Removes a tree, making read-only directories writable first when a plain
 * removal is refused: Go's module cache marks its directories read-only, so a
 * run's scratch or worktree holding one cannot be removed as is. Symbolic
 * links are removed, never followed. Throws when the tree still cannot be removed.
 */
export async function removeTree(dir: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rm(dir, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= REMOVE_ATTEMPTS || (code !== "EACCES" && code !== "EPERM" && code !== "ENOTEMPTY")) throw error;
      // `rm` rejects at its first refusal while it still removes other entries, so what this walks may vanish under it.
      await makeWritable(dir);
    }
  }
}

/** Gives the owner write and search permission on `dir` and every directory below it (not through links); one that is gone is skipped. */
export async function makeWritable(dir: string): Promise<void> {
  const gone = (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; };
  const stat = await lstat(dir).catch(gone);
  if (!stat?.isDirectory()) return;
  await chmod(dir, (stat.mode & 0o777) | 0o700).catch(gone);
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(gone) ?? []) {
    if (entry.isDirectory()) await makeWritable(path.join(dir, entry.name));
  }
}
