// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The task's request (docs/design-pr-maintain.md §4): `Keep <owner>/<repo>#<N> current.`, or with the head commit the
 * task was written for, `Keep <owner>/<repo>#<N> at <40-hex> current.` (what `graphloom task new pr-maintain` and the
 * loop write). The pull request's URL may stand for `owner/repo#N`. With a head commit, a pull request that has moved
 * on since is not this task's: the run ends `superseded`.
 */
import type { Profile } from "./profile.js";

export interface PullRef {
  owner: string;
  repo: string;
  number: number;
  /** The head commit the task was written for, when it names one. */
  head?: string;
  /** The loop listed it for a re-review check (docs/design-pr-maintain.md §16): `… at <head> (re-review check)`. */
  reReview?: boolean;
  /** The loop listed it for a re-approval check (docs/design-pr-maintain.md §14.6): `… at <head> (re-approval check)`. */
  reApproval?: boolean;
  /** The loop listed it because its author may be due a reminder (docs/design-pr-maintain.md §23): `… (author reminder check)`, with no head. */
  reminder?: boolean;
}

/** What a re-review subject's task argument ends with, after the head (§16). */
export const REREVIEW_SUFFIX = "(re-review check)";
/** What a re-approval subject's task argument ends with, after the head (§14.6). */
export const REAPPROVAL_SUFFIX = "(re-approval check)";
/** What a reminder subject's task argument ends with, after the pull request (§23): a merge of the base moves the head and leaves the reminder due, so it names none. */
export const REMINDER_SUFFIX = "(author reminder check)";

const NAME = "[A-Za-z0-9_.-]{1,100}";
const PULL = `(?:(${NAME})/(${NAME})#(\\d{1,9})|https://github\\.com/(${NAME})/(${NAME})/pull/(\\d{1,9}))`;

/** `owner/repo#N` (or its URL), optionally followed by ` at <40-hex>`: the loop's task argument and `task new`'s. */
export function parsePullText(text: string): PullRef | undefined {
  const m = new RegExp(`^${PULL}(?: at ([0-9a-f]{40})( \\(re-review check\\)| \\(re-approval check\\))?|( \\(author reminder check\\)))?$`).exec(text.trim());
  if (m === null) return undefined;
  const number = Number(m[3] ?? m[6]);
  if (!Number.isSafeInteger(number) || number < 1) return undefined;
  return { owner: (m[1] ?? m[4])!, repo: (m[2] ?? m[5])!, number, ...(m[7] !== undefined ? { head: m[7] } : {}), ...(m[8] === " (re-review check)" ? { reReview: true } : {}), ...(m[8] === " (re-approval check)" ? { reApproval: true } : {}), ...(m[9] !== undefined ? { reminder: true } : {}) };
}

/** The request's text for a pull request. */
export function requestText(pull: Pick<PullRef, "owner" | "repo" | "number">, head?: string): string {
  return `Keep ${pull.owner}/${pull.repo}#${pull.number}${head !== undefined ? ` at ${head}` : ""} current.`;
}

/** The pull request the request names, in the profile's repository, or why the task is not one pr-maintain can run. */
export function requestedPull(request: string, profile: Pick<Profile, "owner" | "repo">): PullRef | { problem: string } {
  const m = /^Keep (.+) current\.?$/.exec(request.trim());
  const pull = m === null ? undefined : parsePullText(m[1]!);
  if (pull === undefined) {
    return { problem: `the request must be "Keep <owner>/<repo>#<N>[ at <40-hex head commit>[ (re-review check)|(re-approval check)]| (author reminder check)] current." (graphloom task new pr-maintain writes it), got ${JSON.stringify(request.trim().slice(0, 200))}` };
  }
  if (`${pull.owner}/${pull.repo}`.toLowerCase() !== `${profile.owner}/${profile.repo}`.toLowerCase()) {
    return { problem: `the request names ${pull.owner}/${pull.repo}, but the profile's project is ${profile.owner}/${profile.repo}` };
  }
  return pull;
}
