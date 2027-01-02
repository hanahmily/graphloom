// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { ExecutorPin } from "@graphloom/sdk";

export const GRAPH_ID = "pr-maintain";
export const GRAPH_VERSION = "0.30.3";
export const PRIVATE_STATE_SCHEMA = "pr-maintain-private-v1";

/**
 * The nodes (docs/design-pr-maintain.md §3, §13.2): read the pull request; describe it (labels, milestone); carry it onto
 * its base, check it there, push it; or have GitHub update its branch; or approve its CI; or hold it for the maintainer.
 */
export const INSPECT_STAGE = "inspect";
export const DESCRIBE_STAGE = "describe";
export const INTEGRATE_STAGE = "integrate";
export const CHECK_STAGE = "check";
export const PUSH_STAGE = "push";
export const UPDATE_STAGE = "update";
export const APPROVE_STAGE = "approve";
export const MERGE_STAGE = "merge";
export const ROUTE_STAGE = "route";
/** Re-review (§16): asks for a re-review once the author answered a review's open items. */
export const REREVIEW_STAGE = "rereview";
/** Re-approval (§14.6): approves again, as the maintainer, a pull request whose approval a push dismissed and whose change is unchanged. */
export const REAPPROVE_STAGE = "reapprove";
/** CI triage (§18): reruns the failed jobs of an unrelated failure once, before Route's red path. */
export const TRIAGE_STAGE = "triage";
/** Reminding an author who does not answer (§23); a node of the graph only with `reminder.enabled`. */
export const REMIND_STAGE = "remind";
export const HOLD_STAGE = "hold";

export const REQUIREMENT_INSPECTED = "inspected";
export const REQUIREMENT_DESCRIBED = "described";
export const REQUIREMENT_INTEGRATED = "integrated";
export const REQUIREMENT_CHECKED = "checked";
export const REQUIREMENT_PUSHED = "pushed";
export const REQUIREMENT_UPDATED = "updated";
export const REQUIREMENT_APPROVED = "approved";
export const REQUIREMENT_MERGED = "merged";
export const REQUIREMENT_ROUTED = "routed";
export const REQUIREMENT_REREVIEWED = "rereviewed";
export const REQUIREMENT_REAPPROVED = "reapproved";
export const REQUIREMENT_TRIAGED = "triaged";
export const REQUIREMENT_REMINDED = "author-reminded";
export const REQUIREMENT_HELD = "held";

export const CODING_AGENT: ExecutorPin = { id: "graphloom.coding-agent/run", version: "1" };
export const GET_PULL: ExecutorPin = { id: "graphloom.github/get-pull", version: "1" };
export const PUSH_BRANCH: ExecutorPin = { id: "graphloom.github/push-branch", version: "1" };
export const UPDATE_PULL_BRANCH: ExecutorPin = { id: "graphloom.github/update-pull-branch", version: "1" };
export const LIST_LABELS: ExecutorPin = { id: "graphloom.github/list-labels", version: "1" };
export const LIST_PULL_FILES: ExecutorPin = { id: "graphloom.github/list-pull-files", version: "1" };
export const LIST_PULL_REVIEWS: ExecutorPin = { id: "graphloom.github/list-pull-reviews", version: "1" };
export const LIST_PULL_COMMITS: ExecutorPin = { id: "graphloom.github/list-pull-commits", version: "1" };
export const LIST_PULL_REVIEW_COMMENTS: ExecutorPin = { id: "graphloom.github/list-pull-review-comments", version: "1" };
export const LIST_CHECK_SUITES: ExecutorPin = { id: "graphloom.github/list-check-suites", version: "1" };
export const MERGE_PULL_REQUEST: ExecutorPin = { id: "graphloom.github/merge-pull-request", version: "1" };
/** The merge queue (§19), for `merge.via: "queue"` only: the write that adds a pull request, and its queue history. */
export const ENQUEUE_PULL_REQUEST: ExecutorPin = { id: "graphloom.github/enqueue-pull-request", version: "1" };
export const LIST_QUEUE_HISTORY: ExecutorPin = { id: "graphloom.github/list-queue-history", version: "1" };
/** What the pull requests' authors wrote (§16.6) and who did what on them (§23), for the loop hook with `route.reReview.onReply` or `reminder.enabled` only. */
export const LIST_PULL_ACTIVITY: ExecutorPin = { id: "graphloom.github/list-pull-activity", version: "1" };
export const APPROVE_PULL: ExecutorPin = { id: "graphloom.github/approve-pull", version: "1" };
export const LIST_REVIEW_DISMISSALS: ExecutorPin = { id: "graphloom.github/list-review-dismissals", version: "1" };
export const COMPARE_COMMITS: ExecutorPin = { id: "graphloom.github/compare-commits", version: "1" };
export const LIST_COMMIT_STATUSES: ExecutorPin = { id: "graphloom.github/list-commit-statuses", version: "1" };
export const TRANSITION_STAGE_LABEL: ExecutorPin = { id: "graphloom.github/transition-stage-label", version: "1" };
export const GET_ISSUE: ExecutorPin = { id: "graphloom.github/get-issue", version: "1" };
export const LIST_MILESTONES: ExecutorPin = { id: "graphloom.github/list-milestones", version: "1" };
export const LIST_WORKFLOW_RUNS: ExecutorPin = { id: "graphloom.github/list-workflow-runs", version: "1" };
export const APPROVE_WORKFLOW_RUN: ExecutorPin = { id: "graphloom.github/approve-workflow-run", version: "1" };
/** Which workflow files a waiting run uses (§22): one commit with its workflow files, and the base's versions by when they landed. */
export const GET_COMMIT: ExecutorPin = { id: "graphloom.github/get-commit", version: "1" };
export const LIST_BRANCH_VERSIONS: ExecutorPin = { id: "graphloom.github/list-branch-versions", version: "1" };
export const LIST_ISSUE_COMMENTS: ExecutorPin = { id: "graphloom.github/list-issue-comments", version: "1" };
export const ADD_LABELS: ExecutorPin = { id: "graphloom.github/add-labels", version: "1" };
export const UPDATE_ISSUE: ExecutorPin = { id: "graphloom.github/update-issue", version: "1" };
export const LIST_JOBS: ExecutorPin = { id: "graphloom.github/list-jobs", version: "1" };
export const GET_JOB_LOG: ExecutorPin = { id: "graphloom.github/get-job-log", version: "1" };
export const RERUN_FAILED_JOBS: ExecutorPin = { id: "graphloom.github/rerun-failed-jobs", version: "1" };
export const CREATE_ISSUE_COMMENT: ExecutorPin = { id: "graphloom.github/create-issue-comment", version: "1" };

/** A stage label the maintainer may still set by hand; pr-maintain applies it nowhere and the other graphs treat it as a stage label (ambiguity check). */
export const HOLD_LABEL = "gl:needs-maintainer";
/** The label pr-review sets when nothing is open: the pull request is about to merge, so a behind branch is due. */
export const REVIEW_PASSED_LABEL = "gl:review-passed";
/** The stage labels (docs/design-pr-triage-loop.md §3): whose turn it is, or which review graph runs next. */
export const STAGE_INTAKE_REVIEW = "gl:intake-review";
export const STAGE_CODE_REVIEW = "gl:code-review";
export const STAGE_AWAITING_AUTHOR = "gl:awaiting-author";
export const STAGE_LABELS = [STAGE_INTAKE_REVIEW, STAGE_CODE_REVIEW, STAGE_AWAITING_AUTHOR, HOLD_LABEL, REVIEW_PASSED_LABEL] as const;
/** The repository's label for a documents-only pull request. */
export const DOCUMENTATION_LABEL = "documentation";
/** Changed files GitHub's file read returns in one page; a pull request with more is never documents-only. */
export const MAX_DESCRIBE_FILES = 1000;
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
  notListed: "not-listed",
  described: "described",
  documentsOnly: "documents-only",
  updated: "updated",
  approved: "approved",
  nothingToApprove: "nothing-to-approve",
  held: "held",
  merged: "merged",
  mergeReady: "merge-ready",
  mergeWaiting: "merge-waiting",
  mergeDryRun: "merge-dry-run",
  queued: "queued",
  queueDryRun: "queue-dry-run",
  queueReturned: "queue-returned",
  routed: "routed",
  routeWaiting: "route-waiting",
  routeDryRun: "route-dry-run",
  routeMoved: "route-moved",
  reReviewRequested: "re-review-requested",
  reReviewWaiting: "re-review-waiting",
  reReviewDryRun: "re-review-dry-run",
  advanced: "advanced",
  advanceDryRun: "advance-dry-run",
  roundCap: "round-cap",
  reapproved: "reapproved",
  notReapproved: "not-reapproved",
  ciRerun: "ci-rerun",
  ciTriageDryRun: "ci-triage-dry-run",
  reminded: "reminded",
  notReminded: "not-reminded",
  reminderDryRun: "reminder-dry-run",
} as const;

/**
 * After Update has a new head (docs/design-pr-maintain.md §13.4, §13.7): how long the one `list-workflow-runs` read waits for
 * the new head's workflow runs to appear (GitHub creates them a little after the push), reading again every
 * `APPROVE_RUNS_POLL_MS` until one shows. No run within the wait ends the run `updated`; the next tick approves.
 * The executor clamps the wait to three quarters of its job timeout, which is `APPROVE_RUNS_JOB_TIMEOUT_MS` unless the
 * operator's ceiling for the executor (`maxTimeoutMs`) is lower.
 */
export const APPROVE_RUNS_WAIT_MS = 120_000;
export const APPROVE_RUNS_POLL_MS = 5_000;
export const APPROVE_RUNS_JOB_TIMEOUT_MS = 180_000;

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
