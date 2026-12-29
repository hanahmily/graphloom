// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { WorkflowKind } from "./profile.js";

/** One failed job (or one run that failed to start) inside the window: what Scan hands to Extract and Cluster. */
export interface ScanFailure {
  runId: number;
  /** The attempt this job failed in. */
  attempt: number;
  /** 0 for a run that failed to start (`startup_failure`), which has no job. */
  jobId: number;
  jobName: string;
  /** The job's conclusion, or `startup_failure`. */
  conclusion: string;
  startedAt: string | null;
  completedAt: string;
  /** The first step that failed, when the job lists its steps. */
  failedStep: string | null;
  workflowPath: string;
  kind: WorkflowKind;
  event: string | null;
  headSha: string | null;
  headBranch: string | null;
  headRepository: string | null;
  actor: string | null;
  pullNumbers: number[];
  runUrl: string | null;
  jobUrl: string | null;
  latestAttempt: number;
  /** The same job passed in a later attempt of the same run. */
  laterPassed: boolean;
  /** The same job failed in more than one attempt of the run. */
  repeated: boolean;
}

export interface ListingSummary {
  workflow: string;
  kind: WorkflowKind;
  branch: string | null;
  conclusion: string;
  runs: number;
  totalCount: number | null;
  complete: boolean;
}

/** What Scan read and found, recomputed from the run's evidence (scan.ts). */
export interface Scan {
  window: { key: string; start: string; end: string };
  listings: ListingSummary[];
  /** Distinct runs the listings returned. */
  runsListed: number;
  /** Runs read for their jobs: failing conclusions that were still active inside the window. */
  runsConsidered: number;
  /** Runs whose last update predates the window: they cannot hold a job that completed in it. */
  runsBeforeWindow: number;
  cutRuns: number;
  jobReads: number;
  failures: ScanFailure[];
  cutJobs: number;
  /** Failed jobs the ledger already held (the window was scanned before). */
  seenSkipped: number;
  /** No page was cut and no bound dropped a run or a job. */
  complete: boolean;
}
