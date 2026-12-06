// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { ExecutorPin } from "@graphloom/sdk";

export const GRAPH_ID = "pr-maintain";
export const GRAPH_VERSION = "0.1.0";
export const PRIVATE_STATE_SCHEMA = "pr-maintain-private-v1";

/** The nodes, in order (docs/design-pr-maintain.md §3): read the pull request, carry it onto its base, check it there, push it. */
export const INSPECT_STAGE = "inspect";
export const INTEGRATE_STAGE = "integrate";
export const CHECK_STAGE = "check";
export const PUSH_STAGE = "push";

export const REQUIREMENT_INSPECTED = "inspected";
export const REQUIREMENT_INTEGRATED = "integrated";
export const REQUIREMENT_CHECKED = "checked";
export const REQUIREMENT_PUSHED = "pushed";

export const CODING_AGENT: ExecutorPin = { id: "graphloom.coding-agent/run", version: "1" };
export const GET_PULL: ExecutorPin = { id: "graphloom.github/get-pull", version: "1" };
export const PUSH_BRANCH: ExecutorPin = { id: "graphloom.github/push-branch", version: "1" };
/** The loop's one read: the open pull requests with GitHub's merge state. */
export const LIST_PULL_STATES = "graphloom.github/list-pull-states";

/** The graph's own command ids; a profile command may not take one (the issue-fix profile's ids are plain words). */
export const COMMAND = {
  status: "pr-status",
  apply: "pr-apply",
  compose: "pr-compose",
} as const;
/** A regression test of the pull request, numbered from 1: `pr-test-1`. */
export const TEST_COMMAND_PREFIX = "pr-test-";

/**
 * Success outcomes (`StopSpec.outcome`): every one leaves nothing on the run's branch to deliver
 * (`nothingToDeliver`): either the push happened, or there was nothing to do.
 */
export const OUTCOME = {
  pushed: "pushed",
  upToDate: "up-to-date",
  mergeable: "mergeable",
  closed: "closed",
  superseded: "superseded",
} as const;

/** Moves of the base in one run (issue-fix's Integrate has the same bound). */
export const MAX_BASE_MOVES = 3;
/** Resolver jobs for one conflicted carry-over before the conflict goes to the operator. */
export const MAX_RESOLUTIONS = 2;
/** Conflicted files a resolver is handed; more go to the operator at once (the controller's refresh record keeps 32). */
export const MAX_CONFLICTS = 32;
/** Regression tests of the pull request run in its checks (the command executor runs at most 16 commands in one job). */
export const MAX_TESTS = 8;
/** Push attempts whose outcome stayed unknown before the run stops for the operator. */
export const MAX_PUSH_ATTEMPTS = 2;
/** Bytes of one side's diff of a conflicted file handed to the resolver. */
export const MAX_DIFF_BYTES = 6_000;
