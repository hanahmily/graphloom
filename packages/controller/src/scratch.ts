// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * How long a run's scratch directory lives (docs/design-typescript-core.md
 * §22): until the run succeeded. It holds the jobs' temporary files and
 * caches, never evidence, and nothing resumes a succeeded run. Any other run
 * keeps it: a resume finds its caches warm, and a reader what a job left.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { withDirectoryLock } from "./lock.js";
import { removeTree } from "./remove-tree.js";
import { loadRunState, type DurableRunState } from "./state.js";
import { teardownOwed } from "./teardown.js";

/** Run-scoped temp and cache directory every confined job of the run shares. */
export function scratchDirOf(state: Pick<DurableRunState, "stateDir">): string {
  return path.join(state.stateDir, "scratch");
}

/**
 * Remove a succeeded run's scratch directory; whether it removed one. A run
 * that still owes its teardown keeps it, since those commands may need what
 * the jobs left there. The caller knows that no job of the run is running.
 */
export async function dropScratch(state: Pick<DurableRunState, "status" | "stateDir" | "definition" | "teardown" | "generation">): Promise<boolean> {
  if (state.status !== "succeeded" || teardownOwed(state)) return false;
  const dir = scratchDirOf(state);
  if (!existsSync(dir)) return false;
  await removeTree(dir);
  return true;
}

/**
 * The same for a run no controller drives, under the run's lock: the hub, once
 * a launch drained. Nothing is removed while a live controller owns the run,
 * and a run deleted or purged meanwhile stays gone.
 */
export async function dropEndedRunScratch(stateDir: string, isOwned: () => Promise<boolean>): Promise<boolean> {
  return withDirectoryLock(stateDir, "run.exec.lock", async () => {
    if (!existsSync(path.join(stateDir, "state.json")) || await isOwned()) return false;
    return dropScratch({ ...(await loadRunState(stateDir)), stateDir });
  }, { createDirectory: false });
}
