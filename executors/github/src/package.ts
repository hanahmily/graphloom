// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import { fileURLToPath } from "node:url";
import type { ExecutorBinding, ExecutorPackageManifest } from "@graphloom/sdk";
import { GITHUB_API_URL_ENV } from "./client.js";

/** Credential binding name the write executors (and authenticated reads) request. */
export const GITHUB_CREDENTIAL = "github";

/** Qualified ids served by this package. */
export const GITHUB_EXECUTOR_IDS = [
  "graphloom.github/list-issues",
  "graphloom.github/list-pulls",
  "graphloom.github/get-issue",
  "graphloom.github/get-pull",
  "graphloom.github/get-viewer",
  "graphloom.github/get-file",
  "graphloom.github/list-issue-comments",
  "graphloom.github/list-issue-timeline",
  "graphloom.github/list-issue-closing-pulls",
  "graphloom.github/list-issue-relations",
  "graphloom.github/list-milestone-open-issues",
  "graphloom.github/list-labels",
  "graphloom.github/list-milestones",
  "graphloom.github/list-pull-files",
  "graphloom.github/list-pull-commits",
  "graphloom.github/list-pull-reviews",
  "graphloom.github/list-pull-review-comments",
  "graphloom.github/list-review-threads",
  "graphloom.github/list-pull-states",
  "graphloom.github/list-check-runs",
  "graphloom.github/list-check-suites",
  "graphloom.github/list-commit-statuses",
  "graphloom.github/list-workflow-runs",
  "graphloom.github/list-jobs",
  "graphloom.github/get-job-log",
  "graphloom.github/list-commits",
  "graphloom.github/list-review-dismissals",
  "graphloom.github/compare-commits",
  "graphloom.github/get-commit",
  "graphloom.github/list-branch-versions",
  "graphloom.github/list-queue-history",
  "graphloom.github/list-pull-activity",
  "graphloom.github/create-issue-comment",
  "graphloom.github/create-pull",
  "graphloom.github/create-pull-review",
  "graphloom.github/add-labels",
  "graphloom.github/remove-labels",
  "graphloom.github/transition-stage-label",
  "graphloom.github/update-issue",
  "graphloom.github/approve-workflow-run",
  "graphloom.github/rerun-failed-jobs",
] as const;

/** Host-facing declaration; the host runs `entryModule` in an executor process and never imports it. */
export const githubExecutorPackage: ExecutorPackageManifest = {
  name: "@graphloom/executor-github",
  entryModule: fileURLToPath(new URL("./executors.js", import.meta.url)),
  executorIds: GITHUB_EXECUTOR_IDS,
  credentials: [GITHUB_CREDENTIAL],
  configEnv: [GITHUB_API_URL_ENV],
};

/** `--offline`'s stand-in entry module (docs/design-graph-rehearsal.md §4.6): swapped in for `githubExecutorPackage.entryModule` to replay recorded reads instead of making real ones. */
export const githubRehearsalModule = fileURLToPath(new URL("./rehearsal/github-standin.js", import.meta.url));

export interface GitHubBindingOptions {
  /** Token for the `github` credential binding. */
  token?: string;
  /**
   * Allow write executors (comments, reviews, pull requests, labels, edits).
   * Off by default: installing the package grants only reads.
   */
  allowWrites?: boolean;
  /** GitHub API base URL (GitHub Enterprise or a test server). */
  baseUrl?: string;
  /** The most wall clock (ms) a job may ask for (`JobSpec.timeoutMs`; the default stays 30 s). */
  maxTimeoutMs?: number;
}

/**
 * What a read that waits may ask for: `list-workflow-runs` with `waitMs` (docs/design-pr-maintain.md §13.7) asks for 180 s,
 * and waits at most three quarters of it.
 */
export const GITHUB_MAX_JOB_TIMEOUT_MS = 180_000;

/** Translate GitHub-specific operator settings into a generic executor binding. */
export function githubBinding(options: GitHubBindingOptions = {}): ExecutorBinding {
  return {
    allowedEffects: options.allowWrites === true ? ["read", "write"] : ["read"],
    ...(options.token !== undefined ? { credentials: { [GITHUB_CREDENTIAL]: options.token } } : {}),
    ...(options.baseUrl !== undefined ? { env: { [GITHUB_API_URL_ENV]: options.baseUrl } } : {}),
    ...(options.maxTimeoutMs !== undefined ? { maxTimeoutMs: options.maxTimeoutMs } : {}),
  };
}

/** The credential binding the push executor reads (the runner config's `github.pushTokenEnv`). */
export const GITHUB_PUSH_CREDENTIAL = "github-push";
/** Non-secret configuration: the base URL git pushes to (`<url>/<owner>/<name>.git`); derived from the API URL when unset. */
export const GITHUB_GIT_URL_ENV = "GRAPHLOOM_GITHUB_GIT_URL";
/** The push package's executors: each moves or creates a branch, so each needs the push token. */
export const GITHUB_PUSH_EXECUTOR_IDS = ["graphloom.github/push-branch", "graphloom.github/publish-branch", "graphloom.github/update-pull-branch"] as const;

/**
 * The push package (`push.ts`): `git push --force-with-lease` of a pull request's own head branch, and GitHub's own
 * branch update of a pull request (`update-pull-branch`, `update.ts`). It runs `git`, so it is unrestricted and its own
 * package, apart from the sandboxed reads and writes, with its own credential.
 */
export const githubPushExecutorPackage: ExecutorPackageManifest = {
  name: "@graphloom/executor-github/push",
  entryModule: fileURLToPath(new URL("./push.js", import.meta.url)),
  executorIds: GITHUB_PUSH_EXECUTOR_IDS,
  credentials: [GITHUB_PUSH_CREDENTIAL],
  configEnv: [GITHUB_API_URL_ENV, GITHUB_GIT_URL_ENV],
  isolation: "unrestricted",
};

export interface GitHubPushBindingOptions {
  /** Token for the `github-push` credential; without one the binding grants only the read effect, so a push is refused. */
  token?: string;
  /** GitHub API base URL (GitHub Enterprise or a test server). */
  baseUrl?: string;
  /** Where git pushes, when not derived from the API URL. */
  gitUrl?: string;
}

/** The push package's binding: writes only with a token; always `allowUnrestricted`, the package runs git. */
export function githubPushBinding(options: GitHubPushBindingOptions = {}): ExecutorBinding & { allowUnrestricted: true } {
  const env = {
    ...(options.baseUrl !== undefined ? { [GITHUB_API_URL_ENV]: options.baseUrl } : {}),
    ...(options.gitUrl !== undefined ? { [GITHUB_GIT_URL_ENV]: options.gitUrl } : {}),
  };
  return {
    allowedEffects: options.token !== undefined && options.token !== "" ? ["read", "write"] : ["read"],
    ...(options.token !== undefined && options.token !== "" ? { credentials: { [GITHUB_PUSH_CREDENTIAL]: options.token } } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    allowUnrestricted: true,
  };
}

/** The credential binding the merge executor reads (the runner config's `github.mergeTokenEnv`). */
export const GITHUB_MERGE_CREDENTIAL = "github-merge";
/** The merge package's executors: each lands a pull request on its base branch, directly or through GitHub's merge queue. */
export const GITHUB_MERGE_EXECUTOR_IDS = ["graphloom.github/merge-pull-request", "graphloom.github/enqueue-pull-request"] as const;

/**
 * The merge package (`merge.ts`, docs/design-pr-maintain.md §14): a squash merge of a pull request, and adding one to its base
 * branch's merge queue (`enqueue-pull-request`, `enqueue.ts`, §19), which merges it once its checks pass. It makes GitHub API
 * calls only, so it is sandboxed like the main package, but it is its own package with its own credential: the merge token
 * reaches no other package, and no other token reaches this one.
 */
export const githubMergeExecutorPackage: ExecutorPackageManifest = {
  name: "@graphloom/executor-github/merge",
  entryModule: fileURLToPath(new URL("./merge.js", import.meta.url)),
  executorIds: GITHUB_MERGE_EXECUTOR_IDS,
  credentials: [GITHUB_MERGE_CREDENTIAL],
  configEnv: [GITHUB_API_URL_ENV],
};

export interface GitHubMergeBindingOptions {
  /** Token for the `github-merge` credential; without one the binding grants only the read effect, so a merge or an enqueue is refused. */
  token?: string;
  /** GitHub API base URL (GitHub Enterprise or a test server). */
  baseUrl?: string;
}

/** The merge package's binding: writes only with a token. */
export function githubMergeBinding(options: GitHubMergeBindingOptions = {}): ExecutorBinding {
  return {
    allowedEffects: options.token !== undefined && options.token !== "" ? ["read", "write"] : ["read"],
    ...(options.token !== undefined && options.token !== "" ? { credentials: { [GITHUB_MERGE_CREDENTIAL]: options.token } } : {}),
    ...(options.baseUrl !== undefined ? { env: { [GITHUB_API_URL_ENV]: options.baseUrl } } : {}),
  };
}

/** The credential binding the approve executor reads (the runner config's `github.approveTokenEnv`). */
export const GITHUB_APPROVE_CREDENTIAL = "github-approve";
/** The approve package's executors. */
export const GITHUB_APPROVE_EXECUTOR_IDS = ["graphloom.github/approve-pull"] as const;

/**
 * The approve package (`approve.ts`, docs/design-pr-maintain.md §14.6): an `APPROVE` review bound to a commit, the automatic
 * re-approval of a pull request whose approval a push dismissed. GitHub API calls only, so it is sandboxed like the main package,
 * but its own package with its own credential: the approve token reaches no other package, and no other token reaches this one.
 */
export const githubApproveExecutorPackage: ExecutorPackageManifest = {
  name: "@graphloom/executor-github/approve",
  entryModule: fileURLToPath(new URL("./approve.js", import.meta.url)),
  executorIds: GITHUB_APPROVE_EXECUTOR_IDS,
  credentials: [GITHUB_APPROVE_CREDENTIAL],
  configEnv: [GITHUB_API_URL_ENV],
};

export interface GitHubApproveBindingOptions {
  /** Token for the `github-approve` credential; without one the binding grants only the read effect, so an approval is refused. */
  token?: string;
  /** GitHub API base URL (GitHub Enterprise or a test server). */
  baseUrl?: string;
}

/** The approve package's binding: writes only with a token. */
export function githubApproveBinding(options: GitHubApproveBindingOptions = {}): ExecutorBinding {
  return {
    allowedEffects: options.token !== undefined && options.token !== "" ? ["read", "write"] : ["read"],
    ...(options.token !== undefined && options.token !== "" ? { credentials: { [GITHUB_APPROVE_CREDENTIAL]: options.token } } : {}),
    ...(options.baseUrl !== undefined ? { env: { [GITHUB_API_URL_ENV]: options.baseUrl } } : {}),
  };
}

/** The credential binding the close executor reads (the runner config's `github.closeTokenEnv`). */
export const GITHUB_CLOSE_CREDENTIAL = "github-close";
/** The close package's executors. */
export const GITHUB_CLOSE_EXECUTOR_IDS = ["graphloom.github/close-pull"] as const;

/**
 * The close package (`close.ts`, docs/design-pr-intake-review.md §9): closes one pull request, the intake review's last step for a
 * pull request the maintainer judged invalid. GitHub API calls only, so it is sandboxed like the main package, but its own package
 * with its own credential: the close token reaches no other package, and no other token reaches this one.
 */
export const githubCloseExecutorPackage: ExecutorPackageManifest = {
  name: "@graphloom/executor-github/close",
  entryModule: fileURLToPath(new URL("./close.js", import.meta.url)),
  executorIds: GITHUB_CLOSE_EXECUTOR_IDS,
  credentials: [GITHUB_CLOSE_CREDENTIAL],
  configEnv: [GITHUB_API_URL_ENV],
};

export interface GitHubCloseBindingOptions {
  /** Token for the `github-close` credential; without one the binding grants only the read effect, so a close is refused. */
  token?: string;
  /** GitHub API base URL (GitHub Enterprise or a test server). */
  baseUrl?: string;
}

/** The close package's binding: writes only with a token. */
export function githubCloseBinding(options: GitHubCloseBindingOptions = {}): ExecutorBinding {
  return {
    allowedEffects: options.token !== undefined && options.token !== "" ? ["read", "write"] : ["read"],
    ...(options.token !== undefined && options.token !== "" ? { credentials: { [GITHUB_CLOSE_CREDENTIAL]: options.token } } : {}),
    ...(options.baseUrl !== undefined ? { env: { [GITHUB_API_URL_ENV]: options.baseUrl } } : {}),
  };
}

/** The credential name of the report package: filled only by the runner config's `github.reportTokenEnv`. */
export const GITHUB_REPORT_CREDENTIAL = "github-report";
/** The report package's executors. */
export const GITHUB_REPORT_EXECUTOR_IDS = ["graphloom.github/publish-report"] as const;

/**
 * The report package (`publish.ts`, docs/design-pr-review-graph.md §6.11.1): publishes a review's HTML report into the
 * reports repository. GitHub API calls only, so it is sandboxed like the main package, but its own package with its own
 * credential: the report token reaches no other package, and no other token reaches this one.
 */
export const githubReportExecutorPackage: ExecutorPackageManifest = {
  name: "@graphloom/executor-github/report",
  entryModule: fileURLToPath(new URL("./publish.js", import.meta.url)),
  executorIds: GITHUB_REPORT_EXECUTOR_IDS,
  credentials: [GITHUB_REPORT_CREDENTIAL],
  configEnv: [GITHUB_API_URL_ENV],
};

export interface GitHubReportBindingOptions {
  /** Token for the `github-report` credential; without one the binding grants only the read effect, so a publish is refused. */
  token?: string;
  /** GitHub API base URL (GitHub Enterprise or a test server). */
  baseUrl?: string;
}

/** The report package's binding: writes only with a token. */
export function githubReportBinding(options: GitHubReportBindingOptions = {}): ExecutorBinding {
  return {
    allowedEffects: options.token !== undefined && options.token !== "" ? ["read", "write"] : ["read"],
    ...(options.token !== undefined && options.token !== "" ? { credentials: { [GITHUB_REPORT_CREDENTIAL]: options.token } } : {}),
    ...(options.baseUrl !== undefined ? { env: { [GITHUB_API_URL_ENV]: options.baseUrl } } : {}),
  };
}
