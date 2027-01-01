// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * Which check suites of a head say something about its CI (docs/design-pr-maintain.md §14.1, §15.3). GitHub may open a suite for an installed app that never
 * reports to it: queued for ever, with no check run. The loop's listing, Merge and `ciState` all count through here.
 */

/** A check suite as `list-check-suites` and `list-pull-states` give it; an older executor leaves `app` or `checkRuns` out. */
export interface Suite {
  /** Its number (`list-check-suites` alone names it), which a workflow run refers to. */
  id?: unknown;
  status?: unknown;
  conclusion?: unknown;
  app?: unknown;
  checkRuns?: unknown;
}

/** GitHub's own CI, whose suite is empty only until its jobs appear. */
const GITHUB_ACTIONS = "github-actions";

/** A check suite is passing when it completed with a conclusion that blocks nothing. */
const PASSING = new Set(["success", "neutral", "skipped"]);
export const passes = (s: Suite): boolean => s.status === "completed" && PASSING.has(String(s.conclusion));

/** Not completed, not one check run, and of a known app other than GitHub Actions. Anything not known counts as a suite to wait for. */
const empty = (s: Suite): boolean => typeof s.status === "string" && s.status !== "completed" && s.checkRuns === 0 && typeof s.app === "string" && s.app !== "" && s.app.toLowerCase() !== GITHUB_ACTIONS;

/** The suites that count, and how many empty ones of other apps were left out. */
export function countedSuites<T extends Suite>(suites: readonly T[]): { counted: T[]; ignored: number } {
  const counted = suites.filter((s) => !empty(s));
  return { counted, ignored: suites.length - counted.length };
}

/** What a reason says of the suites left out. */
export const ignoredText = (ignored: number): string => `${ignored} check suite(s) of apps other than ${GITHUB_ACTIONS} ignored: not completed and without a check run`;

/**
 * GitHub Actions' suite of a workflow run that waits for a maintainer's approval and has started nothing. Whether the run is a leftover
 * (versions.ts) is for who knows its workflow; with check runs, an earlier attempt of it said something, so it counts.
 */
export const awaitsApproval = (s: Suite): boolean => s.status === "completed" && s.conclusion === "action_required" && s.checkRuns === 0 && typeof s.app === "string" && s.app.toLowerCase() === GITHUB_ACTIONS;
