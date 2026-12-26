// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * How a confined job's Go programs are told to keep their heap under the memory limit of the cgroup the runner
 * itself runs in (runner config `confinement.goMemoryLimit`). `fraction` (0 < f <= 1, default 0.75) of the cgroup's
 * limit becomes GOMEMLIMIT; `limit` is a GOMEMLIMIT value (`2GiB`, `1500MiB`) used as is and wins over `fraction`.
 */
export interface GoMemoryLimitSetting {
  fraction?: number;
  limit?: string;
}

/** The share of the cgroup's limit a Go heap may use by default: the rest is stacks, page cache and other processes. */
export const DEFAULT_GO_MEMORY_FRACTION = 0.75;

/** GOMEMLIMIT syntax: an integer with an optional B, KiB, MiB, GiB or TiB suffix. */
export const GO_MEMORY_LIMIT = /^[1-9][0-9]{0,15}(B|KiB|MiB|GiB|TiB)?$/;

/**
 * The tightest memory limit that applies to the cgroup this process is in (cgroup v2): the smallest numeric
 * `memory.high` (the point where the kernel starts throttling the group) or `memory.max` of the cgroup and of its
 * ancestors. Undefined when there is none, or on cgroup v1 or a host without the files.
 */
export function cgroupMemoryLimit(options: { procCgroup?: string; root?: string } = {}): number | undefined {
  const root = options.root ?? "/sys/fs/cgroup";
  let own: string | undefined;
  try {
    for (const line of readFileSync(options.procCgroup ?? "/proc/self/cgroup", "utf8").split("\n")) {
      if (line.startsWith("0::")) own = line.slice(3);
    }
  } catch {
    return undefined;
  }
  if (own === undefined || !own.startsWith("/")) return undefined;
  let limit: number | undefined;
  for (let dir = path.posix.normalize(own); ; dir = path.posix.dirname(dir)) {
    for (const file of ["memory.high", "memory.max"]) {
      let text: string;
      try {
        text = readFileSync(path.join(root, dir, file), "utf8").trim();
      } catch {
        continue;
      }
      if (!/^[0-9]+$/.test(text)) continue; // "max": no limit at this level
      const bytes = Number(text);
      if (bytes > 0 && (limit === undefined || bytes < limit)) limit = bytes;
    }
    if (dir === "/" || dir === ".") break;
  }
  return limit;
}

/**
 * The GOMEMLIMIT value for a job, or undefined for none: the setting's explicit `limit`, else `fraction` of
 * `cgroupBytes`. `false` turns it off; no cgroup limit and no explicit `limit` means none.
 */
export function goMemoryLimitValue(setting: false | GoMemoryLimitSetting | undefined, cgroupBytes: number | undefined): string | undefined {
  if (setting === false) return undefined;
  if (setting?.limit !== undefined) return setting.limit;
  if (cgroupBytes === undefined) return undefined;
  const fraction = setting?.fraction ?? DEFAULT_GO_MEMORY_FRACTION;
  // At least 1 MiB: GOMEMLIMIT=0 would make the collector run flat out.
  return `${Math.max(1, Math.floor((cgroupBytes * fraction) / (1024 * 1024)))}MiB`;
}
