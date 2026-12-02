// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { chmod, lstat, mkdir } from "node:fs/promises";
import path from "node:path";

/**
 * File modes of the trees GraphLoom checks a repository out into (the run's worktree and every job's
 * checkout). The hub runs with `UMask=0077`, so its state stays private; a tree a check builds from must
 * instead have the modes of a developer's clone (umask 022: files 0644 or 0755, directories 0755), or an
 * image built from it that runs as another user cannot read its own sources. The state directory around a
 * checkout keeps its own private mode: only the trees themselves are opened up.
 */
export const CHECKOUT_UMASK = 0o022;

/** `git` with umask 022, whatever the process's own: the argv for `execFile`. */
export function gitWithCheckoutUmask(args: readonly string[]): { file: string; args: string[] } {
  return { file: "sh", args: ["-c", `umask ${CHECKOUT_UMASK.toString(8).padStart(3, "0")} && exec git "$@"`, "git", ...args] };
}

/** The mode git gives a checked-out regular file under umask 022: only the owner's execute bit carries over. */
export function checkoutFileMode(mode: number): number {
  return (mode & 0o100) !== 0 ? 0o755 : 0o644;
}

/**
 * Create `dir` and any missing parent up to `root` (which must exist) with mode 0755, whatever the umask.
 * Existing directories are left as they are.
 */
export async function mkdirCheckout(root: string, dir: string): Promise<void> {
  const rel = path.relative(root, dir);
  if (rel === "") return;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`${dir} is not inside ${root}`);
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    const stat = await lstat(current).catch(() => undefined);
    if (stat !== undefined) continue;
    await mkdir(current, { mode: 0o755 });
    await chmod(current, 0o755);
  }
}
