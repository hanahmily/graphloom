// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { profileFor } from "./kit/projectreview.js";
import { ProfileError } from "./profile.js";

/**
 * How a review round's pending findings are split over verification jobs (design:
 * docs/design-issue-fix-graph.md, "Verifying findings in parallel"). The split reads the findings'
 * order and the profile only, never timing or the runner's capacity, so the evidence a batch leaves
 * is the same on every run and every replay.
 */

/** Verification jobs one round holds at most when the profile says nothing: one, as before 0.38.0. */
export const DEFAULT_VERIFICATION_CONCURRENCY = 1;
/** The most a profile may ask for: a batch is at most this many jobs. */
export const MAX_VERIFICATION_CONCURRENCY = 8;

/**
 * `verification.concurrency` of the task's profile: how many jobs the findings of a round are split
 * over. The runner's `maxConcurrentAgentJobs` decides how many run at once; with the default of one,
 * the jobs run in turn.
 */
export function verificationConcurrency(config: unknown): number {
  const profile = (config === undefined ? undefined : profileFor(config, "issue-fix")) as { verification?: unknown } | undefined;
  const verification = profile?.verification;
  if (verification === undefined) return DEFAULT_VERIFICATION_CONCURRENCY;
  if (verification === null || typeof verification !== "object" || Array.isArray(verification)) throw new ProfileError("verification must be an object");
  const asked = (verification as { concurrency?: unknown }).concurrency;
  if (asked === undefined) return DEFAULT_VERIFICATION_CONCURRENCY;
  if (typeof asked !== "number" || !Number.isSafeInteger(asked) || asked < 1 || asked > MAX_VERIFICATION_CONCURRENCY) {
    throw new ProfileError(`verification.concurrency must be a whole number from 1 to ${MAX_VERIFICATION_CONCURRENCY}`);
  }
  return asked;
}

/**
 * `items` in `jobs` groups of consecutive items, the earlier groups taking the extra item when they
 * do not divide evenly: the same items always split the same way. Never more groups than items.
 */
export function splitInOrder<T>(items: readonly T[], jobs: number): T[][] {
  const groups = Math.max(1, Math.min(jobs, items.length));
  const base = Math.floor(items.length / groups);
  const extra = items.length % groups;
  const out: T[][] = [];
  let at = 0;
  for (let g = 0; g < groups; g++) {
    const size = base + (g < extra ? 1 : 0);
    out.push(items.slice(at, at + size));
    at += size;
  }
  return out.filter((group) => group.length > 0);
}

const TAG = "verify:";

/** The job tag naming the findings a verification job was given, copied by the controller into its evidence. Runs of consecutive `F<n>` ids are written as ranges, `F3-F9`. */
export function verificationTag(ids: readonly string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < ids.length; ) {
    const n = /^F(\d+)$/.exec(ids[i]!)?.[1];
    let j = i;
    while (n !== undefined && j + 1 < ids.length && ids[j + 1] === `F${Number(n) + (j + 1 - i)}`) j += 1;
    parts.push(j > i ? `${ids[i]}-${ids[j]}` : ids[i]!);
    i = j + 1;
  }
  return `${TAG}${parts.join(",")}`;
}

/** The findings a verification run's tag names, or undefined for a run from before the tag (it was given every pending finding). */
export function taggedFindings(tag: string | undefined): string[] | undefined {
  if (tag === undefined || !tag.startsWith(TAG)) return undefined;
  return tag.slice(TAG.length).split(",").filter((part) => part !== "").flatMap((part) => {
    const range = /^F(\d+)-F(\d+)$/.exec(part);
    if (range === null) return [part];
    const [from, to] = [Number(range[1]), Number(range[2])];
    return Array.from({ length: Math.max(0, to - from + 1) }, (_, k) => `F${from + k}`);
  });
}
