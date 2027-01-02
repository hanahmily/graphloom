// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { ExecutorPin } from "@graphloom/sdk";

export const GRAPH_ID = "ci-failure-scan";
export const GRAPH_VERSION = "0.8.0";
export const PRIVATE_STATE_SCHEMA = "ci-failure-scan-private-v1";

/** The nodes, in order: scan -> extract -> cluster -> summarize (docs/design-ci-failure-graph.md §3.1). Scan and Summarize are terminal. */
export const SCAN_STAGE = "scan";
export const EXTRACT_STAGE = "extract";
export const CLUSTER_STAGE = "cluster";
export const SUMMARIZE_STAGE = "summarize";
export const ANALYZE_STAGE = "analyze";
export const COVERED_STAGE = "covered";
export const FIX_STAGE = "fix";
export const REVIEW_STAGE = "review";
export const DELIVER_STAGE = "deliver";
export const STAGE_ORDER = [SCAN_STAGE, EXTRACT_STAGE, CLUSTER_STAGE, SUMMARIZE_STAGE, ANALYZE_STAGE, COVERED_STAGE, FIX_STAGE, REVIEW_STAGE, DELIVER_STAGE] as const;

export const REQUIREMENT_WINDOW = "window-listed";
export const REQUIREMENT_EXCERPTS = "excerpts-recorded";
export const REQUIREMENT_CLUSTERS = "clusters-recorded";
export const REQUIREMENT_SUMMARY = "summary-recorded";
export const REQUIREMENT_ROOT_CAUSE = "root-cause-evidenced";
export const REQUIREMENT_COVERAGE = "coverage-recorded";
export const REQUIREMENT_FIX = "fix-verified";
export const REQUIREMENT_REVIEW = "review-converged";
export const REQUIREMENT_DELIVERY = "delivery-whole";

/** `StopSpec.outcome` labels: `quiet` ends the run at Scan with no failure, `scanned` ends it at Summarize. */
export const QUIET_OUTCOME = "quiet";
export const SCANNED_OUTCOME = "scanned";
/** Analyze ran for at least one cluster group (whatever it established): the causes are in the result as leads. */
export const ANALYZED_OUTCOME = "analyzed";
/** Every cause Analyze established is already being fixed, fixed on the base, or too unsure to act on: nothing to fix. */
export const COVERED_OUTCOME = "covered";
/** Fix could not make a verified change (no reproduction, a failing check, a protected path, a review that asked for changes). */
export const UNFIXED_OUTCOME = "unfixed";
/** A verified, reviewed fix is a local branch with its commit and pull request text, nothing pushed. */
export const PROPOSED_OUTCOME = "proposed";
export const FIX_CONTRACT = "ci-fix-v1";
export const REVIEW_CONTRACT = "ci-fix-review-v1";

/** The read-only agent that analyses a cluster group, and the result contract it answers with (design §3.5). */
export const CODING_AGENT: ExecutorPin = { id: "graphloom.coding-agent/run", version: "1" };
export const ROOT_CAUSE_CONTRACT = "ci-root-cause-v1";

/** The executors the graph reads with (a plugin cannot import the package; the ids and the version are the contract). */
export const LIST_WORKFLOW_RUNS: ExecutorPin = { id: "graphloom.github/list-workflow-runs", version: "1" };
export const LIST_JOBS: ExecutorPin = { id: "graphloom.github/list-jobs", version: "1" };
export const GET_JOB_LOG: ExecutorPin = { id: "graphloom.github/get-job-log", version: "1" };
/** The pull request reads of Already covered? (the runner's read token serves them with the Actions reads). */
export const LIST_PULLS: ExecutorPin = { id: "graphloom.github/list-pulls", version: "1" };
export const LIST_PULL_FILES: ExecutorPin = { id: "graphloom.github/list-pull-files", version: "1" };
export const COVERED_READS: readonly ExecutorPin[] = [LIST_PULLS, LIST_PULL_FILES];
export const READ_EXECUTORS: readonly ExecutorPin[] = [LIST_WORKFLOW_RUNS, LIST_JOBS, GET_JOB_LOG];
/** The runner config key that serves the reads (the GitHub token of `github.tokenEnv`; the plugin never sees it). */
/** The report executor (the pr-reports pages repository), served on `github.reportTokenEnv`; the only GitHub write this graph has, off by default. */
export const PUBLISH_REPORT: ExecutorPin = { id: "graphloom.github/publish-report", version: "1" };
/** `deliver.mode: "draft-pr"` (design §5.1): the push of the fix branch to the operator's fork, and the draft pull request. Served on `github.pushTokenEnv` and `github.writeTokenEnv`. */
export const PUBLISH_BRANCH: ExecutorPin = { id: "graphloom.github/publish-branch", version: "1" };
export const CREATE_PULL: ExecutorPin = { id: "graphloom.github/create-pull", version: "1" };
export const PUSH_GRANT = "github.pushTokenEnv";
export const WRITE_GRANT = "github.writeTokenEnv";
export const REPORT_GRANT = "github.reportTokenEnv";
export const READ_GRANT = "github.tokenEnv";

/** The ledger: a Git ref in the run's repository, advanced by compare-and-swap (design §2.4). */
export const LEDGER_REF = "refs/graphloom/ci-failures";
export const COMMAND = { ledgerRead: "ledger-read", ledgerWrite: "ledger-write", summaryRecord: "summary-record" } as const;
/** The ids of Analyze's commands for the cluster `fp`: the claim in the ledger and the check of the citations in the repository. */
export const claimCommandId = (fp: string): string => `claim-${fp}`;
export const fixClaimCommandId = (fp: string): string => `fixclaim-${fp}`;
/** Fix's reproduction of a flaky failure (design §3.7): its claim, the search for the test's package, the repeated run at the base, and the proof runs with the change. */
export const fixCheckCommandId = (fp: string): string => `fixcheck-${fp}`;
export const reproClaimCommandId = (fp: string): string => `reproclaim-${fp}`;
export const locateCommandId = (fp: string): string => `locate-${fp}`;
export const reproCommandId = (fp: string): string => `repro-${fp}`;
export const verifyCommandId = (fp: string): string => `verify-${fp}`;
export const citeCommandId = (fp: string): string => `cite-${fp}`;
/** Recorded in place of the claim when the runner does not serve the read of a pull request's files: that cluster is skipped, not claimed. */
export const pullSkipCommandId = (fp: string): string => `pullskip-${fp}`;
/** `ledger-write` exits with this code when the compare-and-swap lost three races. */
export const LEDGER_MOVED = 75;

/** What one `list-workflow-runs` call may read: a page of 100, up to this many pages (the executor takes 10). */
export const RUNS_PER_PAGE = 100;
/** The log bytes a `get-job-log` call returns (a tenth of the executor's cap), and its error windows. */
export const LOG_FETCH_BYTES = 65_536;
export const LOG_WINDOWS = 5;
export const LOG_BEFORE_LINES = 40;
export const LOG_AFTER_LINES = 20;
/** Earlier attempts of a run read besides its latest, to see a job that failed and later passed. */
export const MAX_EARLIER_ATTEMPTS = 3;

/** The summary record is at most this many bytes (the janitor's record bound; a command report holds 65,536). */
export const MAX_SUMMARY_BYTES = 11_500;
export const SUMMARY_SCHEMA = "ci-failure-scan-summary-v1";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
