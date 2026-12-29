// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hongtao Gao and the GraphLoom contributors

import type { EvidenceRecord } from "@graphloom/sdk";
import { excerptKey } from "./cluster.js";
import { EXTRACT_STAGE, GET_JOB_LOG, LOG_AFTER_LINES, LOG_BEFORE_LINES, LOG_FETCH_BYTES, LOG_WINDOWS } from "./constants.js";
import { buildExcerpt, logViewOf, noLogExcerpt, type Excerpt } from "./extract.js";
import { githubReads } from "./evidence.js";
import type { Scan } from "./model.js";
import type { Profile } from "./profile.js";
import { BATCH, latest, type PlannedRead } from "./scan.js";

export type ExtractState =
  | { kind: "reads"; reads: PlannedRead[] }
  | { kind: "problem"; problem: string }
  | { kind: "done"; excerpts: ReadonlyMap<string, Excerpt> };

export const logInput = (profile: Profile, jobId: number): Record<string, unknown> => ({
  owner: profile.owner,
  repo: profile.repo,
  jobId,
  maxBytes: LOG_FETCH_BYTES,
  errorWindows: LOG_WINDOWS,
  beforeLines: LOG_BEFORE_LINES,
  afterLines: LOG_AFTER_LINES,
});

/**
 * One excerpt per failure of the scan, from the log reads (design §3.2): the failing piece, scrubbed and bounded. A run that
 * failed to start has no job and so no log: its excerpt says so. Pure, from the evidence.
 */
export function extractState(profile: Profile, scan: Scan, evidence: readonly EvidenceRecord[]): ExtractState {
  const reads = githubReads(evidence, GET_JOB_LOG.id, EXTRACT_STAGE);
  const excerpts = new Map<string, Excerpt>();
  const missing: PlannedRead[] = [];
  const done = new Set<number>();
  for (const f of scan.failures) {
    if (f.jobId === 0) {
      excerpts.set(excerptKey(f), noLogExcerpt(0, `the run failed to start (startup_failure) in ${f.workflowPath}: no job ran and there is no log`));
      continue;
    }
    // The same job in two attempts is read once: its log is the attempt's own, so each attempt has its own job id.
    if (done.has(f.jobId)) continue;
    done.add(f.jobId);
    const read = latest(reads, (g) => g.query["jobId"] === f.jobId);
    if (read === undefined) {
      missing.push({ executor: GET_JOB_LOG, input: logInput(profile, f.jobId), label: `read the log of job ${f.jobId} (${f.jobName})` });
      continue;
    }
    const view = logViewOf(read.github);
    if (view === undefined) return { kind: "problem", problem: `the log read of job ${f.jobId} is not a job log` };
    excerpts.set(excerptKey(f), buildExcerpt(f.jobId, view, profile.extract.maxBytesPerJob));
  }
  if (missing.length > 0) return { kind: "reads", reads: missing.slice(0, BATCH) };
  return { kind: "done", excerpts };
}
