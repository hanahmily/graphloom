// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

/**
 * The constants the issue-fix profile parser (fixprofile.ts) reads: issue-fix re-exports them from its own constants, and
 * pr-maintain, which reads the same profile, shares them through the kit.
 */

/** Arbiter rulings per run before every further design conflict goes to the operator (`review.maxRulings`). */
export const DEFAULT_MAX_RULINGS = 3;
/** The arbiter's model and reasoning effort when the profile does not say (`review.arbiter`). */
export const DEFAULT_ARBITER = { model: "gpt-6-astra", effort: "high" } as const;
/**
 * Command ids the graph itself owns. A profile's own commands (GREEN's
 * further checks and the build checks) take any other id.
 */
export const FIX_COMMAND = {
  regression: "regression",
  changesDiff: "changes-diff",
  deliver: "deliver",
  /** An arbiter's proof test, run by the profile's regression runner in a checkout with the test added. */
  proof: "proof-test",
  /**
   * A behavioral finding's regression test, run by the profile's regression runner: on the reviewed change with
   * only the test added (it must fail by assertion), then on the fix (it must pass) (test-first.ts).
   */
  findingTest: "finding-test",
} as const;

