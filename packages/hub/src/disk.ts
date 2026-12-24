// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HubSubmission } from "@graphloom/sdk";

/** Below this many GiB free, the hub starts no launch (hub.json `minFreeDiskGiB`; aligned with the janitor's `health.minFreeDiskGiB`). */
export const DEFAULT_MIN_FREE_DISK_GIB = 10;
const GIB = 1024 ** 3;

/** Free bytes (what an unprivileged process can use) on the volume holding `dir`, or undefined when it cannot be read. */
export type FreeDiskReader = (dir: string) => Promise<number | undefined>;

/** The free space of the nearest existing directory at or above `dir`. */
export const freeDiskBytes: FreeDiskReader = async (dir) => {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    try {
      const stats = await statfs(current);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(current) === current) return undefined;
    }
  }
};

/** Where a launch of `submission` writes: the hub's state (run state, artifacts), the repository's checkouts and the temp directory. */
export function launchDiskPaths(directory: string, submission: HubSubmission): string[] {
  return [...new Set([path.resolve(directory), path.resolve(submission.input.repoPath), path.resolve(os.tmpdir())])];
}

/** A volume below the threshold. */
export interface LowDisk { path: string; freeGiB: number; minFreeGiB: number }

/** The first of `paths` whose volume has less than `minFreeGiB` free, with its free space in GiB (one decimal); an unreadable path never holds. */
export async function lowFreeDisk(paths: readonly string[], minFreeGiB: number, read: FreeDiskReader): Promise<LowDisk | undefined> {
  for (const dir of paths) {
    const free = await read(dir);
    if (free !== undefined && free < minFreeGiB * GIB) return { path: dir, freeGiB: Math.floor((free / GIB) * 10) / 10, minFreeGiB };
  }
  return undefined;
}

/** The reason a launch is held: the same words in `hub status`, the submission's blocker and the attention event. */
export function diskHoldReason(hold: { path: string; freeGiB: number; minFreeGiB: number }): string {
  return `free disk on ${hold.path} is ${hold.freeGiB} GiB, below minFreeDiskGiB ${hold.minFreeGiB}; the launch waits and starts when space is back (free space or lower minFreeDiskGiB in hub.json)`;
}
